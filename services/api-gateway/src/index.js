'use strict';

const express = require('express');
const { createProxyMiddleware } = require('http-proxy-middleware');
const rateLimit = require('express-rate-limit');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const jwt = require('jsonwebtoken');
const winston = require('winston');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'your-super-secret-jwt-key';

// ─── Logger ───────────────────────────────────────────────────────────────────
const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json()
  ),
  transports: [new winston.transports.Console()],
});

// ─── Service URLs ─────────────────────────────────────────────────────────────
const SERVICES = {
  auth:         process.env.AUTH_SERVICE_URL         || 'http://auth-service:3001',
  users:        process.env.USER_SERVICE_URL         || 'http://user-service:3002',
  products:     process.env.PRODUCT_SERVICE_URL      || 'http://product-service:3003',
  orders:       process.env.ORDER_SERVICE_URL        || 'http://order-service:3004',
  payments:     process.env.PAYMENT_SERVICE_URL      || 'http://payment-service:3005',
  inventory:    process.env.INVENTORY_SERVICE_URL    || 'http://inventory-service:3006',
  cart:         process.env.CART_SERVICE_URL         || 'http://cart-service:3008',
  notifications:process.env.NOTIFICATION_SERVICE_URL|| 'http://notification-service:3007',
  search:       process.env.SEARCH_SERVICE_URL       || 'http://search-service:3009',
};

// ─── Middleware ────────────────────────────────────────────────────────────────
app.use(helmet());
app.use(cors({ origin: process.env.ALLOWED_ORIGINS || '*' }));
app.use(morgan('combined'));

// Rate limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: parseInt(process.env.RATE_LIMIT_MAX || '100'),
  message: { error: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use(limiter);

// ─── JWT Auth Middleware ───────────────────────────────────────────────────────
const PUBLIC_PATHS = [
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/refresh',
  '/api/products',
  '/api/search',
  '/health',
];

function authMiddleware(req, res, next) {
  const isPublic = PUBLIC_PATHS.some(p => req.path.startsWith(p));
  if (isPublic) return next();

  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or invalid Authorization header' });
  }

  try {
    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, JWT_SECRET);
    req.headers['x-user-id']   = decoded.userId;
    req.headers['x-user-email']= decoded.email;
    req.headers['x-user-role'] = decoded.role;
    next();
  } catch (err) {
    logger.warn('Invalid JWT token', { error: err.message });
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

app.use(authMiddleware);

// ─── Health Check ─────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    service: 'api-gateway',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    services: SERVICES,
  });
});

// ─── Proxy Routes ─────────────────────────────────────────────────────────────
const proxyOpts = (target) => ({
  target,
  changeOrigin: true,
  on: {
    error: (err, req, res) => {
      logger.error('Proxy error', { target, path: req.path, error: err.message });
      res.status(502).json({ error: 'Service temporarily unavailable', service: target });
    },
    proxyReq: (proxyReq, req) => {
      logger.info('Proxying request', { method: req.method, path: req.path, target });
    },
  },
});

app.use('/api/auth',          createProxyMiddleware({ ...proxyOpts(SERVICES.auth),          pathRewrite: { '^/api/auth': '' } }));
app.use('/api/users',         createProxyMiddleware({ ...proxyOpts(SERVICES.users),         pathRewrite: { '^/api/users': '' } }));
app.use('/api/products',      createProxyMiddleware({ ...proxyOpts(SERVICES.products),      pathRewrite: { '^/api/products': '' } }));
app.use('/api/orders',        createProxyMiddleware({ ...proxyOpts(SERVICES.orders),        pathRewrite: { '^/api/orders': '' } }));
app.use('/api/payments',      createProxyMiddleware({ ...proxyOpts(SERVICES.payments),      pathRewrite: { '^/api/payments': '' } }));
app.use('/api/inventory',     createProxyMiddleware({ ...proxyOpts(SERVICES.inventory),     pathRewrite: { '^/api/inventory': '' } }));
app.use('/api/cart',          createProxyMiddleware({ ...proxyOpts(SERVICES.cart),          pathRewrite: { '^/api/cart': '' } }));
app.use('/api/notifications', createProxyMiddleware({ ...proxyOpts(SERVICES.notifications), pathRewrite: { '^/api/notifications': '' } }));
app.use('/api/search',        createProxyMiddleware({ ...proxyOpts(SERVICES.search),        pathRewrite: { '^/api/search': '' } }));

// ─── 404 Handler ──────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ error: `Route ${req.method} ${req.path} not found` });
});

// ─── Error Handler ────────────────────────────────────────────────────────────
app.use((err, req, res, _next) => {
  logger.error('Unhandled error', { error: err.message, stack: err.stack });
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(PORT, () => {
  logger.info(`API Gateway running on port ${PORT}`);
});

module.exports = app;
