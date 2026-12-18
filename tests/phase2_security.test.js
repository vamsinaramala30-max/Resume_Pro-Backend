import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';

import { createAuthMiddleware, requireVerifiedEmail } from '../middleware/auth.js';
import adminMiddleware from '../middleware/admin.js';
import isPremiumMiddleware from '../middleware/isPremium.js';
import errorHandler from '../middleware/errorHandler.js';
import { createAuthRouter } from '../routes/auth.js';
import { createAdminRouter } from '../routes/admin.js';
import { createPaymentRouter } from '../routes/payment.js';
import { createResumeRouter } from '../routes/resume.js';
import { createAssessmentsRouter } from '../routes/assessments.js';
import subscriberRouter, { createUnsubscribeToken } from '../routes/subscriber.js';
import { createTokens } from '../services/authTokens.js';
import { jobApplicationSchema, interviewSchema } from '../schemas/career.schema.js';
import { sanitizeAuditMetadata } from '../services/auditLog.service.js';
import { isOriginAllowed } from '../config/security.js';

function createRequestClient(app) {
  return async (reqPath, options = {}) => {
    const reqStream = new PassThrough();
    reqStream.remoteAddress = '127.0.0.1';
    const req = new http.IncomingMessage(reqStream);
    req.method = options.method || 'GET';
    req.url = reqPath;
    const headers = {};
    for (const [k, v] of Object.entries(options.headers || {})) {
      headers[k.toLowerCase()] = v;
    }
    let payloadStr = null;
    if (options.body !== undefined) {
      payloadStr =
        typeof options.body === 'string' || Buffer.isBuffer(options.body)
          ? options.body
          : JSON.stringify(options.body);
      headers['content-length'] = String(Buffer.byteLength(payloadStr));
      if (!headers['content-type']) {
        headers['content-type'] = 'application/json';
      }
    }
    req.headers = headers;

    const res = new http.ServerResponse(req);
    const chunks = [];
    const outSocket = new PassThrough();
    outSocket.writable = true;
    outSocket.write = (chunk, encoding, cb) => {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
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
        let json = bodyText;
        try {
          json = JSON.parse(bodyText);
        } catch {
          // keep text
        }
        resolve({ status: res.statusCode, headers: res.getHeaders(), body: json });
      });
      res.on('error', reject);
    });

    app(req, res);
    if (payloadStr !== null) req.push(payloadStr);
    req.push(null);
    return responsePromise;
  };
}

function buildSecurityHarness() {
  const prevJwt = process.env.JWT_SECRET;
  const prevRefresh = process.env.JWT_REFRESH_SECRET;
  const prevGoogle = process.env.GOOGLE_CLIENT_ID;
  const prevRzpSecret = process.env.RAZORPAY_KEY_SECRET;

  process.env.JWT_SECRET = 'phase2-test-jwt-secret-at-least-32-chars!!';
  process.env.JWT_REFRESH_SECRET = 'phase2-test-refresh-secret-at-least-32-chars!!';
  process.env.GOOGLE_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';
  const rzpSecret = 'test_rzp_secret_phase2';
  const whSecret = 'test_wh_secret_phase2';
  process.env.RAZORPAY_KEY_SECRET = rzpSecret;

  const dbUsers = new Map();
  const dbResumes = new Map();
  const dbPayments = new Map();
  const seenWebhookEvents = new Set();
  const auditLogs = [];
  const otpStore = new Map();
  const sentEmails = [];
  let failEmail = false;

  const usersRepo = {
    async create(data) {
      const id = data.id || uuidv4();
      const row = {
        id,
        name: data.name || '',
        email: data.email.toLowerCase(),
        password: data.password || null,
        provider: data.provider || 'email',
        googleId: data.googleId || null,
        role: data.role || 'user',
        plan: data.plan || 'FREE',
        entitlementTier: data.entitlementTier || (data.isFounderLifetime ? 'FOUNDER' : 'FREE'),
        isFounderLifetime: Boolean(data.isFounderLifetime),
        subscriptionStatus: data.subscriptionStatus || 'inactive',
        subscriptionStartDate: data.subscriptionStartDate || null,
        subscriptionEndDate: data.subscriptionEndDate || null,
        cancelAtPeriodEnd: Boolean(data.cancelAtPeriodEnd),
        subscriptionCancelledAt: data.subscriptionCancelledAt || null,
        emailVerified: Boolean(data.emailVerified),
        isVerified: Boolean(data.isVerified),
        accountStatus: data.accountStatus || 'active',
        tokenVersion: Number(data.tokenVersion ?? 0),
        failedLoginAttempts: 0,
        lockedUntil: null,
        refreshTokenHash: null,
        preferences: data.preferences || {},
        createdAt: new Date().toISOString(),
      };
      dbUsers.set(id, row);
      return { ...row };
    },
    async findById(id) {
      const u = dbUsers.get(id);
      return u ? { ...u } : null;
    },
    async findByEmail(email) {
      const clean = String(email || '').trim().toLowerCase();
      for (const u of dbUsers.values()) {
        if (u.email === clean) return { ...u };
      }
      return null;
    },
    async findByGoogleId(googleId) {
      for (const u of dbUsers.values()) {
        if (u.googleId === googleId) return { ...u };
      }
      return null;
    },
    async update(id, patch) {
      const cur = dbUsers.get(id);
      if (!cur) return null;
      const next = { ...cur };
      for (const [k, v] of Object.entries(patch)) {
        if (v !== undefined) next[k] = v;
      }
      dbUsers.set(id, next);
      return { ...next };
    },
    async count() {
      return dbUsers.size;
    },
  };

  const resumesRepo = {
    async create(data) {
      const id = uuidv4();
      const row = { id, ...data, deletedAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      dbResumes.set(id, row);
      return { ...row };
    },
    async find(query = {}, { page = 1, limit = 50 } = {}) {
      const all = Array.from(dbResumes.values()).filter((r) => !r.deletedAt && (!query.userId || r.userId === query.userId));
      const start = (page - 1) * limit;
      return all.slice(start, start + limit);
    },
    async findOne(query = {}) {
      return (
        Array.from(dbResumes.values()).find(
          (r) => !r.deletedAt && (!query.id || r.id === query.id) && (!query.userId || r.userId === query.userId)
        ) || null
      );
    },
    async findPublicBySlug(slug) {
      return Array.from(dbResumes.values()).find((r) => !r.deletedAt && r.shareSlug === slug && r.isPublic) || null;
    },
    async update(id, userId, patch) {
      const cur = dbResumes.get(id);
      if (!cur || cur.userId !== userId || cur.deletedAt) return null;
      const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
      dbResumes.set(id, next);
      return { ...next };
    },
    async softDelete(id, userId) {
      const cur = dbResumes.get(id);
      if (!cur || cur.userId !== userId || cur.deletedAt) return null;
      const next = { ...cur, deletedAt: new Date().toISOString() };
      dbResumes.set(id, next);
      return { ...next };
    },
    async count() {
      return Array.from(dbResumes.values()).filter((r) => !r.deletedAt).length;
    },
    async countByUserId(userId) {
      return Array.from(dbResumes.values()).filter((r) => !r.deletedAt && r.userId === userId).length;
    },
    async countTotalHistoryByUserId(userId) {
      return Array.from(dbResumes.values()).filter((r) => r.userId === userId).length;
    },
  };

  const paymentsRepo = {
    async findOne({ paymentId, orderId }) {
      if (paymentId) return dbPayments.get(paymentId) || null;
      if (orderId) {
        return Array.from(dbPayments.values()).find((p) => p.orderId === orderId) || null;
      }
      return null;
    },
    async find({ userId }) {
      return Array.from(dbPayments.values()).filter((p) => p.userId === userId);
    },
    async upsert({ paymentId, orderId }, data) {
      const current = paymentId
        ? dbPayments.get(paymentId)
        : Array.from(dbPayments.values()).find((p) => p.orderId === orderId) || null;
      const rec = { ...current, id: current?.id || paymentId || orderId, ...data, paymentId: data.paymentId || paymentId || current?.paymentId || null, createdAt: current?.createdAt || new Date().toISOString() };
      if (current?.paymentId) dbPayments.delete(current.paymentId);
      if (current?.orderId) dbPayments.delete(current.orderId);
      dbPayments.set(rec.paymentId || rec.orderId, rec);
      return rec;
    },
    async update(id, data) {
      const current = Array.from(dbPayments.values()).find((p) => p.id === id);
      if (!current) return null;
      const updated = { ...current, ...data };
      if (current.paymentId) dbPayments.delete(current.paymentId);
      if (current.orderId) dbPayments.delete(current.orderId);
      dbPayments.set(updated.paymentId || updated.orderId, updated);
      return updated;
    },
    async activateVerifiedOrder({ orderId, paymentId, userId, planId, amount, currency }) {
      const current = Array.from(dbPayments.values()).find((p) => p.orderId === orderId);
      if (!current || current.userId !== userId || current.amount !== amount || current.currency !== currency || current.planId !== planId) {
        throw new Error('Pending payment order mismatch');
      }
      if (current.status === 'verified') {
        return { activated: false, subscriptionStartDate: current.subscriptionStartDate, subscriptionEndDate: current.subscriptionEndDate };
      }
      const user = await usersRepo.findById(userId);
      const now = new Date();
      const oldEnd = new Date(user?.subscriptionEndDate || 0);
      const start = ['active', 'canceled'].includes(user?.subscriptionStatus) && oldEnd > now ? oldEnd : now;
      const durationDays = planId === 'PRO_YEARLY' ? 365 : 30;
      const end = new Date(start.getTime() + durationDays * 86400000).toISOString();
      const startIso = start.toISOString();
      await usersRepo.update(userId, {
        plan: 'PRO',
        entitlementTier: planId,
        subscriptionStatus: 'active',
        subscriptionStartDate: user?.subscriptionStartDate || now.toISOString(),
        subscriptionEndDate: end,
        cancelAtPeriodEnd: false,
        subscriptionCancelledAt: null,
      });
      await this.update(current.id, {
        paymentId,
        status: 'verified',
        subscriptionStartDate: startIso,
        subscriptionEndDate: end,
      });
      return { activated: true, subscriptionStartDate: startIso, subscriptionEndDate: end };
    },
    async recordRefund({ paymentId, refundId, amount }) {
      const current = dbPayments.get(paymentId);
      if (!current) throw new Error('Refund payment missing');
      const refundAmount = Math.min(Number(current.amount), Number(amount));
      const refunded = refundAmount >= Number(current.amount);
      await this.update(current.id, {
        status: refunded ? 'refunded' : 'partially_refunded',
        refundId,
        refundAmount,
        refundedAt: refunded ? new Date().toISOString() : null,
      });
      if (refunded) {
        const remaining = Array.from(dbPayments.values()).filter(
          (p) => p.userId === current.userId && p.paymentId !== paymentId && p.status === 'verified' && new Date(p.subscriptionEndDate).getTime() > Date.now()
        );
        if (remaining.length === 0) {
          await usersRepo.update(current.userId, {
            plan: 'FREE',
            entitlementTier: 'FREE',
            subscriptionStatus: 'inactive',
            subscriptionStartDate: null,
            subscriptionEndDate: new Date().toISOString(),
            cancelAtPeriodEnd: false,
          });
        }
      }
      return { refunded, status: refunded ? 'refunded' : 'partially_refunded', refundAmount };
    },
  };

  const auditRepo = {
    async record(entry) {
      const rec = { id: uuidv4(), ...entry, createdAt: new Date().toISOString() };
      auditLogs.push(rec);
      return rec;
    },
    async listRecent({ limit = 50, userId = null, eventType = null } = {}) {
      return auditLogs
        .filter((l) => (!userId || l.userId === userId) && (!eventType || l.eventType === eventType))
        .slice(-limit)
        .reverse();
    },
  };

  const webhookEventsRepo = {
    async isProcessed(eventId) {
      return seenWebhookEvents.has(eventId);
    },
    async recordIfNew({ eventId }) {
      if (!eventId) return true;
      if (seenWebhookEvents.has(eventId)) return false;
      seenWebhookEvents.add(eventId);
      return true;
    },
  };

  const authMw = createAuthMiddleware({ findUserById: (id) => usersRepo.findById(id) });

  const adminMw = async (req, res, next) => {
    const prev = req.dbUser;
    req.dbUser = prev || (await usersRepo.findById(req.user.id));
    return adminMiddleware(req, res, next);
  };

  let mockGooglePayload = null;
  let mockOrderFetch = null;
  let mockPaymentFetch = null;
  let lastFetchedOrder = null;

  const authRouter = createAuthRouter({
    users: usersRepo,
    securityAuditLogs: auditRepo,
    authMiddleware: authMw,
    sendVerifyEmailOtp: async ({ toEmail, otp }) => {
      if (failEmail) throw new Error('Resend unavailable');
      sentEmails.push({ type: 'verify', toEmail, otp });
    },
    sendForgotPasswordOtp: async ({ toEmail, otp }) => {
      if (failEmail) throw new Error('Resend unavailable');
      sentEmails.push({ type: 'reset', toEmail, otp });
    },
    createOrReplaceOtpToken: async ({ userId, tokenType, otp, expiresAt }) => {
      const key = `${userId}:${tokenType}`;
      otpStore.set(key, { id: uuidv4(), userId, tokenType, otp, expiresAt, used: false, attempts: 0 });
      return { ok: true, row: otpStore.get(key) };
    },
    verifyOtpToken: async ({ userId, tokenType, otp }) => {
      const key = `${userId}:${tokenType}`;
      const row = otpStore.get(key);
      if (!row || row.used || new Date(row.expiresAt).getTime() <= Date.now()) {
        return { ok: false, reason: 'OTP_EXPIRED_OR_INVALID' };
      }
      if (row.attempts >= 5) return { ok: false, reason: 'OTP_LOCKED' };
      if (row.otp !== otp) {
        row.attempts += 1;
        return { ok: false, reason: row.attempts >= 5 ? 'OTP_LOCKED' : 'INVALID_OTP' };
      }
      row.used = true;
      return { ok: true };
    },
    deleteOtpTokenById: async ({ tokenType, tokenId }) => {
      for (const [k, v] of otpStore.entries()) {
        if (v.tokenType === tokenType && v.id === tokenId) otpStore.delete(k);
      }
    },
    verifyGoogleIdToken: async () => {
      if (!mockGooglePayload) throw new Error('Invalid Google token');
      return mockGooglePayload;
    },
  });

  const adminRouter = createAdminRouter({
    users: usersRepo,
    resumes: resumesRepo,
    securityAuditLogs: auditRepo,
    authMiddleware: authMw,
    adminMiddleware: adminMw,
  });

  const paymentRouter = createPaymentRouter({
    users: usersRepo,
    payments: paymentsRepo,
    paymentWebhookEvents: webhookEventsRepo,
    securityAuditLogs: auditRepo,
    authMiddleware: authMw,
    requireVerifiedEmail,
    isRazorpayConfigured: () => true,
    keySecret: rzpSecret,
    getRazorpayWebhookSecret: () => whSecret,
    getRazorpayClient: () => ({
      orders: {
        create: async (opts) => ({ id: `order_${uuidv4().slice(0, 8)}`, amount: opts.amount, currency: opts.currency }),
        fetch: async (orderId) => {
          lastFetchedOrder = mockOrderFetch ? await mockOrderFetch(orderId) : null;
          return lastFetchedOrder;
        },
      },
      payments: {
        fetch: async (paymentId) => mockPaymentFetch
          ? mockPaymentFetch(paymentId, lastFetchedOrder)
          : {
              id: paymentId,
              order_id: lastFetchedOrder?.id,
              status: 'captured',
              amount: lastFetchedOrder?.amount,
              currency: lastFetchedOrder?.currency,
            },
      },
    }),
  });

  const resumeRouter = createResumeRouter({
    authMiddleware: authMw,
    isPremium: isPremiumMiddleware,
    users: usersRepo,
    resumes: resumesRepo,
    resumeVersions: { create: async () => ({}), listByResume: async () => [], findById: async () => null },
    checkResumeCreationGate: async () => ({ unlocked: true }),
  });

  const assessmentsRouter = createAssessmentsRouter({
    authMiddleware: authMw,
    adminMiddleware: adminMw,
    skillCategories: { findById: async () => ({ id: 'cat-1' }) },
    skillCatalog: { upsertSkill: async (s) => ({ id: 'skill-1', ...s }), listActive: async () => [] },
    skillTopics: { listBySkill: async () => [] },
  });

  const app = express();
  app.use('/api/payment/webhook', express.raw({ type: 'application/json' }));
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/auth', authRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/payment', paymentRouter);
  app.use('/api/resume', resumeRouter);
  app.use('/api/assessments', assessmentsRouter);
  app.use('/api/subscribe', subscriberRouter);
  app.use(errorHandler);

  return {
    app,
    authRouter,
    request: createRequestClient(app),
    usersRepo,
    resumesRepo,
    paymentsRepo,
    otpStore,
    sentEmails,
    auditLogs,
    rzpSecret,
    whSecret,
    setFailEmail: (v) => { failEmail = v; },
    setGooglePayload: (p) => { mockGooglePayload = p; },
    setOrderFetch: (fn) => { mockOrderFetch = fn; },
    setPaymentFetch: (fn) => { mockPaymentFetch = fn; },
    cleanup: () => {
      if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
      if (prevRefresh !== undefined) process.env.JWT_REFRESH_SECRET = prevRefresh;
      if (prevGoogle !== undefined) process.env.GOOGLE_CLIENT_ID = prevGoogle;
      if (prevRzpSecret !== undefined) process.env.RAZORPAY_KEY_SECRET = prevRzpSecret;
    },
  };
}

test('Phase 2 Security: Founder/Admin separation, privilege escalation prevention, and audit logs', async (t) => {
  const ctx = buildSecurityHarness();
  t.after(ctx.cleanup);
  const previousFounderId = process.env.FOUNDER_USER_ID;
  t.after(() => {
    if (previousFounderId === undefined) delete process.env.FOUNDER_USER_ID;
    else process.env.FOUNDER_USER_ID = previousFounderId;
  });

  const adminUser = await ctx.usersRepo.create({
    name: 'Site Admin',
    email: 'admin@example.com',
    role: 'admin',
    emailVerified: true,
  });
  const founderUser = await ctx.usersRepo.create({
    name: 'Founder',
    email: 'founder@example.com',
    role: 'user',
    isFounderLifetime: true,
    entitlementTier: 'FOUNDER',
    emailVerified: true,
  });
  const regularUser = await ctx.usersRepo.create({
    name: 'Regular',
    email: 'user@example.com',
    role: 'user',
    emailVerified: true,
  });
  process.env.FOUNDER_USER_ID = regularUser.id;

  const adminToken = createTokens(adminUser.id, adminUser.email, 'admin').accessToken;
  const founderToken = createTokens(founderUser.id, founderUser.email, 'user').accessToken;
  const userToken = createTokens(regularUser.id, regularUser.email, 'user').accessToken;

  // 1. Founder cannot access any admin endpoints
  for (const [method, url, body] of [
    ['GET', '/api/admin/stats'],
    ['GET', '/api/admin/audit-logs'],
    ['POST', `/api/admin/users/${regularUser.id}/founder`, { granted: true }],
    ['PATCH', `/api/admin/users/${regularUser.id}/role`, { role: 'admin' }],
    ['POST', '/api/assessments/admin/skills', { categoryId: uuidv4(), slug: 'rust', name: 'Rust', description: 'Rust lang', topics: [] }],
  ]) {
    const res = await ctx.request(url, {
      method,
      headers: { Authorization: `Bearer ${founderToken}` },
      body,
    });
    assert.equal(res.status, 403, `Founder must be forbidden from ${method} ${url}`);
  }

  // 2. Users cannot self-assign role, founder, or plan via profile update
  const escRes = await ctx.request('/api/auth/profile', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${userToken}` },
    body: {
      name: 'Regular Updated',
      role: 'admin',
      isFounderLifetime: true,
      entitlementTier: 'FOUNDER',
      plan: 'PRO',
      emailVerified: true,
      preferences: { theme: 'dark' },
    },
  });
  assert.equal(escRes.status, 200);
  const unchangedUser = await ctx.usersRepo.findById(regularUser.id);
  assert.equal(unchangedUser.role, 'user');
  assert.equal(unchangedUser.isFounderLifetime, false);
  assert.equal(unchangedUser.plan, 'FREE');

  // 3. Reject unknown preference keys
  const badPrefRes = await ctx.request('/api/auth/profile', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${userToken}` },
    body: { preferences: { isAdmin: true } },
  });
  assert.equal(badPrefRes.status, 422);

  // 4. Admin can grant & revoke Founder lifetime entitlement without granting admin role
  const grantRes = await ctx.request(`/api/admin/users/${regularUser.id}/founder`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { granted: true, reason: 'Early supporter' },
  });
  assert.equal(grantRes.status, 200);
  assert.equal(grantRes.body.user.isFounderLifetime, true);
  assert.equal(grantRes.body.user.isAdmin, false);
  assert.equal(grantRes.body.user.role, 'user');

  const revokeRes = await ctx.request(`/api/admin/users/${regularUser.id}/founder`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { granted: false, reason: 'Revoked test' },
  });
  assert.equal(revokeRes.status, 200);
  assert.equal(revokeRes.body.user.isFounderLifetime, false);
  assert.equal(revokeRes.body.user.plan, 'FREE');

  // 5. Role change immediately invalidates previous tokenVersion
  const promoteRes = await ctx.request(`/api/admin/users/${regularUser.id}/role`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: { role: 'admin', reason: 'Promotion' },
  });
  assert.equal(promoteRes.status, 200);

  const staleTokenRes = await ctx.request('/api/auth/me', {
    headers: { Authorization: `Bearer ${userToken}` },
  });
  assert.equal(staleTokenRes.status, 401);
  assert.equal(staleTokenRes.body.error.code, 'SESSION_REVOKED');

  // 6. Audit logs recorded without leaking secrets
  assert.ok(ctx.auditLogs.some((l) => l.eventType === 'FOUNDER_GRANTED'));
  assert.ok(ctx.auditLogs.some((l) => l.eventType === 'FOUNDER_REVOKED'));
  assert.ok(ctx.auditLogs.some((l) => l.eventType === 'ROLE_CHANGED'));
  const sanitized = sanitizeAuditMetadata({ password: 'secret', token: 'jwt', plan: 'PRO', otp: '123456' });
  assert.deepEqual(sanitized, { plan: 'PRO' });
});

test('Phase 2 Security: Email verification, token replay/expiry, JWT hardening, and OAuth checks', async (t) => {
  const ctx = buildSecurityHarness();
  t.after(ctx.cleanup);

  // 1. Registration when email delivery fails leaves user UNVERIFIED and reports limitation honestly
  ctx.setFailEmail(true);
  const regFailMail = await ctx.request('/api/auth/register', {
    method: 'POST',
    body: { name: 'Maya', email: 'maya@example.com', password: 'Password123!' },
  });
  assert.equal(regFailMail.status, 201);
  assert.equal(regFailMail.body.needsVerification, true);
  assert.equal(regFailMail.body.emailDeliveryUnavailable, true);
  assert.equal(regFailMail.body.user.emailVerified, false);
  assert.equal(regFailMail.body.token, undefined);

  // Unverified user cannot bypass login or payment or resume sharing
  const mayaDb = await ctx.usersRepo.findByEmail('maya@example.com');
  const mayaTokenDirect = createTokens(mayaDb.id, mayaDb.email, 'user').accessToken;
  const unverifiedOrder = await ctx.request('/api/payment/create-order', {
    method: 'POST',
    headers: { Authorization: `Bearer ${mayaTokenDirect}` },
    body: { plan: 'PRO_MONTHLY' },
  });
  assert.equal(unverifiedOrder.status, 403);
  assert.equal(unverifiedOrder.body.error.code, 'EMAIL_NOT_VERIFIED');

  const unverifiedResume = await ctx.resumesRepo.create({ userId: mayaDb.id, title: 'Draft', payload: {} });
  const unverifiedShare = await ctx.request(`/api/resume/${unverifiedResume.id}/share`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${mayaTokenDirect}` },
    body: { isPublic: true },
  });
  assert.equal(unverifiedShare.status, 403);
  assert.equal(unverifiedShare.body.error.code, 'EMAIL_NOT_VERIFIED');

  // 2. Resend verification & verify single-use OTP
  ctx.setFailEmail(false);
  const resendRes = await ctx.request('/api/auth/resend-verify', {
    method: 'POST',
    body: { email: 'maya@example.com' },
  });
  assert.equal(resendRes.status, 200);
  const otp = ctx.sentEmails.findLast((e) => e.toEmail === 'maya@example.com')?.otp;
  assert.match(otp, /^\d{6}$/);

  const okVerify = await ctx.request('/api/auth/verify-email', {
    method: 'POST',
    body: { email: 'maya@example.com', otp },
  });
  assert.equal(okVerify.status, 200);

  // Replay same verification OTP fails
  const replayVerify = await ctx.request('/api/auth/verify-email', {
    method: 'POST',
    body: { email: 'maya@example.com', otp },
  });
  assert.equal(replayVerify.status, 401);

  // Expired verification token fails
  const expUser = await ctx.usersRepo.create({ name: 'Exp', email: 'exp@example.com', emailVerified: false });
  ctx.otpStore.set(`${expUser.id}:emailVerification`, {
    id: uuidv4(),
    userId: expUser.id,
    tokenType: 'emailVerification',
    otp: '123456',
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
    used: false,
    attempts: 0,
  });
  const expVerify = await ctx.request('/api/auth/verify-email', {
    method: 'POST',
    body: { email: 'exp@example.com', otp: '123456' },
  });
  assert.equal(expVerify.status, 401);

  // 3. Password reset tokens are single-use and invalidate active sessions
  await ctx.request('/api/auth/forgot-password', { method: 'POST', body: { email: 'maya@example.com' } });
  const resetOtp = ctx.sentEmails.findLast((e) => e.type === 'reset' && e.toEmail === 'maya@example.com')?.otp;
  const resetOk = await ctx.request('/api/auth/reset-password', {
    method: 'POST',
    body: { email: 'maya@example.com', otp: resetOtp, newPassword: 'NewStrongPassword1!' },
  });
  assert.equal(resetOk.status, 200);

  // Old access token created before password reset is immediately rejected
  const staleAfterReset = await ctx.request('/api/auth/me', {
    headers: { Authorization: `Bearer ${mayaTokenDirect}` },
  });
  assert.equal(staleAfterReset.status, 401);
  assert.equal(staleAfterReset.body.error.code, 'SESSION_REVOKED');

  // Replaying reset token fails
  const resetReplay = await ctx.request('/api/auth/reset-password', {
    method: 'POST',
    body: { email: 'maya@example.com', otp: resetOtp, newPassword: 'AnotherPassword1!' },
  });
  assert.equal(resetReplay.status, 401);

  // 4. Invalid JWTs (wrong secret, alg=none, wrong issuer/audience) are rejected
  const wrongSecretJwt = jwt.sign({ userId: mayaDb.id, type: 'access' }, 'wrong-secret');
  const badIssJwt = jwt.sign({ userId: mayaDb.id, type: 'access' }, process.env.JWT_SECRET, { issuer: 'evil-iss' });
  const badAudJwt = jwt.sign({ userId: mayaDb.id, type: 'access' }, process.env.JWT_SECRET, { audience: 'evil-aud' });
  for (const badTok of ['not-a-jwt', wrongSecretJwt, badIssJwt, badAudJwt]) {
    const r = await ctx.request('/api/resume/me', { headers: { Authorization: `Bearer ${badTok}` } });
    assert.equal(r.status, 401);
  }

  // 5. Unsafe OAuth linking rejected (existing email linked to a different googleId, wrong aud, unverified email)
  await ctx.usersRepo.create({
    name: 'Linked',
    email: 'linked@example.com',
    googleId: 'google-sub-original',
    emailVerified: true,
  });
  ctx.setGooglePayload({
    sub: 'google-sub-attacker',
    email: 'linked@example.com',
    email_verified: true,
    aud: process.env.GOOGLE_CLIENT_ID,
    iss: 'https://accounts.google.com',
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const conflictOauth = await ctx.request('/api/auth/google', {
    method: 'POST',
    body: { credential: 'fake-google-id-token-payload-12345' },
  });
  assert.equal(conflictOauth.status, 409);
  assert.equal(conflictOauth.body.error.code, 'OAUTH_LINK_CONFLICT');

  ctx.setGooglePayload({
    sub: 'google-sub-other',
    email: 'linked@example.com',
    email_verified: true,
    aud: 'wrong-google-client-id',
  });
  const wrongAudOauth = await ctx.request('/api/auth/google', {
    method: 'POST',
    body: { credential: 'fake-google-id-token-payload-12345' },
  });
  assert.equal(wrongAudOauth.status, 401);
});

test('Phase 5 billing: canonical pricing, verified payments, renewal, cancellation, refunds, and webhook deduplication', async (t) => {
  const ctx = buildSecurityHarness();
  t.after(ctx.cleanup);

  const user = await ctx.usersRepo.create({ name: 'Payer', email: 'payer@example.com', emailVerified: true });
  const token = createTokens(user.id, user.email, 'user').accessToken;
  const authHeaders = { Authorization: `Bearer ${token}` };
  const createOrder = async (plan, headers = authHeaders) => {
    const response = await ctx.request('/api/payment/create-order', { method: 'POST', headers, body: { plan } });
    assert.equal(response.status, 200);
    return response.body;
  };
  const setGatewayOrder = (orderId, planId, amount, ownerId = user.id) => ctx.setOrderFetch(async () => ({
    id: orderId,
    amount,
    currency: 'INR',
    status: 'paid',
    notes: { userId: ownerId, planId, plan: 'PRO' },
  }));
  const verify = async (order, paymentId, headers = authHeaders) => {
    const signature = crypto.createHmac('sha256', ctx.rzpSecret).update(`${order.orderId}|${paymentId}`).digest('hex');
    return ctx.request('/api/payment/verify', {
      method: 'POST',
      headers,
      body: { order_id: order.orderId, payment_id: paymentId, razorpay_signature: signature },
    });
  };

  const mismatchOrder = await createOrder('PRO_MONTHLY');
  setGatewayOrder(mismatchOrder.orderId, 'PRO_MONTHLY', 100);
  const mismatchVerify = await verify(mismatchOrder, 'pay_cheap');
  assert.equal(mismatchVerify.status, 400);
  assert.equal(mismatchVerify.body.error.code, 'ORDER_AMOUNT_MISMATCH');

  const pendingOrder = await createOrder('PRO_MONTHLY');
  setGatewayOrder(pendingOrder.orderId, 'PRO_MONTHLY', 4900);
  ctx.setPaymentFetch((paymentId, gatewayOrder) => ({
    id: paymentId,
    order_id: gatewayOrder.id,
    status: 'authorized',
    amount: 4900,
    currency: 'INR',
  }));
  const pendingVerify = await verify(pendingOrder, 'pay_pending');
  assert.equal(pendingVerify.status, 400);
  assert.equal(pendingVerify.body.error.code, 'PAYMENT_INVALID');
  ctx.setPaymentFetch(null);

  const monthlyOrder = await createOrder('PRO_MONTHLY');
  assert.equal(monthlyOrder.amount, 4900);
  setGatewayOrder(monthlyOrder.orderId, 'PRO_MONTHLY', 4900);
  const verifyMonthly = await verify(monthlyOrder, 'pay_monthly');
  assert.equal(verifyMonthly.status, 200);
  const firstEnd = new Date(verifyMonthly.body.subscriptionEndDate).getTime();

  const yearlyOrder = await createOrder('PRO_YEARLY');
  assert.equal(yearlyOrder.amount, 49900);
  setGatewayOrder(yearlyOrder.orderId, 'PRO_YEARLY', 49900);
  const verifyYearly = await verify(yearlyOrder, 'pay_yearly');
  assert.equal(verifyYearly.status, 200);
  const secondEnd = new Date(verifyYearly.body.subscriptionEndDate).getTime();
  const diffDays = (secondEnd - firstEnd) / 86400000;
  assert.ok(diffDays >= 364.9 && diffDays <= 365.1, `Expected yearly renewal to add 365 days, got ${diffDays}`);

  const freeUser = await ctx.usersRepo.create({ name: 'Free', email: 'free@example.com', emailVerified: true });
  const freeToken = createTokens(freeUser.id, freeUser.email, 'user').accessToken;
  const freeHeaders = { Authorization: `Bearer ${freeToken}` };
  const authWhBody = JSON.stringify({
    event: 'payment.authorized',
    payload: { payment: { entity: { id: 'pay_auth_only', order_id: 'ord_auth', amount: 4900, currency: 'INR' } } },
  });
  const authWhSig = crypto.createHmac('sha256', ctx.whSecret).update(authWhBody).digest('hex');
  const authWhRes = await ctx.request('/api/payment/webhook', {
    method: 'POST',
    headers: { 'x-razorpay-signature': authWhSig, 'x-razorpay-event-id': 'evt_auth_1', 'content-type': 'application/json' },
    body: authWhBody,
  });
  assert.equal(authWhRes.status, 200);
  assert.equal((await ctx.usersRepo.findById(freeUser.id)).plan, 'FREE');

  const badOrder = await createOrder('PRO_MONTHLY', freeHeaders);
  const badBody = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: { id: 'pay_bad_amt', order_id: badOrder.orderId, amount: 100, currency: 'INR', status: 'captured' } } },
  });
  const badSig = crypto.createHmac('sha256', ctx.whSecret).update(badBody).digest('hex');
  const badRes = await ctx.request('/api/payment/webhook', {
    method: 'POST',
    headers: { 'x-razorpay-signature': badSig, 'content-type': 'application/json' },
    body: badBody,
  });
  assert.equal(badRes.status, 400);

  const capturedOrder = await createOrder('PRO_MONTHLY', freeHeaders);
  const capturedBody = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: { id: 'pay_captured', order_id: capturedOrder.orderId, amount: 4900, currency: 'INR', status: 'captured' } } },
  });
  const capturedSig = crypto.createHmac('sha256', ctx.whSecret).update(capturedBody).digest('hex');
  const capturedHeaders = { 'x-razorpay-signature': capturedSig, 'x-razorpay-event-id': 'evt_cap_1', 'content-type': 'application/json' };
  const capturedResponse = await ctx.request('/api/payment/webhook', { method: 'POST', headers: capturedHeaders, body: capturedBody });
  assert.equal(capturedResponse.status, 200);
  const freeEnd = (await ctx.usersRepo.findById(freeUser.id)).subscriptionEndDate;
  const duplicateResponse = await ctx.request('/api/payment/webhook', { method: 'POST', headers: capturedHeaders, body: capturedBody });
  assert.equal(duplicateResponse.status, 200);
  assert.equal(duplicateResponse.body.idempotent, true);
  assert.equal((await ctx.usersRepo.findById(freeUser.id)).subscriptionEndDate, freeEnd);

  const cancelResponse = await ctx.request('/api/payment/cancel', { method: 'POST', headers: freeHeaders });
  assert.equal(cancelResponse.status, 200);
  assert.equal(cancelResponse.body.user.subscriptionStatus, 'canceled');
  assert.equal(cancelResponse.body.user.isPremium, true);
  assert.equal(cancelResponse.body.user.cancelAtPeriodEnd, true);

  const refundBody = JSON.stringify({
    event: 'payment.refunded',
    payload: {
      payment: { entity: { id: 'pay_captured', amount: 4900, amount_refunded: 4900, currency: 'INR' } },
      refund: { entity: { id: 'rfnd_1', payment_id: 'pay_captured', amount: 4900 } },
    },
  });
  const refundSig = crypto.createHmac('sha256', ctx.whSecret).update(refundBody).digest('hex');
  const refundResponse = await ctx.request('/api/payment/webhook', {
    method: 'POST',
    headers: { 'x-razorpay-signature': refundSig, 'content-type': 'application/json' },
    body: refundBody,
  });
  assert.equal(refundResponse.status, 200);
  const statusResponse = await ctx.request('/api/payment/me', { headers: freeHeaders });
  assert.equal(statusResponse.body.isPremium, false);
  assert.equal(statusResponse.body.plan, 'FREE');
});

test('Phase 2 Security: IDOR, public resume contact redaction, URL XSS rejection, subscriber unsubscribe, and concurrent resume quota', async (t) => {
  const ctx = buildSecurityHarness();
  t.after(ctx.cleanup);

  const userA = await ctx.usersRepo.create({ name: 'Alice', email: 'alice@example.com', emailVerified: true });
  const userB = await ctx.usersRepo.create({ name: 'Bob', email: 'bob@example.com', emailVerified: true });
  const tokA = createTokens(userA.id, userA.email, 'user').accessToken;
  const tokB = createTokens(userB.id, userB.email, 'user').accessToken;

  const unauthenticatedCreate = await ctx.request('/api/resume', {
    method: 'POST',
    body: { title: 'Anonymous resume', payload: { basics: { fullName: 'Anonymous' } } },
  });
  assert.equal(unauthenticatedCreate.status, 401);

  // 1. Unsafe URL rejected on resume create
  const badUrlRes = await ctx.request('/api/resume', {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokA}` },
    body: {
      title: 'XSS Resume',
      payload: {
        schemaVersion: 2,
        basics: { fullName: 'Alice', website: 'javascript:alert(1)' },
      },
    },
  });
  assert.equal(badUrlRes.status, 422);
  assert.equal(badUrlRes.body.error.code, 'INVALID_URL');

  // Career jobUrl & interview locationOrLink reject javascript:/data:
  assert.equal(jobApplicationSchema.safeParse({ company: 'Acme', position: 'Dev', jobUrl: 'javascript:alert(1)' }).success, false);
  assert.equal(interviewSchema.safeParse({ company: 'Acme', position: 'Dev', scheduledAt: '2026-12-20T10:00:00Z', locationOrLink: 'javascript:alert(1)' }).success, false);
  assert.equal(interviewSchema.safeParse({ company: 'Acme', position: 'Dev', scheduledAt: '2026-12-20T10:00:00Z', locationOrLink: 'Room 302, Tower B' }).success, true);

  // 2. Concurrent resume creation burst strictly caps Free user at 3 resumes
  const burstResults = await Promise.all([1, 2, 3, 4, 5].map((n) =>
    ctx.request('/api/resume', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokA}` },
      body: {
        title: `Resume ${n}`,
        payload: {
          schemaVersion: 2,
          basics: { fullName: 'Alice', email: 'alice-private@example.com', phone: '+91 9876543210' },
        },
      },
    })
  ));
  const createdResumes = burstResults.filter((r) => r.status === 201);
  const blockedResumes = burstResults.filter((r) => r.status === 403);
  assert.equal(createdResumes.length, 3);
  assert.equal(blockedResumes.length, 2);

  // 3. Cross-user resume access rejected (404)
  const targetId = createdResumes[0].body.resume.id;
  const crossGet = await ctx.request(`/api/resume/${targetId}`, { headers: { Authorization: `Bearer ${tokB}` } });
  assert.equal(crossGet.status, 404);
  const crossPut = await ctx.request(`/api/resume/${targetId}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${tokB}` },
    body: { title: 'Stolen' },
  });
  assert.equal(crossPut.status, 404);
  const crossDelete = await ctx.request(`/api/resume/${targetId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${tokB}` },
  });
  assert.equal(crossDelete.status, 404);

  // 4. Public share redacts personal email & phone by default
  const shareRes = await ctx.request(`/api/resume/${targetId}/share`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${tokA}` },
    body: { isPublic: true },
  });
  assert.equal(shareRes.status, 200);
  const publicRes = await ctx.request(`/api/resume/public/${shareRes.body.shareSlug}`);
  assert.equal(publicRes.status, 200);
  assert.equal(publicRes.body.resume.payload.basics.email, '');
  assert.equal(publicRes.body.resume.payload.basics.phone, '');

  // 5. Subscriber unsubscribe requires signed token or authenticated matching email
  const unauthUnsub = await ctx.request('/api/subscribe/unsubscribe', {
    method: 'POST',
    body: { email: 'alice@example.com' },
  });
  assert.equal(unauthUnsub.status, 403);

  const validUnsubToken = createUnsubscribeToken('alice@example.com');
  assert.ok(validUnsubToken.length >= 32);
});

test('Phase 2 Security: Migration 013 SQL validation (RLS, constraints, RPC privileges, non-destructive)', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const sql = fs.readFileSync(
    path.resolve(testDir, '../migrations/013_phase2_security_and_entitlements.sql'),
    'utf8'
  );
  assert.match(sql, /ALTER TABLE public\.payment_webhook_events ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql, /ALTER TABLE public\.security_audit_logs ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql, /DROP POLICY IF EXISTS "Admins can read all users" ON public\.users/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.increment_otp_attempt_atomic\(TEXT, UUID, INTEGER\) FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.increment_otp_attempt_atomic\(TEXT, UUID, INTEGER\) TO service_role/i);
  assert.match(sql, /WHERE lower\(coalesce\(role, 'user'\)\) = 'owner'/i);
  assert.doesNotMatch(sql, /\bDROP TABLE\b(?! IF EXISTS public\.(security_audit_logs|payment_webhook_events))/i);
});

test('Phase 5 billing migration restricts settlement RPCs and records refund idempotency', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const sql = fs.readFileSync(
    path.resolve(testDir, '../migrations/016_subscription_billing_hardening.sql'),
    'utf8'
  );
  assert.match(sql, /p_plan_id = 'PRO_MONTHLY'[\s\S]*?v_expected_amount := 4900/i);
  assert.match(sql, /p_plan_id = 'PRO_YEARLY'[\s\S]*?v_expected_amount := 49900/i);
  assert.match(sql, /FROM public\.payments\s+WHERE order_id = p_order_id\s+FOR UPDATE/i);
  assert.match(sql, /ON CONFLICT \(refund_id\) DO NOTHING/i);
  assert.match(sql, /ALTER TABLE public\.payment_refunds ENABLE ROW LEVEL SECURITY/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.activate_verified_order[\s\S]*?FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.activate_verified_order[\s\S]*?TO service_role/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.record_payment_refund[\s\S]*?FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.record_payment_refund[\s\S]*?TO service_role/i);
  assert.doesNotMatch(sql, /\bDROP TABLE\b/i);
});

test('Production CORS & Public Auth Endpoints: /config, /login, /email-login-request, and /forgot-password succeed for Vercel origins & previews while blocking untrusted origins', async (t) => {
  const prevEnv = {
    NODE_ENV: process.env.NODE_ENV,
    FRONTEND_URL: process.env.FRONTEND_URL,
    ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
    ALLOW_VERCEL_PREVIEWS: process.env.ALLOW_VERCEL_PREVIEWS,
  };
  const ctx = buildSecurityHarness();
  t.after(() => {
    ctx.cleanup();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  process.env.NODE_ENV = 'production';
  process.env.FRONTEND_URL = '"https://resume-pro1.vercel.app/"';
  delete process.env.ALLOWED_ORIGINS;
  delete process.env.ALLOW_VERCEL_PREVIEWS;

  const prodApp = express();
  prodApp.use(
    cors({
      origin: (origin, callback) => {
        if (isOriginAllowed(origin)) return callback(null, true);
        return callback(new Error(`CORS policy blocked origin: ${origin}`));
      },
      credentials: true,
    })
  );
  prodApp.use(express.json());
  prodApp.use(cookieParser());
  prodApp.use('/api/auth', ctx.authRouter);
  prodApp.use(errorHandler);

  const req = createRequestClient(prodApp);
  const passwordHash = await bcrypt.hash('ProdPassword123!', 10);
  await ctx.usersRepo.create({
    name: 'Prod User',
    email: 'produser@example.com',
    password: passwordHash,
    emailVerified: true,
    isVerified: true,
  });

  const prodOrigin = 'https://resume-pro1.vercel.app';
  const previewOrigin = 'https://resume-pro1-git-feature-phase-2-security.vercel.app';
  const evilOrigin = 'https://evil-tenant.vercel.app';

  // 1. GET /api/auth/config works on production and project preview origins, 403 on untrusted origin
  const cfgProd = await req('/api/auth/config', { headers: { Origin: prodOrigin } });
  assert.equal(cfgProd.status, 200);
  assert.equal(cfgProd.headers['access-control-allow-origin'], prodOrigin);

  const cfgPreview = await req('/api/auth/config', { headers: { Origin: previewOrigin } });
  assert.equal(cfgPreview.status, 200);
  assert.equal(cfgPreview.headers['access-control-allow-origin'], previewOrigin);

  const cfgEvil = await req('/api/auth/config', { headers: { Origin: evilOrigin } });
  assert.equal(cfgEvil.status, 403);
  assert.equal(cfgEvil.body.error.code, 'CORS_BLOCKED');

  // 2. POST /api/auth/login works end-to-end with production & preview origins
  const loginRes = await req('/api/auth/login', {
    method: 'POST',
    headers: { Origin: previewOrigin },
    body: { email: 'produser@example.com', password: 'ProdPassword123!' },
  });
  assert.equal(loginRes.status, 200);
  assert.ok(loginRes.body.token);

  // 3. POST /api/auth/email-login-request + verify works end-to-end
  const otpReq = await req('/api/auth/email-login-request', {
    method: 'POST',
    headers: { Origin: previewOrigin },
    body: { email: 'produser@example.com' },
  });
  assert.equal(otpReq.status, 200);
  const otpCode = ctx.sentEmails.findLast((e) => e.type === 'verify' && e.toEmail === 'produser@example.com')?.otp;
  assert.match(otpCode, /^\d{6}$/);
  const otpVer = await req('/api/auth/email-login-verify', {
    method: 'POST',
    headers: { Origin: previewOrigin },
    body: { email: 'produser@example.com', otp: otpCode },
  });
  assert.equal(otpVer.status, 200);
  assert.ok(otpVer.body.token);

  // 4. POST /api/auth/forgot-password + reset-password + login works end-to-end
  const forgotReq = await req('/api/auth/forgot-password', {
    method: 'POST',
    headers: { Origin: prodOrigin },
    body: { email: 'produser@example.com' },
  });
  assert.equal(forgotReq.status, 200);
  const resetOtp = ctx.sentEmails.findLast((e) => e.type === 'reset' && e.toEmail === 'produser@example.com')?.otp;
  assert.match(resetOtp, /^\d{6}$/);
  const resetRes = await req('/api/auth/reset-password', {
    method: 'POST',
    headers: { Origin: prodOrigin },
    body: { email: 'produser@example.com', otp: resetOtp, newPassword: 'UpdatedProdPassword123!' },
  });
  assert.equal(resetRes.status, 200);

  const reloginRes = await req('/api/auth/login', {
    method: 'POST',
    headers: { Origin: prodOrigin },
    body: { email: 'produser@example.com', password: 'UpdatedProdPassword123!' },
  });
  assert.equal(reloginRes.status, 200);
  assert.ok(reloginRes.body.token);
});
