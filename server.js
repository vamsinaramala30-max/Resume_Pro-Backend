export * from './config/env.js';

import http from 'http';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import logEvent from './shared/logging/logger.js';
import errorHandler from './middleware/errorHandler.js';
import requestIdMiddleware from './middleware/requestId.js';
import requestLoggingMiddleware from './middleware/logging.js';

import { isSupabaseConfigured } from './config/supabase.js';
import { isRazorpayConfigured } from './config/razorpay.js';
import { isEmailConfigured } from './config/email.js';
import { isAIConfigured } from './services/ai.service.js';
import { printConfigStatus } from './config/env.js';
import { isOriginAllowed } from './config/security.js';

// ROUTES
import authRoutes from './routes/auth.js';
import resumeRoutes from './routes/resume.js';
import storageRoutes from './routes/storage.js';
import paymentRoutes from './routes/payment.js';
import aiRoutes from './routes/ai.js';
import adminRoutes from './routes/admin.js';
import subscriberRoutes from './routes/subscriber.js';
import contactRoutes from './routes/contact.js';
import careerRoutes from './routes/career.js';
import assessmentsRoutes from './routes/assessments.js';

printConfigStatus();

const app = express();

if (process.env.TRUST_PROXY === 'true' || process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  })
);
app.use(compression());

app.use(
  cors({
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) return callback(null, true);
      logEvent({
        level: 'warn',
        message: 'CORS blocked request origin',
        extra: { origin: String(origin || '').slice(0, 120) },
      });
      return callback(new Error(`CORS policy blocked origin: ${origin}`));
    },
    credentials: true,
    exposedHeaders: ['Content-Disposition', 'Retry-After', 'RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset'],
  })
);

// Razorpay webhook needs raw body buffer BEFORE express.json
app.use('/api/payment/webhook', express.raw({ type: 'application/json' }));

app.use(express.json({ limit: '512kb' }));
app.use(express.urlencoded({ extended: true, limit: '512kb' }));
app.use(cookieParser());

app.use(requestIdMiddleware);
app.use(requestLoggingMiddleware);

app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    if (res.statusCode >= 400 && req.path.includes('/auth')) {
      logEvent({
        level: 'warn',
        message: `Auth Warning: ${req.method} ${req.path}`,
        requestId: req.requestId,
        extra: {
          ip: req.ip || 'unknown',
          status: res.statusCode,
          duration,
        },
      });
    }
  });
  next();
});

// ================= API ROUTES =================
app.use('/api/auth', authRoutes);
app.use('/api/resume', resumeRoutes);
app.use('/api/storage', storageRoutes);
app.use('/api/payment', paymentRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/subscribe', subscriberRoutes);
app.use('/api/contact', contactRoutes);
app.use('/api/career', careerRoutes);
app.use('/api/assessments', assessmentsRoutes);

app.get('/', (req, res) => res.send('Resume PRO Backend Running'));

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    status: 'ok',
    timestamp: new Date().toISOString(),
    services: {
      supabase: isSupabaseConfigured(),
      razorpay: isRazorpayConfigured(),
      email: isEmailConfigured(),
      ai: isAIConfigured(),
      googleOAuth: Boolean(process.env.GOOGLE_CLIENT_ID),
    },
  });
});

app.get('/api/test', (req, res) => {
  res.json({ ok: true, status: 'success', message: 'Backend working', time: new Date() });
});

app.use((req, res) => {
  res.status(404).json({
    ok: false,
    error: { code: 'NOT_FOUND', message: 'Route not found', path: req.originalUrl },
  });
});

app.use(errorHandler);

const port = Number(process.env.PORT || 5000);
const host = process.env.HOST || '0.0.0.0';
const server = http.createServer(app);

server.listen(port, host, () => {
  console.log(`[server] Listening on http://${host}:${port} (${process.env.NODE_ENV || 'development'})`);
});

server.on('error', (err) => {
  console.error('[server] Fatal server error:', err);
  process.exit(1);
});

function setupGracefulShutdown(serverInstance) {
  let isShuttingDown = false;
  const shutdown = (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[server] Received ${signal}. Closing HTTP server...`);
    serverInstance.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

setupGracefulShutdown(server);

export default app;
