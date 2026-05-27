'use strict';

const express = require('express');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const amqp = require('amqplib');
const morgan = require('morgan');
const winston = require('winston');

const app = express();
const PORT = process.env.PORT || 3007;
const MONGO_URI = process.env.MONGO_URI || 'mongodb://mongodb:27017/notifications_db';
const RABBITMQ_URL = process.env.RABBITMQ_URL || 'amqp://rabbitmq:5672';

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  transports: [new winston.transports.Console()],
});

// ─── Schema ───────────────────────────────────────────────────────────────────
const notificationSchema = new mongoose.Schema({
  userId:    { type: String, index: true },
  type:      { type: String, enum: ['email', 'sms', 'push', 'in_app'], required: true },
  channel:   { type: String },
  template:  { type: String },
  subject:   { type: String },
  body:      { type: String },
  metadata:  { type: Object },
  status:    { type: String, enum: ['pending', 'sent', 'failed', 'skipped'], default: 'pending' },
  sentAt:    { type: Date },
  error:     { type: String },
}, { timestamps: true });

const Notification = mongoose.model('Notification', notificationSchema);

// ─── Email transporter ────────────────────────────────────────────────────────
const transporter = nodemailer.createTransport({
  host:   process.env.SMTP_HOST || 'mailhog',
  port:   parseInt(process.env.SMTP_PORT || '1025'),
  secure: false,
  auth:   process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
});

// ─── Email Templates ──────────────────────────────────────────────────────────
const templates = {
  'order.created': (data) => ({
    subject: `Order Confirmed - ${data.orderNumber}`,
    html: `<h2>Thank you for your order!</h2>
           <p>Order <strong>${data.orderNumber}</strong> has been received.</p>
           <p>Total: <strong>$${data.totalAmount?.toFixed(2)}</strong></p>`,
  }),
  'payment.completed': (data) => ({
    subject: `Payment Successful - $${data.amount}`,
    html: `<h2>Payment Confirmed</h2>
           <p>Your payment of <strong>$${data.amount}</strong> was successful.</p>
           <p>Transaction ID: ${data.transactionId}</p>`,
  }),
  'order.shipped': (data) => ({
    subject: 'Your Order Has Shipped!',
    html: `<h2>Your order is on its way!</h2>
           <p>Order <strong>${data.orderNumber}</strong> has been shipped.</p>`,
  }),
  'user.created': (data) => ({
    subject: 'Welcome to Our Store!',
    html: `<h2>Welcome!</h2><p>Thanks for registering, ${data.email}!</p>`,
  }),
};

// ─── Send email ───────────────────────────────────────────────────────────────
async function sendEmail(to, templateKey, data) {
  const tpl = templates[templateKey];
  if (!tpl) { logger.warn('Unknown template', { templateKey }); return; }
  const { subject, html } = tpl(data);
  const record = await Notification.create({
    userId: data.userId, type: 'email', channel: to, template: templateKey, subject, body: html, metadata: data,
  });
  try {
    await transporter.sendMail({ from: process.env.FROM_EMAIL || 'noreply@shop.com', to, subject, html });
    record.status = 'sent';
    record.sentAt = new Date();
    await record.save();
    logger.info('Email sent', { to, templateKey });
  } catch (err) {
    record.status = 'failed';
    record.error = err.message;
    await record.save();
    logger.error('Email failed', { to, templateKey, error: err.message });
  }
}

// ─── RabbitMQ consumer ────────────────────────────────────────────────────────
async function connectRabbitMQ() {
  try {
    const conn = await amqp.connect(RABBITMQ_URL);
    const ch = await conn.createChannel();
    const exchanges = ['order_events', 'payment_events', 'user_events'];

    for (const ex of exchanges) {
      await ch.assertExchange(ex, 'topic', { durable: true });
      const q = await ch.assertQueue(`notifications_${ex}`, { durable: true });
      await ch.bindQueue(q.queue, ex, '#');
      ch.consume(q.queue, async (msg) => {
        if (!msg) return;
        const event = JSON.parse(msg.content.toString());
        const routingKey = msg.fields.routingKey;
        logger.info('Processing event', { routingKey });
        if (event.email && templates[routingKey]) {
          await sendEmail(event.email, routingKey, event);
        }
        ch.ack(msg);
      });
    }
    logger.info('RabbitMQ connected and consuming events');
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
  res.json({ status: 'healthy', service: 'notification-service', timestamp: new Date().toISOString() })
);

// ─── POST /notifications/send (manual) ───────────────────────────────────────
app.post('/send', async (req, res) => {
  try {
    const { to, template, data } = req.body;
    if (!templates[template]) return res.status(400).json({ error: 'Unknown template' });
    await sendEmail(to, template, data || {});
    res.json({ message: 'Notification queued' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /notifications/:userId ───────────────────────────────────────────────
app.get('/:userId', async (req, res) => {
  try {
    const { page = 1, limit = 20 } = req.query;
    const notifications = await Notification.find({ userId: req.params.userId })
      .sort('-createdAt').skip((page - 1) * limit).limit(Number(limit));
    const total = await Notification.countDocuments({ userId: req.params.userId });
    res.json({ data: notifications, total });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => logger.info(`Notification Service running on port ${PORT}`));
module.exports = app;
