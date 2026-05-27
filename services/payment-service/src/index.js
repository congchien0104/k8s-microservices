'use strict';

const express = require('express');
const mongoose = require('mongoose');
const { body, validationResult } = require('express-validator');
const { v4: uuidv4 } = require('uuid');
const morgan = require('morgan');
const winston = require('winston');
const amqp = require('amqplib');

const app = express();
const PORT = process.env.PORT || 3005;
const MONGO_URI = process.env.MONGO_URI || 'mongodb://mongodb:27017/payments_db';
const RABBITMQ_URL = process.env.RABBITMQ_URL || 'amqp://rabbitmq:5672';

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  transports: [new winston.transports.Console()],
});

// ─── Schema ───────────────────────────────────────────────────────────────────
const paymentSchema = new mongoose.Schema({
  paymentId:     { type: String, unique: true, default: () => uuidv4() },
  orderId:       { type: String, required: true, index: true },
  userId:        { type: String, required: true, index: true },
  amount:        { type: Number, required: true, min: 0 },
  currency:      { type: String, default: 'USD', uppercase: true },
  method:        { type: String, enum: ['credit_card', 'debit_card', 'paypal', 'stripe', 'bank_transfer'], required: true },
  status:        { type: String, enum: ['pending', 'processing', 'completed', 'failed', 'refunded'], default: 'pending' },
  transactionId: { type: String },
  gatewayResponse: { type: Object },
  refundAmount:  { type: Number, default: 0 },
  metadata:      { type: Map, of: String },
}, { timestamps: true });

const Payment = mongoose.model('Payment', paymentSchema);

// ─── RabbitMQ ─────────────────────────────────────────────────────────────────
let channel;
async function connectRabbitMQ() {
  try {
    const conn = await amqp.connect(RABBITMQ_URL);
    channel = await conn.createChannel();
    await channel.assertExchange('payment_events', 'topic', { durable: true });
    logger.info('RabbitMQ connected');
  } catch (err) {
    logger.warn('RabbitMQ not available', { error: err.message });
  }
}

function publishEvent(key, data) {
  if (!channel) return;
  channel.publish('payment_events', key, Buffer.from(JSON.stringify(data)));
}

// ─── Simulate payment gateway ─────────────────────────────────────────────────
async function processPaymentGateway(method, amount, cardDetails) {
  await new Promise(r => setTimeout(r, 200)); // simulate latency
  // Simulate 95% success rate
  const success = Math.random() > 0.05;
  return {
    success,
    transactionId: success ? `TXN-${uuidv4().substr(0, 8).toUpperCase()}` : null,
    message: success ? 'Payment approved' : 'Payment declined',
    code: success ? 'APPROVED' : 'DECLINED',
  };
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
  res.json({ status: 'healthy', service: 'payment-service', timestamp: new Date().toISOString() })
);

// ─── POST /payments (charge) ──────────────────────────────────────────────────
app.post('/charge',
  body('orderId').notEmpty(),
  body('amount').isFloat({ min: 0.01 }),
  body('method').isIn(['credit_card', 'debit_card', 'paypal', 'stripe', 'bank_transfer']),
  validate,
  async (req, res) => {
    const { orderId, amount, currency = 'USD', method, metadata, cardDetails } = req.body;
    const userId = req.headers['x-user-id'] || req.body.userId;

    const payment = await Payment.create({ orderId, userId, amount, currency, method, metadata });

    try {
      payment.status = 'processing';
      await payment.save();

      const gatewayResult = await processPaymentGateway(method, amount, cardDetails);

      payment.status = gatewayResult.success ? 'completed' : 'failed';
      payment.transactionId = gatewayResult.transactionId;
      payment.gatewayResponse = gatewayResult;
      await payment.save();

      const eventKey = gatewayResult.success ? 'payment.completed' : 'payment.failed';
      publishEvent(eventKey, { paymentId: payment.paymentId, orderId, userId, amount });

      logger.info('Payment processed', { paymentId: payment.paymentId, status: payment.status });

      if (gatewayResult.success) {
        return res.status(201).json({ success: true, payment });
      } else {
        return res.status(402).json({ success: false, payment, message: 'Payment declined' });
      }
    } catch (err) {
      payment.status = 'failed';
      await payment.save();
      logger.error('Payment processing error', { error: err.message });
      res.status(500).json({ error: 'Payment processing failed' });
    }
  }
);

// ─── POST /payments/:id/refund ────────────────────────────────────────────────
app.post('/:id/refund',
  body('amount').isFloat({ min: 0.01 }),
  validate,
  async (req, res) => {
    try {
      const payment = await Payment.findOne({ paymentId: req.params.id });
      if (!payment) return res.status(404).json({ error: 'Payment not found' });
      if (payment.status !== 'completed') return res.status(400).json({ error: 'Only completed payments can be refunded' });
      if (req.body.amount > payment.amount) return res.status(400).json({ error: 'Refund exceeds payment amount' });

      payment.refundAmount += req.body.amount;
      payment.status = payment.refundAmount >= payment.amount ? 'refunded' : 'completed';
      await payment.save();

      publishEvent('payment.refunded', { paymentId: payment.paymentId, orderId: payment.orderId, refundAmount: req.body.amount });
      res.json({ success: true, payment });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// ─── GET /payments/:id ────────────────────────────────────────────────────────
app.get('/:id', async (req, res) => {
  try {
    const payment = await Payment.findOne({ paymentId: req.params.id });
    if (!payment) return res.status(404).json({ error: 'Payment not found' });
    res.json(payment);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /payments/order/:orderId ─────────────────────────────────────────────
app.get('/order/:orderId', async (req, res) => {
  try {
    const payments = await Payment.find({ orderId: req.params.orderId });
    res.json({ data: payments });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => logger.info(`Payment Service running on port ${PORT}`));
module.exports = app;
