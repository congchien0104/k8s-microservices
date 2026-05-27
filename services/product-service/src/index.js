'use strict';

const express = require('express');
const mongoose = require('mongoose');
const { body, param, query, validationResult } = require('express-validator');
const morgan = require('morgan');
const winston = require('winston');
const amqp = require('amqplib');

const app = express();
const PORT = process.env.PORT || 3003;
const MONGO_URI = process.env.MONGO_URI || 'mongodb://mongodb:27017/products_db';
const RABBITMQ_URL = process.env.RABBITMQ_URL || 'amqp://rabbitmq:5672';

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  transports: [new winston.transports.Console()],
});

// ─── Schema ───────────────────────────────────────────────────────────────────
const productSchema = new mongoose.Schema({
  sku:         { type: String, required: true, unique: true, uppercase: true, trim: true },
  name:        { type: String, required: true, trim: true, index: 'text' },
  description: { type: String, index: 'text' },
  category:    { type: String, required: true, index: true },
  subCategory: { type: String },
  price:       { type: Number, required: true, min: 0 },
  comparePrice:{ type: Number, min: 0 },
  images:      [{ type: String }],
  tags:        [{ type: String }],
  attributes:  { type: Map, of: String },
  isActive:    { type: Boolean, default: true, index: true },
  rating:      { average: { type: Number, default: 0 }, count: { type: Number, default: 0 } },
}, { timestamps: true });

productSchema.index({ name: 'text', description: 'text', tags: 'text' });
const Product = mongoose.model('Product', productSchema);

// ─── RabbitMQ ─────────────────────────────────────────────────────────────────
let channel;
async function connectRabbitMQ() {
  try {
    const conn = await amqp.connect(RABBITMQ_URL);
    channel = await conn.createChannel();
    await channel.assertExchange('product_events', 'topic', { durable: true });
    logger.info('RabbitMQ connected');
  } catch (err) {
    logger.warn('RabbitMQ not available', { error: err.message });
  }
}

function publishEvent(key, data) {
  if (!channel) return;
  channel.publish('product_events', key, Buffer.from(JSON.stringify(data)));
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
  res.json({ status: 'healthy', service: 'product-service', timestamp: new Date().toISOString() })
);

// ─── GET /products ────────────────────────────────────────────────────────────
app.get('/', async (req, res) => {
  try {
    const { page = 1, limit = 20, category, minPrice, maxPrice, sort = '-createdAt' } = req.query;
    const filter = { isActive: true };
    if (category) filter.category = category;
    if (minPrice || maxPrice) {
      filter.price = {};
      if (minPrice) filter.price.$gte = Number(minPrice);
      if (maxPrice) filter.price.$lte = Number(maxPrice);
    }
    const products = await Product.find(filter)
      .sort(sort).skip((page - 1) * limit).limit(Number(limit)).select('-__v');
    const total = await Product.countDocuments(filter);
    res.json({ data: products, total, page: Number(page), pages: Math.ceil(total / limit) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /products/categories ─────────────────────────────────────────────────
app.get('/categories', async (_req, res) => {
  try {
    const categories = await Product.distinct('category', { isActive: true });
    res.json({ data: categories });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /products/:id ────────────────────────────────────────────────────────
app.get('/:id', param('id').notEmpty(), validate, async (req, res) => {
  try {
    const product = await Product.findOne(
      { _id: req.params.id, isActive: true }
    ).select('-__v');
    if (!product) return res.status(404).json({ error: 'Product not found' });
    res.json(product);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /products ───────────────────────────────────────────────────────────
app.post('/',
  body('sku').notEmpty(),
  body('name').notEmpty(),
  body('category').notEmpty(),
  body('price').isFloat({ min: 0 }),
  validate,
  async (req, res) => {
    try {
      const product = await Product.create(req.body);
      publishEvent('product.created', { productId: product._id, sku: product.sku });
      res.status(201).json(product);
    } catch (err) {
      if (err.code === 11000) return res.status(409).json({ error: 'SKU already exists' });
      res.status(500).json({ error: err.message });
    }
  }
);

// ─── PATCH /products/:id ──────────────────────────────────────────────────────
app.patch('/:id', async (req, res) => {
  try {
    const product = await Product.findByIdAndUpdate(
      req.params.id,
      { $set: req.body },
      { new: true, runValidators: true }
    );
    if (!product) return res.status(404).json({ error: 'Product not found' });
    publishEvent('product.updated', { productId: product._id });
    res.json(product);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── DELETE /products/:id ─────────────────────────────────────────────────────
app.delete('/:id', async (req, res) => {
  try {
    await Product.findByIdAndUpdate(req.params.id, { isActive: false });
    publishEvent('product.deleted', { productId: req.params.id });
    res.json({ message: 'Product deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => logger.info(`Product Service running on port ${PORT}`));
module.exports = app;
