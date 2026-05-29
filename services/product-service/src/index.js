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

const SAMPLE_PRODUCTS = [
  { sku: 'ELE-001', name: 'Aurora Headphones', description: 'Noise-cancelling Bluetooth headphones for work and travel.', category: 'Electronics', subCategory: 'Audio', price: 129.99, comparePrice: 159.99, tags: ['audio', 'bluetooth', 'wireless'], images: ['https://images.unsplash.com/photo-1505740420928-5e560c06d30e?auto=format&fit=crop&w=400&q=80'] },
  { sku: 'ELE-002', name: 'Nova Smartwatch', description: 'Fitness tracking, heart rate, and notifications on your wrist.', category: 'Electronics', subCategory: 'Wearables', price: 89.5, comparePrice: 119.0, tags: ['wearables', 'fitness', 'smartwatch'], images: ['https://images.unsplash.com/photo-1546868871-7041f2a55e12?auto=format&fit=crop&w=400&q=80'] },
  { sku: 'HOME-001', name: 'Luna Lamp', description: 'Soft ambient lighting with a modern matte finish.', category: 'Home', subCategory: 'Lighting', price: 45.0, comparePrice: 59.99, tags: ['home', 'lighting', 'decor'], images: ['https://images.unsplash.com/photo-1513506003901-1e6a229e2d15?auto=format&fit=crop&w=400&q=80'] },
  { sku: 'HOME-002', name: 'Terra Coffee Set', description: 'Minimal ceramic mug set for morning rituals.', category: 'Home', subCategory: 'Kitchen', price: 32.0, comparePrice: 39.99, tags: ['kitchen', 'ceramic', 'coffee'], images: ['https://images.unsplash.com/photo-1495474472287-4d71bcdd2085?auto=format&fit=crop&w=400&q=80'] },
  { sku: 'FASH-001', name: 'Metro Backpack', description: 'Lightweight travel backpack with laptop sleeve.', category: 'Fashion', subCategory: 'Accessories', price: 64.99, comparePrice: 79.99, tags: ['travel', 'backpack', 'laptop'], images: ['https://images.unsplash.com/photo-1542291026-7eec264c27ff?auto=format&fit=crop&w=400&q=80'] },
  { sku: 'FASH-002', name: 'Summit Sneakers', description: 'Comfort-focused sneakers built for all-day wear.', category: 'Fashion', subCategory: 'Footwear', price: 74.0, comparePrice: 99.0, tags: ['sneakers', 'running', 'comfort'], images: ['https://images.unsplash.com/photo-1525966222134-fcfa99b8ae77?auto=format&fit=crop&w=400&q=80'] },
  { sku: 'SPORT-001', name: 'Peak Yoga Mat', description: 'Non-slip mat for home workouts and stretching.', category: 'Sports', subCategory: 'Fitness', price: 29.99, comparePrice: 39.99, tags: ['yoga', 'fitness', 'mat'], images: ['https://images.unsplash.com/photo-1518611012118-696072aa579a?auto=format&fit=crop&w=400&q=80'] },
  { sku: 'SPORT-002', name: 'Trail Bottle', description: 'Insulated bottle to keep drinks fresh on the go.', category: 'Sports', subCategory: 'Outdoors', price: 18.5, comparePrice: 24.0, tags: ['bottle', 'hydration', 'outdoor'], images: ['https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=400&q=80'] },
  { sku: 'GAD-001', name: 'Orbit Power Bank', description: 'Fast-charging power bank with compact design.', category: 'Gadgets', subCategory: 'Power', price: 39.99, comparePrice: 49.99, tags: ['powerbank', 'charging', 'portable'], images: ['https://images.unsplash.com/photo-1511707171634-5f897ff02aa9?auto=format&fit=crop&w=400&q=80'] },
  { sku: 'GAD-002', name: 'Pixel Camera Grip', description: 'Ergonomic grip for mobile photography and vlogging.', category: 'Gadgets', subCategory: 'Photography', price: 27.5, comparePrice: 34.0, tags: ['camera', 'photo', 'accessory'], images: ['https://images.unsplash.com/photo-1516035069371-29a1b244cc32?auto=format&fit=crop&w=400&q=80'] },
];

async function seedProducts() {
  try {
    const count = await Product.countDocuments({ isActive: true });
    if (count > 0) return;

    await Product.insertMany(SAMPLE_PRODUCTS.map((product) => ({ ...product, isActive: true })));
    logger.info('Seeded sample products', { count: SAMPLE_PRODUCTS.length });
  } catch (err) {
    logger.error('Product seeding failed', { error: err.message });
  }
}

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

mongoose.connect(MONGO_URI)
  .then(async () => {
    logger.info('MongoDB connected');
    await seedProducts();
  })
  .catch((err) => {
    logger.error('MongoDB connection error', { error: err.message });
    process.exit(1);
  });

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
