import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import express from 'express';
import jwt from 'jsonwebtoken';

import { isRazorpayConfigured, getRazorpayWebhookSecret } from '../config/razorpay.js';
import { createPaymentRouter } from '../routes/payment.js';
import contactRouter from '../routes/contact.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import errorHandler from '../middleware/errorHandler.js';
import { detectCareerDocumentType, sanitizeDownloadFilename } from '../services/careerDocument.service.js';

function createRequestClient(app) {
  return async function request(path, { method = 'GET', headers = {}, body } = {}) {
    const reqStream = new PassThrough();
    reqStream.remoteAddress = '127.0.0.1';
    const req = new http.IncomingMessage(reqStream);
    req.method = method;
    req.url = path;
    const normalizedHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    let payloadStr = null;
    if (body !== undefined) {
      payloadStr = typeof body === 'string' ? body : JSON.stringify(body);
      normalizedHeaders['content-length'] = String(Buffer.byteLength(payloadStr));
      if (!normalizedHeaders['content-type']) {
        normalizedHeaders['content-type'] = 'application/json';
      }
    }
    req.headers = normalizedHeaders;

    const res = new http.ServerResponse(req);
    const chunks = [];
    const outSocket = new PassThrough();
    outSocket.writable = true;
    outSocket.write = (chunk, encoding, cb) => {
      if (chunk) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
        chunks.push(buf);
      }
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();
      return true;
    };
    res.assignSocket(outSocket);

    const responsePromise = new Promise((resolve, reject) => {
      res.on('finish', () => {
        const rawText = Buffer.concat(chunks).toString('utf8');
        const headerEnd = rawText.indexOf('\r\n\r\n');
        const bodyText = headerEnd !== -1 ? rawText.slice(headerEnd + 4) : rawText;
        resolve({
          status: res.statusCode,
          text: bodyText,
          async json() {
            return JSON.parse(bodyText);
          },
        });
      });
      res.on('error', reject);
    });

    app(req, res);
    if (payloadStr !== null) req.push(payloadStr);
    req.push(null);
    return responsePromise;
  };
}

test('Razorpay config rejects placeholder keys and webhook secrets', () => {
  const prevId = process.env.RAZORPAY_KEY_ID;
  const prevSec = process.env.RAZORPAY_KEY_SECRET;
  const prevWh = process.env.RAZORPAY_WEBHOOK_SECRET;

  try {
    process.env.RAZORPAY_KEY_ID = 'rzp_test_your_key_id';
    process.env.RAZORPAY_KEY_SECRET = 'your_razorpay_key_secret';
    process.env.RAZORPAY_WEBHOOK_SECRET = 'your_razorpay_webhook_secret';
    assert.equal(isRazorpayConfigured(), false);
    assert.equal(getRazorpayWebhookSecret(), '');

    process.env.RAZORPAY_KEY_ID = 'rzp_test_real123';
    process.env.RAZORPAY_KEY_SECRET = 'sec_real123';
    process.env.RAZORPAY_WEBHOOK_SECRET = 'wh_real123';
    assert.equal(isRazorpayConfigured(), true);
    assert.equal(getRazorpayWebhookSecret(), 'wh_real123');
  } finally {
    if (prevId !== undefined) process.env.RAZORPAY_KEY_ID = prevId;
    else delete process.env.RAZORPAY_KEY_ID;
    if (prevSec !== undefined) process.env.RAZORPAY_KEY_SECRET = prevSec;
    else delete process.env.RAZORPAY_KEY_SECRET;
    if (prevWh !== undefined) process.env.RAZORPAY_WEBHOOK_SECRET = prevWh;
    else delete process.env.RAZORPAY_WEBHOOK_SECRET;
  }
});

test('payment verify & webhook enforce signatures, ownership, and idempotent replay protection', async () => {
  const prevJwt = process.env.JWT_SECRET;
  const prevSecret = process.env.RAZORPAY_KEY_SECRET;
  process.env.JWT_SECRET = 'test-jwt-secret-phase6-at-least-32-chars';
  const rzpSecret = 'test_rzp_secret_abc123';
  const whSecret = 'test_wh_secret_xyz789';
  process.env.RAZORPAY_KEY_SECRET = rzpSecret;

  const dbUsers = new Map([
    ['user-1', { id: 'user-1', email: 'u1@example.com', role: 'user', plan: 'FREE', subscriptionStatus: 'inactive', accountStatus: 'active', emailVerified: true }],
    ['user-2', { id: 'user-2', email: 'u2@example.com', role: 'user', plan: 'FREE', subscriptionStatus: 'inactive', accountStatus: 'active', emailVerified: true }],
  ]);
  const dbPayments = new Map();
  let userUpdateCount = 0;

  const paymentRouter = createPaymentRouter({
    authMiddleware: createAuthMiddleware({ findUserById: async (id) => dbUsers.get(id) || null }),
    isRazorpayConfigured: () => true,
    keySecret: rzpSecret,
    getRazorpayWebhookSecret: () => whSecret,
    getRazorpayClient: () => ({
      orders: {
        create: async (opts) => ({ id: 'order_100', amount: opts.amount, currency: opts.currency }),
        fetch: async () => ({
          id: 'order_100',
          amount: 99900,
          notes: { userId: 'user-1', planId: 'PRO_MONTHLY', plan: 'PRO', durationDays: '30' },
        }),
      },
    }),
    users: {
      findById: async (id) => dbUsers.get(id) || null,
      update: async (id, patch) => {
        userUpdateCount += 1;
        const next = { ...dbUsers.get(id), ...patch };
        dbUsers.set(id, next);
        return next;
      },
    },
    payments: {
      findOne: async ({ paymentId }) => dbPayments.get(paymentId) || null,
      find: async ({ userId }) => Array.from(dbPayments.values()).filter((p) => p.userId === userId),
      upsert: async ({ paymentId }, data) => {
        const rec = { id: paymentId, ...data };
        dbPayments.set(paymentId, rec);
        return rec;
      },
    },
  });

  const app = express();
  app.use('/api/payment/webhook', express.raw({ type: 'application/json' }));
  app.use(express.json());
  app.use('/api/payment', paymentRouter);
  app.use(errorHandler);

  const request = createRequestClient(app);
  const token1 = jwt.sign({ id: 'user-1', email: 'u1@example.com', role: 'user' }, process.env.JWT_SECRET);
  const token2 = jwt.sign({ id: 'user-2', email: 'u2@example.com', role: 'user' }, process.env.JWT_SECRET);

  try {
    // 1. Invalid signature rejected
    const badSig = await request('/api/payment/verify', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token1}` },
      body: { order_id: 'order_100', payment_id: 'pay_100', razorpay_signature: 'bad_sig' },
    });
    assert.equal(badSig.status, 400);

    // 2. Valid signature activates Pro once
    const sig = crypto.createHmac('sha256', rzpSecret).update('order_100|pay_100').digest('hex');
    const okRes = await request('/api/payment/verify', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token1}` },
      body: { order_id: 'order_100', payment_id: 'pay_100', razorpay_signature: sig },
    });
    const okJson = await okRes.json();
    assert.equal(okRes.status, 200);
    assert.equal(okJson.plan, 'PRO');
    assert.equal(userUpdateCount, 1);

    // 3. Replaying same payment_id does NOT re-extend subscription
    const replayRes = await request('/api/payment/verify', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token1}` },
      body: { order_id: 'order_100', payment_id: 'pay_100', razorpay_signature: sig },
    });
    const replayJson = await replayRes.json();
    assert.equal(replayRes.status, 200);
    assert.equal(replayJson.idempotent, true);
    assert.equal(userUpdateCount, 1);

    // 4. Another user cannot claim user-1's payment
    const stealRes = await request('/api/payment/verify', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token2}` },
      body: { order_id: 'order_100', payment_id: 'pay_100', razorpay_signature: sig },
    });
    assert.equal(stealRes.status, 403);

    // 5. Webhook invalid signature rejected; duplicate payment.captured is idempotent
    const whBody = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_100',
            order_id: 'order_100',
            amount: 99900,
            currency: 'INR',
            notes: { userId: 'user-1', plan: 'PRO', durationDays: '30' },
          },
        },
      },
    });
    const badWh = await request('/api/payment/webhook', {
      method: 'POST',
      headers: { 'x-razorpay-signature': 'wrong', 'content-type': 'application/json' },
      body: whBody,
    });
    assert.equal(badWh.status, 400);

    const goodWhSig = crypto.createHmac('sha256', whSecret).update(whBody).digest('hex');
    const goodWh = await request('/api/payment/webhook', {
      method: 'POST',
      headers: { 'x-razorpay-signature': goodWhSig, 'content-type': 'application/json' },
      body: whBody,
    });
    const goodWhJson = await goodWh.json();
    assert.equal(goodWh.status, 200);
    assert.equal(goodWhJson.idempotent, true);
    assert.equal(userUpdateCount, 1);
  } finally {
    if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
    if (prevSecret !== undefined) process.env.RAZORPAY_KEY_SECRET = prevSecret;
    else delete process.env.RAZORPAY_KEY_SECRET;
  }
});

test('contact endpoint fails cleanly with 503 when email client is unconfigured', async () => {
  const prevResend = process.env.RESEND_API_KEY;
  const prevBrevo = process.env.BREVO_API_KEY;
  delete process.env.RESEND_API_KEY;
  delete process.env.BREVO_API_KEY;

  const app = express();
  app.use(express.json());
  app.use('/api/contact', contactRouter);
  app.use(errorHandler);

  const request = createRequestClient(app);
  try {
    const res = await request('/api/contact', {
      method: 'POST',
      body: {
        name: 'Aarav',
        email: 'aarav@example.com',
        subject: 'Help needed',
        message: 'Testing contact endpoint availability check.',
      },
    });
    assert.equal(res.status, 503);
    const json = await res.json();
    assert.equal(json.ok, false);
    assert.equal(json.error.code, 'EMAIL_NOT_CONFIGURED');
  } finally {
    if (prevResend !== undefined) process.env.RESEND_API_KEY = prevResend;
    if (prevBrevo !== undefined) process.env.BREVO_API_KEY = prevBrevo;
  }
});

test('career document magic-byte check validates full 8-byte PNG signature and sanitizes semicolons', () => {
  const truncatedPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x00]);
  assert.equal(detectCareerDocumentType(truncatedPng, 'fake.png', 'image/png'), null);
  assert.equal(sanitizeDownloadFilename('report; filename*=evil.exe'), 'report filename*=evil.exe');
});
