'use strict';

const express = require('express');
const Redis = require('ioredis');
const axios = require('axios');
const { body, validationResult } = require('express-validator');
const morgan = require('morgan');
const winston = require('winston');

const app = express();
const PORT = process.env.PORT || 3008;
const REDIS_URL = process.env.REDIS_URL || 'redis://redis:6379';
const PRODUCT_URL = process.env.PRODUCT_SERVICE_URL || 'http://product-service:3003';
const CART_TTL = parseInt(process.env.CART_TTL_SECONDS || '86400'); // 24h

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  transports: [new winston.transports.Console()],
});

// ─── Redis ────────────────────────────────────────────────────────────────────
const redis = new Redis(REDIS_URL, {
  retryStrategy: (times) => Math.min(times * 100, 3000),
  maxRetriesPerRequest: 3,
  lazyConnect: true,
});

redis.on('connect', () => logger.info('Redis connected'));
redis.on('error', (err) => logger.error('Redis error', { error: err.message }));

const cartKey = (userId) => `cart:${userId}`;

async function getCart(userId) {
  const raw = await redis.get(cartKey(userId));
  return raw ? JSON.parse(raw) : { userId, items: [], updatedAt: new Date().toISOString() };
}

async function saveCart(userId, cart) {
  cart.updatedAt = new Date().toISOString();
  await redis.setex(cartKey(userId), CART_TTL, JSON.stringify(cart));
}

function calculateTotals(cart) {
  const subtotal = cart.items.reduce((sum, i) => sum + (i.price * i.quantity), 0);
  const itemCount = cart.items.reduce((sum, i) => sum + i.quantity, 0);
  return { ...cart, subtotal: Math.round(subtotal * 100) / 100, itemCount };
}

const validate = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  next();
};

app.use(express.json());
app.use(morgan('combined'));

// ─── Health ───────────────────────────────────────────────────────────────────
app.get('/health', async (req, res) => {
  const redisOk = redis.status === 'ready';
  res.json({ status: redisOk ? 'healthy' : 'degraded', service: 'cart-service', redis: redisOk, timestamp: new Date().toISOString() });
});

// ─── GET /cart/:userId ────────────────────────────────────────────────────────
app.get('/:userId', async (req, res) => {
  try {
    const cart = await getCart(req.params.userId);
    res.json(calculateTotals(cart));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /cart/:userId/items ─────────────────────────────────────────────────
app.post('/:userId/items',
  body('productId').notEmpty(),
  body('quantity').isInt({ min: 1 }),
  body('price').isFloat({ min: 0 }),
  body('name').notEmpty(),
  validate,
  async (req, res) => {
    try {
      const { userId } = req.params;
      const { productId, quantity, price, name, sku, image } = req.body;

      const cart = await getCart(userId);
      const existingIdx = cart.items.findIndex(i => i.productId === productId);

      if (existingIdx >= 0) {
        cart.items[existingIdx].quantity += quantity;
      } else {
        cart.items.push({ productId, sku, name, price, quantity, image, addedAt: new Date().toISOString() });
      }

      await saveCart(userId, cart);
      logger.info('Item added to cart', { userId, productId, quantity });
      res.json(calculateTotals(cart));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// ─── PATCH /cart/:userId/items/:productId ─────────────────────────────────────
app.patch('/:userId/items/:productId',
  body('quantity').isInt({ min: 0 }),
  validate,
  async (req, res) => {
    try {
      const { userId, productId } = req.params;
      const { quantity } = req.body;

      const cart = await getCart(userId);
      const idx = cart.items.findIndex(i => i.productId === productId);
      if (idx === -1) return res.status(404).json({ error: 'Item not found in cart' });

      if (quantity === 0) {
        cart.items.splice(idx, 1);
      } else {
        cart.items[idx].quantity = quantity;
      }

      await saveCart(userId, cart);
      res.json(calculateTotals(cart));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// ─── DELETE /cart/:userId/items/:productId ────────────────────────────────────
app.delete('/:userId/items/:productId', async (req, res) => {
  try {
    const { userId, productId } = req.params;
    const cart = await getCart(userId);
    cart.items = cart.items.filter(i => i.productId !== productId);
    await saveCart(userId, cart);
    res.json(calculateTotals(cart));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── DELETE /cart/:userId (clear) ─────────────────────────────────────────────
app.delete('/:userId', async (req, res) => {
  try {
    await redis.del(cartKey(req.params.userId));
    res.json({ message: 'Cart cleared', userId: req.params.userId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /cart/:userId/checkout-summary ──────────────────────────────────────
app.get('/:userId/checkout-summary', async (req, res) => {
  try {
    const cart = await getCart(req.params.userId);
    const totals = calculateTotals(cart);
    const tax = totals.subtotal * 0.08;
    const shipping = totals.subtotal > 50 ? 0 : 9.99;
    res.json({ ...totals, tax: Math.round(tax * 100) / 100, shipping, total: Math.round((totals.subtotal + tax + shipping) * 100) / 100 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => logger.info(`Cart Service running on port ${PORT}`));
module.exports = app;
