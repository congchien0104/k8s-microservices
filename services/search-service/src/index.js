'use strict';

const express = require('express');
const mongoose = require('mongoose');
const Redis = require('ioredis');
const amqp = require('amqplib');
const morgan = require('morgan');
const winston = require('winston');

const app = express();
const PORT = process.env.PORT || 3009;
const MONGO_URI = process.env.MONGO_URI || 'mongodb://mongodb:27017/search_db';
const REDIS_URL = process.env.REDIS_URL || 'redis://redis:6379';
const RABBITMQ_URL = process.env.RABBITMQ_URL || 'amqp://rabbitmq:5672';
const CACHE_TTL = parseInt(process.env.SEARCH_CACHE_TTL || '300'); // 5 min

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  transports: [new winston.transports.Console()],
});

// ─── Search Index Schema (mirrored from product-service) ──────────────────────
const searchIndexSchema = new mongoose.Schema({
  productId:   { type: String, required: true, unique: true, index: true },
  sku:         { type: String },
  name:        { type: String, required: true },
  description: { type: String },
  category:    { type: String, index: true },
  subCategory: { type: String },
  tags:        [String],
  price:       { type: Number, index: true },
  isActive:    { type: Boolean, default: true, index: true },
  rating:      { average: Number, count: Number },
  updatedAt:   { type: Date },
}, { timestamps: true });

searchIndexSchema.index(
  { name: 'text', description: 'text', tags: 'text', category: 'text' },
  { weights: { name: 10, tags: 5, category: 3, description: 1 }, name: 'product_search' }
);

const SearchIndex = mongoose.model('SearchIndex', searchIndexSchema);

// ─── Redis cache ──────────────────────────────────────────────────────────────
const redis = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 2 });
redis.on('connect', () => logger.info('Redis connected'));
redis.on('error', (err) => logger.warn('Redis error', { error: err.message }));

async function cachedSearch(key, fetchFn) {
  try {
    const cached = await redis.get(key);
    if (cached) return JSON.parse(cached);
  } catch (_) {}
  const result = await fetchFn();
  try { await redis.setex(key, CACHE_TTL, JSON.stringify(result)); } catch (_) {}
  return result;
}

// ─── RabbitMQ — sync product index from product events ────────────────────────
async function connectRabbitMQ() {
  try {
    const conn = await amqp.connect(RABBITMQ_URL);
    const ch = await conn.createChannel();
    await ch.assertExchange('product_events', 'topic', { durable: true });
    const q = await ch.assertQueue('search_product_events', { durable: true });
    await ch.bindQueue(q.queue, 'product_events', 'product.*');

    ch.consume(q.queue, async (msg) => {
      if (!msg) return;
      const event = JSON.parse(msg.content.toString());
      const key = msg.fields.routingKey;

      if (key === 'product.created' || key === 'product.updated') {
        await SearchIndex.findOneAndUpdate(
          { productId: event.productId },
          { $set: event },
          { upsert: true, new: true }
        );
        // Invalidate cache
        try { await redis.del(`search:*`); } catch (_) {}
        logger.info('Search index updated', { productId: event.productId, event: key });
      } else if (key === 'product.deleted') {
        await SearchIndex.findOneAndUpdate({ productId: event.productId }, { isActive: false });
      }
      ch.ack(msg);
    });
    logger.info('RabbitMQ connected, syncing product index');
  } catch (err) {
    logger.warn('RabbitMQ not available', { error: err.message });
  }
}

app.use(express.json());
app.use(morgan('combined'));
mongoose.connect(MONGO_URI).then(() => logger.info('MongoDB connected'));
connectRabbitMQ();

// ─── Health ───────────────────────────────────────────────────────────────────
app.get('/health', (req, res) =>
  res.json({ status: 'healthy', service: 'search-service', timestamp: new Date().toISOString() })
);

// ─── GET /search?q=...&category=...&page=...&limit=... ────────────────────────
app.get('/', async (req, res) => {
  try {
    const { q, category, minPrice, maxPrice, sort = 'relevance', page = 1, limit = 20 } = req.query;

    const cacheKey = `search:${JSON.stringify(req.query)}`;
    const result = await cachedSearch(cacheKey, async () => {
      const filter = { isActive: true };
      if (category) filter.category = category;
      if (minPrice || maxPrice) {
        filter.price = {};
        if (minPrice) filter.price.$gte = Number(minPrice);
        if (maxPrice) filter.price.$lte = Number(maxPrice);
      }

      let queryBuilder;
      if (q) {
        queryBuilder = SearchIndex.find({ ...filter, $text: { $search: q } },
          { score: { $meta: 'textScore' } });
        if (sort === 'relevance') queryBuilder = queryBuilder.sort({ score: { $meta: 'textScore' } });
      } else {
        queryBuilder = SearchIndex.find(filter);
      }

      if (sort === 'price_asc') queryBuilder = queryBuilder.sort('price');
      else if (sort === 'price_desc') queryBuilder = queryBuilder.sort('-price');
      else if (sort === 'newest') queryBuilder = queryBuilder.sort('-updatedAt');
      else if (sort === 'rating') queryBuilder = queryBuilder.sort('-rating.average');

      const items = await queryBuilder.skip((page - 1) * limit).limit(Number(limit)).select('-__v');
      const total = q
        ? await SearchIndex.countDocuments({ ...filter, $text: { $search: q } })
        : await SearchIndex.countDocuments(filter);

      return { data: items, total, page: Number(page), pages: Math.ceil(total / limit), query: q };
    });

    res.json(result);
  } catch (err) {
    logger.error('Search error', { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /search/suggestions?q=... ───────────────────────────────────────────
app.get('/suggestions', async (req, res) => {
  try {
    const { q } = req.query;
    if (!q || q.length < 2) return res.json({ suggestions: [] });

    const cacheKey = `suggest:${q}`;
    const result = await cachedSearch(cacheKey, async () => {
      const products = await SearchIndex.find({
        isActive: true,
        name: new RegExp(q, 'i'),
      }).limit(8).select('name category productId');

      const suggestions = products.map(p => ({ id: p.productId, name: p.name, category: p.category }));
      return { suggestions };
    });

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /search/index (manual re-index) ────────────────────────────────────
app.post('/index', async (req, res) => {
  try {
    const { products } = req.body;
    const ops = products.map(p => ({
      updateOne: {
        filter: { productId: p.productId || p._id },
        update: { $set: { ...p, productId: p.productId || p._id } },
        upsert: true,
      },
    }));
    await SearchIndex.bulkWrite(ops);
    res.json({ indexed: ops.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => logger.info(`Search Service running on port ${PORT}`));
module.exports = app;
