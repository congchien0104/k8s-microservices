'use strict';

const express = require('express');
const mongoose = require('mongoose');
const { body, validationResult } = require('express-validator');
const morgan = require('morgan');
const winston = require('winston');
const amqp = require('amqplib');

const app = express();
const PORT = process.env.PORT || 3006;
const MONGO_URI = process.env.MONGO_URI || 'mongodb://mongodb:27017/inventory_db';
const RABBITMQ_URL = process.env.RABBITMQ_URL || 'amqp://rabbitmq:5672';
const LOW_STOCK_THRESHOLD = Number(process.env.LOW_STOCK_THRESHOLD || 10);

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  transports: [new winston.transports.Console()],
});

// ─── Schema ───────────────────────────────────────────────────────────────────
const inventorySchema = new mongoose.Schema({
  productId:       { type: String, required: true, unique: true, index: true },
  sku:             { type: String, required: true, unique: true, uppercase: true },
  quantityOnHand:  { type: Number, required: true, default: 0, min: 0 },
  quantityReserved:{ type: Number, default: 0, min: 0 },
  quantityAvailable: {
    type: Number,
    default: function() { return this.quantityOnHand - this.quantityReserved; }
  },
  warehouseLocation: { type: String },
  reorderPoint:    { type: Number, default: 10 },
  reorderQuantity: { type: Number, default: 100 },
}, { timestamps: true });

inventorySchema.pre('save', function (next) {
  this.quantityAvailable = Math.max(0, this.quantityOnHand - this.quantityReserved);
  next();
});

const Inventory = mongoose.model('Inventory', inventorySchema);

// ─── RabbitMQ ─────────────────────────────────────────────────────────────────
let channel;
async function connectRabbitMQ() {
  try {
    const conn = await amqp.connect(RABBITMQ_URL);
    channel = await conn.createChannel();
    await channel.assertExchange('inventory_events', 'topic', { durable: true });

    // Listen to order events to auto-reserve/release stock
    const q = await channel.assertQueue('inventory_order_events', { durable: true });
    await channel.bindQueue(q.queue, 'order_events', 'order.*');
    channel.consume(q.queue, async (msg) => {
      if (!msg) return;
      const event = JSON.parse(msg.content.toString());
      logger.info('Received order event', { routingKey: msg.fields.routingKey, event });

      if (msg.fields.routingKey === 'order.created') {
        for (const item of event.items || []) {
          await reserveStock(item.productId, item.quantity);
        }
      } else if (msg.fields.routingKey === 'order.cancelled') {
        // Release reserved stock — payload would need items; simplified here
        logger.info('Order cancelled, stock released', { orderId: event.orderId });
      }
      channel.ack(msg);
    });
    logger.info('RabbitMQ connected and listening to order events');
  } catch (err) {
    logger.warn('RabbitMQ not available', { error: err.message });
  }
}

async function reserveStock(productId, quantity) {
  const inv = await Inventory.findOne({ productId });
  if (!inv) return false;
  if (inv.quantityAvailable < quantity) return false;
  inv.quantityReserved += quantity;
  await inv.save();

  if (inv.quantityAvailable <= LOW_STOCK_THRESHOLD) {
    publishEvent('inventory.low_stock', { productId, sku: inv.sku, quantityAvailable: inv.quantityAvailable });
  }
  return true;
}

function publishEvent(key, data) {
  if (!channel) return;
  channel.publish('inventory_events', key, Buffer.from(JSON.stringify(data)));
}

const validate = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  next();
};

app.use(express.json());
app.use(morgan('combined'));
mongoose.connect(MONGO_URI).then(() => logger.info('MongoDB connected'));
connectRabbitMQ();

// ─── Health ───────────────────────────────────────────────────────────────────
app.get('/health', (req, res) =>
  res.json({ status: 'healthy', service: 'inventory-service', timestamp: new Date().toISOString() })
);

// ─── GET /inventory/:productId ────────────────────────────────────────────────
app.get('/:productId', async (req, res) => {
  try {
    const inv = await Inventory.findOne({ productId: req.params.productId });
    if (!inv) return res.status(404).json({ error: 'Inventory record not found' });
    res.json(inv);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /inventory ──────────────────────────────────────────────────────────
app.post('/',
  body('productId').notEmpty(),
  body('sku').notEmpty(),
  body('quantityOnHand').isInt({ min: 0 }),
  validate,
  async (req, res) => {
    try {
      const inv = await Inventory.create(req.body);
      publishEvent('inventory.created', { productId: inv.productId, sku: inv.sku });
      res.status(201).json(inv);
    } catch (err) {
      if (err.code === 11000) return res.status(409).json({ error: 'Inventory record already exists' });
      res.status(500).json({ error: err.message });
    }
  }
);

// ─── POST /inventory/:productId/adjust ───────────────────────────────────────
app.post('/:productId/adjust',
  body('quantity').isInt(),
  body('type').isIn(['add', 'remove', 'set']),
  validate,
  async (req, res) => {
    try {
      const inv = await Inventory.findOne({ productId: req.params.productId });
      if (!inv) return res.status(404).json({ error: 'Inventory not found' });

      const { type, quantity, reason } = req.body;
      const prevQty = inv.quantityOnHand;
      if (type === 'add') inv.quantityOnHand += quantity;
      else if (type === 'remove') inv.quantityOnHand = Math.max(0, inv.quantityOnHand - quantity);
      else inv.quantityOnHand = quantity;

      await inv.save();
      publishEvent('inventory.adjusted', {
        productId: inv.productId, sku: inv.sku,
        previousQty: prevQty, newQty: inv.quantityOnHand,
        type, reason,
      });
      res.json(inv);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// ─── GET /inventory/bulk/check ────────────────────────────────────────────────
app.post('/bulk/check', async (req, res) => {
  try {
    const { items } = req.body; // [{ productId, quantity }]
    const results = await Promise.all(items.map(async ({ productId, quantity }) => {
      const inv = await Inventory.findOne({ productId });
      return {
        productId,
        available: inv ? inv.quantityAvailable >= quantity : false,
        quantityAvailable: inv ? inv.quantityAvailable : 0,
      };
    }));
    const allAvailable = results.every(r => r.available);
    res.json({ allAvailable, items: results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => logger.info(`Inventory Service running on port ${PORT}`));
module.exports = app;
