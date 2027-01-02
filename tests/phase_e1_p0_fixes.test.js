import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import crypto from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcryptjs';

import { createAuthRouter } from '../routes/auth.js';
import { createAdminRouter } from '../routes/admin.js';
import errorHandler from '../middleware/errorHandler.js';
import { hashOtp, verifyOtpAgainstHash } from '../services/otpTokens.service.js';

function createClient(app) {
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
    let bodyStr = null;
    if (options.body !== undefined) {
      bodyStr = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
      headers['content-length'] = String(Buffer.byteLength(bodyStr));
      if (!headers['content-type']) headers['content-type'] = 'application/json';
    }
    req.headers = headers;

    const res = new http.ServerResponse(req);
    const chunks = [];
    const out = new PassThrough();
    out.writable = true;
    out.write = (chunk, enc, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc));
      if (typeof enc === 'function') enc();
      else if (typeof cb === 'function') cb();
      return true;
    };
    res.assignSocket(out);

    const done = new Promise((resolve, reject) => {
      res.on('finish', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const idx = raw.indexOf('\r\n\r\n');
        const text = idx !== -1 ? raw.slice(idx + 4) : raw;
        let json = text;
        try {
          json = JSON.parse(text);
        } catch {
          // keep raw text
        }
        resolve({ status: res.statusCode, body: json });
      });
      res.on('error', reject);
    });

    app(req, res);
    if (bodyStr !== null) req.push(bodyStr);
    req.push(null);
    return done;
  };
}

test('Phase E1: otpTokens.service purpose-scopes emailLogin hashes separately from emailVerification', async () => {
  const otp = '482913';
  const verifyHash = await hashOtp(otp, 'emailVerification');
  const loginHash = await hashOtp(otp, 'emailLogin');

  assert.equal(await verifyOtpAgainstHash(otp, verifyHash, 'emailVerification'), true);
  assert.equal(await verifyOtpAgainstHash(otp, verifyHash, 'emailLogin'), false);
  assert.equal(await verifyOtpAgainstHash(otp, loginHash, 'emailLogin'), true);
  assert.equal(await verifyOtpAgainstHash(otp, loginHash, 'emailVerification'), false);
});

test('Phase E1: /verify-email and /email-login-verify reject cross-purpose OTP reuse', async () => {
  const prevJwt = process.env.JWT_SECRET;
  const prevRefresh = process.env.JWT_REFRESH_SECRET;
  process.env.JWT_SECRET = 'e1-test-jwt-secret-at-least-32-chars!!';
  process.env.JWT_REFRESH_SECRET = 'e1-test-refresh-secret-at-least-32-chars!!';

  try {
    const userId = crypto.randomUUID();
    const user = {
      id: userId,
      email: 'otp-sep@example.com',
      name: 'OTP User',
      role: 'user',
      plan: 'FREE',
      entitlementTier: 'FREE',
      accountStatus: 'active',
      emailVerified: false,
      isVerified: false,
      tokenVersion: 0,
      failedLoginAttempts: 0,
      lockedUntil: null,
    };

    const otpRows = [];
    const sent = [];

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use(
      '/api/auth',
      createAuthRouter({
        users: {
          async findByEmail(email) {
            return email === user.email ? { ...user } : null;
          },
          async findById(id) {
            return id === user.id ? { ...user } : null;
          },
          async update(id, patch) {
            Object.assign(user, patch);
            return { ...user };
          },
        },
        securityAuditLogs: {
          async create() {},
        },
        createOrReplaceOtpToken: async ({ userId: uid, tokenType, otpHash, expiresAt }) => {
          otpRows.push({ userId: uid, tokenType, otpHash, expiresAt, used: false });
          return { ok: true, row: { id: crypto.randomUUID() } };
        },
        verifyOtpToken: async ({ userId: uid, tokenType, otp }) => {
          const match = otpRows.findLast((r) => r.userId === uid && r.tokenType === tokenType && !r.used);
          if (!match) return { ok: false, reason: 'OTP_EXPIRED_OR_INVALID' };
          const valid = await bcrypt.compare(otp, match.otpHash);
          if (!valid) return { ok: false, reason: 'INVALID_OTP' };
          match.used = true;
          return { ok: true };
        },
        sendVerifyEmailOtp: async ({ toEmail, otp }) => {
          sent.push({ toEmail, otp });
        },
        otpLimiter: (req, res, next) => next(),
      })
    );
    app.use(errorHandler);

    const request = createClient(app);

    // 1. Issue emailVerification OTP via /resend-verify
    const resendRes = await request('/api/auth/resend-verify', {
      method: 'POST',
      body: { email: user.email },
    });
    assert.equal(resendRes.status, 200);
    const verifyOtp = sent.at(-1).otp;

    // 2. Reject emailVerification OTP at /email-login-verify
    const crossLoginRes = await request('/api/auth/email-login-verify', {
      method: 'POST',
      body: { email: user.email, otp: verifyOtp },
    });
    assert.equal(crossLoginRes.status, 401);

    // 3. Issue emailLogin OTP via /email-login-request
    const loginReqRes = await request('/api/auth/email-login-request', {
      method: 'POST',
      body: { email: user.email },
    });
    assert.equal(loginReqRes.status, 200);
    const loginOtp = sent.at(-1).otp;

    // 4. Reject emailLogin OTP at /verify-email (note: verifyOtp still works for /verify-email)
    const crossVerifyRes = await request('/api/auth/verify-email', {
      method: 'POST',
      body: { email: user.email, otp: loginOtp },
    });
    assert.equal(crossVerifyRes.status, 401);

    // 5. Valid same-purpose login succeeds
    const validLoginRes = await request('/api/auth/email-login-verify', {
      method: 'POST',
      body: { email: user.email, otp: loginOtp },
    });
    assert.equal(validLoginRes.status, 200);
    assert.ok(validLoginRes.body.token);
  } finally {
    if (prevJwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevJwt;
    if (prevRefresh === undefined) delete process.env.JWT_REFRESH_SECRET;
    else process.env.JWT_REFRESH_SECRET = prevRefresh;
  }
});

test('Phase E1: GET /api/admin/users selects account_status and strips PostgREST filter syntax chars', async () => {
  let capturedSelect = '';
  let capturedOr = '';

  const mockQuery = {
    select(cols) {
      capturedSelect = cols;
      return mockQuery;
    },
    order() {
      return mockQuery;
    },
    range() {
      return mockQuery;
    },
    or(expr) {
      capturedOr = expr;
      return mockQuery;
    },
    then(resolve) {
      resolve({
        data: [
          {
            id: '11111111-1111-4111-8111-111111111111',
            email: 'alice@example.com',
            name: 'Alice',
            role: 'user',
            plan: 'FREE',
            entitlement_tier: 'FREE',
            is_founder_lifetime: false,
            account_status: 'suspended',
            email_verified: true,
            created_at: '2027-01-01T00:00:00Z',
          },
        ],
        count: 1,
        error: null,
      });
    },
  };

  const mockSb = {
    from(table) {
      assert.equal(table, 'users');
      return mockQuery;
    },
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/admin',
    createAdminRouter({
      supabaseClient: mockSb,
      authMiddleware: (req, res, next) => {
        req.user = { id: 'admin-id', role: 'admin' };
        next();
      },
      adminAuthMiddleware: (req, res, next) => {
        req.admin = { roleSlug: 'super_admin' };
        next();
      },
      requirePermission: () => (req, res, next) => next(),
      adminReadLimiter: (req, res, next) => next(),
    })
  );
  app.use(errorHandler);

  const request = createClient(app);
  const res = await request('/api/admin/users?search=alice(),.%25_');
  assert.equal(res.status, 200);
  assert.match(capturedSelect, /\baccount_status\b/);
  assert.doesNotMatch(capturedSelect, /(^|,\s*)status(\s*,|$)/);
  assert.equal(capturedOr, 'email.ilike.%alice%,name.ilike.%alice%');
  assert.equal(res.body.users[0].status, 'suspended');
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(__dirname, '..');

test('Phase E1: render.yaml declares admin MFA/JWT and Razorpay mode vars without secret values', () => {
  const renderYaml = fs.readFileSync(path.join(backendRoot, 'render.yaml'), 'utf8');
  for (const key of [
    'ADMIN_MFA_ENCRYPTION_KEY',
    'ADMIN_JWT_SECRET',
    'RAZORPAY_MODE',
    'RAZORPAY_LIVE_BILLING_APPROVED',
  ]) {
    assert.match(renderYaml, new RegExp(`- key: ${key}\\r?\\n\\s+sync: false`));
  }
  assert.match(renderYaml, /- key: PRO_MONTHLY_PRICE_PAISE\r?\n\s+value: "4900"/);
  assert.match(renderYaml, /- key: PRO_YEARLY_PRICE_PAISE\r?\n\s+value: "49900"/);
});

test('Phase E1: preflightProduction022_026.sql Section 1C uses accurate migration markers', () => {
  const sql = fs.readFileSync(path.join(backendRoot, 'scripts/preflightProduction022_026.sql'), 'utf8');
  assert.match(sql, /\('003',\s*'repair_col',\s*'public',\s*'users',\s*'last_login'\)/);
  assert.match(sql, /\('007',\s*'column',\s*'public',\s*'career_profiles',\s*'work_mode'\)/);
  assert.match(sql, /\('008',\s*'index',\s*'public',\s*'document_versions',\s*'idx_document_versions_entity_unique_ver'\)/);
  assert.match(sql, /\('009',\s*'column',\s*'public',\s*'career_documents',\s*'deleted_at'\)/);
  assert.match(sql, /\('012',\s*'index',\s*'public',\s*'resume_versions',\s*'idx_resume_versions_unique_number'\)/);
  assert.doesNotMatch(sql, /\('009',\s*'column',\s*'public',\s*'resumes',\s*'version'\)/);
});
