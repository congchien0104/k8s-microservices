'use strict';

const express = require('express');
const mongoose = require('mongoose');
const axios = require('axios');
const { body, param, validationResult } = require('express-validator');
const morgan = require('morgan');
const winston = require('winston');
const amqp = require('amqplib');

const app = express();
const PORT = process.env.PORT || 3004;
const MONGO_URI = process.env.MONGO_URI || 'mongodb://mongodb:27017/orders_db';
const RABBITMQ_URL = process.env.RABBITMQ_URL || 'amqp://rabbitmq:5672';
const INVENTORY_URL = process.env.INVENTORY_SERVICE_URL || 'http://inventory-service:3006';
const PAYMENT_URL = process.env.PAYMENT_SERVICE_URL || 'http://payment-service:3005';

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  transports: [new winston.transports.Console()],
});

// ─── Schema ───────────────────────────────────────────────────────────────────
const orderItemSchema = new mongoose.Schema({
  productId: { type: String, required: true },
  sku:       { type: String, required: true },
  name:      { type: String, required: true },
  quantity:  { type: Number, required: true, min: 1 },
  unitPrice: { type: Number, required: true, min: 0 },
  totalPrice:{ type: Number, required: true },
});

const orderSchema = new mongoose.Schema({
  orderNumber: { type: String, unique: true },
  userId:      { type: String, required: true, index: true },
  items:       [orderItemSchema],
  status: {
    type: String,
    enum: ['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled', 'refunded'],
    default: 'pending',
    index: true,
  },
  subtotal:     { type: Number, required: true },
  tax:          { type: Number, default: 0 },
  shippingCost: { type: Number, default: 0 },
  totalAmount:  { type: Number, required: true },
  shippingAddress: {
    street: String, city: String, state: String, zipCode: String, country: String,
  },
  paymentId:   { type: String },
  notes:       { type: String },
}, { timestamps: true });

orderSchema.pre('save', function (next) {
  if (!this.orderNumber) {
    this.orderNumber = `ORD-${Date.now()}-${Math.random().toString(36).substr(2, 6).toUpperCase()}`;
  }
  next();
});

const Order = mongoose.model('Order', orderSchema);

// ─── RabbitMQ ─────────────────────────────────────────────────────────────────
let channel;
async function connectRabbitMQ() {
  try {
    const conn = await amqp.connect(RABBITMQ_URL);
    channel = await conn.createChannel();
    await channel.assertExchange('order_events', 'topic', { durable: true });
    logger.info('RabbitMQ connected');
  } catch (err) {
    logger.warn('RabbitMQ not available', { error: err.message });
  }
}

function publishEvent(key, data) {
  if (!channel) return;
  channel.publish('order_events', key, Buffer.from(JSON.stringify(data)));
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
  res.json({ status: 'healthy', service: 'order-service', timestamp: new Date().toISOString() })
);

// ─── GET /orders (by user) ────────────────────────────────────────────────────
app.get('/', async (req, res) => {
  try {
    const userId = req.headers['x-user-id'];
    const { page = 1, limit = 10, status } = req.query;
    const filter = { userId };
    if (status) filter.status = status;
    const orders = await Order.find(filter)
      .sort('-createdAt').skip((page - 1) * limit).limit(Number(limit));
    const total = await Order.countDocuments(filter);
    res.json({ data: orders, total, page: Number(page), pages: Math.ceil(total / limit) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /orders/:id ──────────────────────────────────────────────────────────
app.get('/:id', async (req, res) => {
  try {
    const userId = req.headers['x-user-id'];
    const order = await Order.findOne({ _id: req.params.id, userId });
    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json(order);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /orders ─────────────────────────────────────────────────────────────
app.post('/',
  body('items').isArray({ min: 1 }),
  body('shippingAddress').notEmpty(),
  validate,
  async (req, res) => {
    try {
      const userId = req.headers['x-user-id'] || req.body.userId;
      const { items, shippingAddress, notes } = req.body;

      // Calculate totals
      const subtotal = items.reduce((sum, i) => sum + (i.unitPrice * i.quantity), 0);
      const tax = subtotal * 0.08;
      const shippingCost = subtotal > 50 ? 0 : 9.99;
      const totalAmount = subtotal + tax + shippingCost;

      const order = await Order.create({
        userId, items: items.map(i => ({ ...i, totalPrice: i.unitPrice * i.quantity })),
        subtotal, tax, shippingCost, totalAmount, shippingAddress, notes,
      });

      publishEvent('order.created', {
        orderId: order._id, orderNumber: order.orderNumber,
        userId, totalAmount, items,
      });

      logger.info('Order created', { orderId: order._id, orderNumber: order.orderNumber });
      res.status(201).json(order);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// ─── PATCH /orders/:id/status ─────────────────────────────────────────────────
app.patch('/:id/status',
  body('status').isIn(['confirmed','processing','shipped','delivered','cancelled']),
  validate,
  async (req, res) => {
    try {
      const order = await Order.findByIdAndUpdate(
        req.params.id,
        { status: req.body.status },
        { new: true }
      );
      if (!order) return res.status(404).json({ error: 'Order not found' });
      publishEvent(`order.${req.body.status}`, { orderId: order._id, userId: order.userId });
      res.json(order);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// ─── DELETE /orders/:id (cancel) ──────────────────────────────────────────────
app.delete('/:id', async (req, res) => {
  try {
    const order = await Order.findOneAndUpdate(
      { _id: req.params.id, userId: req.headers['x-user-id'], status: 'pending' },
      { status: 'cancelled' },
      { new: true }
    );
    if (!order) return res.status(404).json({ error: 'Order not found or cannot be cancelled' });
    publishEvent('order.cancelled', { orderId: order._id, userId: order.userId });
    res.json({ message: 'Order cancelled', order });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => logger.info(`Order Service running on port ${PORT}`));
module.exports = app;
