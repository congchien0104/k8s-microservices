'use strict';

const express = require('express');
const mongoose = require('mongoose');
const { body, param, validationResult } = require('express-validator');
const morgan = require('morgan');
const winston = require('winston');
const amqp = require('amqplib');

const app = express();
const PORT = process.env.PORT || 3002;
const MONGO_URI = process.env.MONGO_URI || 'mongodb://mongodb:27017/users_db';
const RABBITMQ_URL = process.env.RABBITMQ_URL || 'amqp://rabbitmq:5672';

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  transports: [new winston.transports.Console()],
});

// ─── Schema ───────────────────────────────────────────────────────────────────
const profileSchema = new mongoose.Schema({
  userId:    { type: String, required: true, unique: true, index: true },
  email:     { type: String, required: true, unique: true },
  firstName: { type: String, trim: true },
  lastName:  { type: String, trim: true },
  phone:     { type: String, trim: true },
  address: {
    street:  String,
    city:    String,
    state:   String,
    zipCode: String,
    country: { type: String, default: 'US' },
  },
  avatar:    { type: String },
  isActive:  { type: Boolean, default: true },
}, { timestamps: true });

const UserProfile = mongoose.model('UserProfile', profileSchema);

// ─── RabbitMQ Setup ───────────────────────────────────────────────────────────
let channel;
async function connectRabbitMQ() {
  try {
    const conn = await amqp.connect(RABBITMQ_URL);
    channel = await conn.createChannel();
    await channel.assertExchange('user_events', 'topic', { durable: true });
    logger.info('Connected to RabbitMQ');
  } catch (err) {
    logger.warn('RabbitMQ not available, running without messaging', { error: err.message });
  }
}

function publishEvent(routingKey, data) {
  if (!channel) return;
  try {
    channel.publish('user_events', routingKey, Buffer.from(JSON.stringify(data)));
  } catch (err) {
    logger.error('Failed to publish event', { routingKey, error: err.message });
  }
}

// ─── Validation helper ────────────────────────────────────────────────────────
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
  res.json({ status: 'healthy', service: 'user-service', timestamp: new Date().toISOString() })
);

// ─── GET /users (admin) ───────────────────────────────────────────────────────
app.get('/', async (req, res) => {
  try {
    const { page = 1, limit = 20, search } = req.query;
    const query = { isActive: true };
    if (search) query.$or = [
      { firstName: new RegExp(search, 'i') },
      { lastName: new RegExp(search, 'i') },
      { email: new RegExp(search, 'i') },
    ];
    const users = await UserProfile.find(query)
      .skip((page - 1) * limit).limit(Number(limit))
      .select('-__v');
    const total = await UserProfile.countDocuments(query);
    res.json({ data: users, total, page: Number(page), pages: Math.ceil(total / limit) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /users/:userId ───────────────────────────────────────────────────────
app.get('/:userId',
  param('userId').notEmpty(),
  validate,
  async (req, res) => {
    try {
      const user = await UserProfile.findOne({ userId: req.params.userId }).select('-__v');
      if (!user) return res.status(404).json({ error: 'User not found' });
      res.json(user);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// ─── POST /users ──────────────────────────────────────────────────────────────
app.post('/',
  body('userId').notEmpty(),
  body('email').isEmail(),
  validate,
  async (req, res) => {
    try {
      const user = await UserProfile.create(req.body);
      publishEvent('user.created', { userId: user.userId, email: user.email });
      res.status(201).json(user);
    } catch (err) {
      if (err.code === 11000) return res.status(409).json({ error: 'User already exists' });
      res.status(500).json({ error: err.message });
    }
  }
);

// ─── PATCH /users/:userId ─────────────────────────────────────────────────────
app.patch('/:userId',
  param('userId').notEmpty(),
  validate,
  async (req, res) => {
    try {
      const allowed = ['firstName', 'lastName', 'phone', 'address', 'avatar'];
      const updates = Object.keys(req.body)
        .filter(k => allowed.includes(k))
        .reduce((o, k) => ({ ...o, [k]: req.body[k] }), {});

      const user = await UserProfile.findOneAndUpdate(
        { userId: req.params.userId },
        { $set: updates },
        { new: true, runValidators: true }
      );
      if (!user) return res.status(404).json({ error: 'User not found' });
      publishEvent('user.updated', { userId: user.userId });
      res.json(user);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// ─── DELETE /users/:userId ────────────────────────────────────────────────────
app.delete('/:userId', async (req, res) => {
  try {
    const user = await UserProfile.findOneAndUpdate(
      { userId: req.params.userId },
      { isActive: false },
      { new: true }
    );
    if (!user) return res.status(404).json({ error: 'User not found' });
    publishEvent('user.deleted', { userId: req.params.userId });
    res.json({ message: 'User deactivated successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => logger.info(`User Service running on port ${PORT}`));
module.exports = app;
