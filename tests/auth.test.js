import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';

import { createAuthRouter } from '../routes/auth.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import adminMiddleware from '../middleware/admin.js';
import isPremiumMiddleware from '../middleware/isPremium.js';
import errorHandler from '../middleware/errorHandler.js';
import { getCookieOptions, getCorsAllowedOrigins, isOriginAllowed } from '../config/security.js';
import { hashToken } from '../services/authTokens.js';

function createInMemoryRepos() {
  const usersById = new Map();
  const otpRows = new Map();
  const sentEmails = [];
  let failEmailSend = false;

  const users = {
    async create(data) {
      const id = crypto.randomUUID();
      const row = {
        id,
        name: data.name || '',
        email: (data.email || '').trim().toLowerCase(),
        provider: data.provider || 'email',
        googleId: data.googleId || null,
        avatar: data.avatar || null,
        isVerified: data.isVerified !== false,
        emailVerified: Boolean(data.emailVerified),
        password: data.password || null,
        role: data.role || 'user',
        plan: data.plan || 'FREE',
        subscriptionStatus: data.subscriptionStatus || 'inactive',
        subscriptionStartDate: data.subscriptionStartDate || null,
        subscriptionEndDate: data.subscriptionEndDate || null,
        refreshTokenHash: data.refreshTokenHash || null,
        accountStatus: data.accountStatus || 'active',
        lastLogin: data.lastLogin || null,
        preferences: data.preferences || {},
        phone: data.phone || '',
        bio: data.bio || '',
        location: data.location || '',
        profession: data.profession || '',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      usersById.set(id, row);
      return { ...row };
    },
    async findById(id) {
      const u = usersById.get(id);
      return u ? { ...u } : null;
    },
    async findByEmail(email) {
      if (!email) return null;
      const clean = email.trim().toLowerCase();
      for (const u of usersById.values()) {
        if (u.email === clean) return { ...u };
      }
      return null;
    },
    async findByGoogleId(googleId) {
      if (!googleId) return null;
      for (const u of usersById.values()) {
        if (u.googleId === googleId) return { ...u };
      }
      return null;
    },
    async update(id, data) {
      const existing = usersById.get(id);
      if (!existing) throw new Error('User not found');
      const next = { ...existing };
      for (const [k, v] of Object.entries(data)) {
        if (v !== undefined) next[k] = v;
      }
      next.updatedAt = new Date().toISOString();
      usersById.set(id, next);
      return { ...next };
    },
  };

  async function createOrReplaceOtpToken({ userId, tokenType, otpHash, expiresAt }) {
    for (const row of otpRows.values()) {
      if (row.userId === userId && row.tokenType === tokenType && !row.used) {
        row.used = true;
      }
    }
    const id = crypto.randomUUID();
    const row = {
      id,
      userId,
      tokenType,
      otpHash,
      expiresAt,
      attempts: 0,
      used: false,
      createdAt: new Date().toISOString(),
    };
    otpRows.set(id, row);
    return { ok: true, row };
  }

  async function verifyOtpToken({ userId, tokenType, otp, maxAttempts = 5 }) {
    const candidates = Array.from(otpRows.values())
      .filter((r) => r.userId === userId && r.tokenType === tokenType && !r.used && new Date(r.expiresAt) > new Date())
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const token = candidates[0];
    if (!token) return { ok: false, reason: 'OTP_EXPIRED_OR_INVALID' };
    if (token.attempts >= maxAttempts) return { ok: false, reason: 'OTP_LOCKED' };
    const valid = await bcrypt.compare(otp, token.otpHash);
    if (!valid) {
      token.attempts += 1;
      return { ok: false, reason: 'INVALID_OTP' };
    }
    token.used = true;
    return { ok: true };
  }

  async function deleteOtpTokenById({ tokenId }) {
    if (tokenId) otpRows.delete(tokenId);
  }

  async function sendVerifyEmailOtp({ toEmail, otp }) {
    if (failEmailSend) throw new Error('Simulated email delivery error');
    sentEmails.push({ type: 'verify', toEmail, otp });
    return { id: 'email-1' };
  }

  async function sendForgotPasswordOtp({ toEmail, otp }) {
    if (failEmailSend) throw new Error('Simulated email delivery error');
    sentEmails.push({ type: 'reset', toEmail, otp });
    return { id: 'email-2' };
  }

  return {
    users,
    usersById,
    otpRows,
    sentEmails,
    setFailEmailSend(val) {
      failEmailSend = val;
    },
    createOrReplaceOtpToken,
    verifyOtpToken,
    deleteOtpTokenById,
    sendVerifyEmailOtp,
    sendForgotPasswordOtp,
  };
}

function extractCookie(setCookieHeader, name) {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  for (const item of list) {
    if (item.startsWith(`${name}=`)) {
      return item.split(';')[0];
    }
  }
  return null;
}

function extractRawCookieHeader(res, name) {
  const list = res.getSetCookie ? res.getSetCookie() : [];
  return extractCookie(list, name);
}

function extractCookieAttributes(res, name) {
  const list = res.getSetCookie ? res.getSetCookie() : [];
  return list.find((item) => item.startsWith(`${name}=`)) || '';
}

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
        // Strip HTTP/1.1 header block written by ServerResponse when socket is assigned
        const headerEnd = rawText.indexOf('\r\n\r\n');
        const bodyText = headerEnd !== -1 ? rawText.slice(headerEnd + 4) : rawText;
        const setCookieHeader = res.getHeader('set-cookie');
        const setCookieList = Array.isArray(setCookieHeader)
          ? setCookieHeader
          : setCookieHeader
          ? [String(setCookieHeader)]
          : [];
        resolve({
          status: res.statusCode,
          headers: res.getHeaders(),
          getSetCookie: () => setCookieList,
          async json() {
            return JSON.parse(bodyText);
          },
          async text() {
            return bodyText;
          },
        });
      });
      res.on('error', reject);
    });

    app(req, res);
    if (payloadStr !== null) {
      req.push(payloadStr);
    }
    req.push(null);

    return responsePromise;
  };
}

async function createTestServer() {
  process.env.JWT_SECRET = 'test_jwt_secret_for_auth_suite_32_chars_min';
  process.env.JWT_REFRESH_SECRET = 'test_refresh_secret_for_auth_suite_32_chars';
  process.env.GOOGLE_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';

  const repos = createInMemoryRepos();
  const authMiddleware = createAuthMiddleware({ findUserById: (id) => repos.users.findById(id) });

  const app = express();
  app.use(
    cors({
      origin: (origin, callback) => {
        if (isOriginAllowed(origin)) return callback(null, true);
        return callback(new Error(`CORS policy blocked origin: ${origin}`));
      },
      credentials: true,
    })
  );
  app.use(express.json());
  app.use(cookieParser());

  app.use(
    '/api/auth',
    createAuthRouter({
      users: repos.users,
      createOrReplaceOtpToken: repos.createOrReplaceOtpToken,
      verifyOtpToken: repos.verifyOtpToken,
      deleteOtpTokenById: repos.deleteOtpTokenById,
      sendVerifyEmailOtp: repos.sendVerifyEmailOtp,
      sendForgotPasswordOtp: repos.sendForgotPasswordOtp,
      authMiddleware,
      verifyGoogleIdToken: async (credential) => {
        if (credential === 'valid-google-credential-token-12345') {
          return {
            sub: 'google-sub-123',
            email: 'googleuser@example.com',
            email_verified: true,
            name: 'Google User',
            picture: 'https://example.com/avatar.png',
          };
        }
        throw new Error('Invalid Google token');
      },
    })
  );

  app.get('/api/protected', authMiddleware, (req, res) => {
    res.json({ ok: true, user: req.user });
  });

  app.get('/api/admin/stats', authMiddleware, adminMiddleware, (req, res) => {
    res.json({ ok: true, role: req.user.role });
  });

  app.get('/api/premium/data', authMiddleware, isPremiumMiddleware, (req, res) => {
    res.json({ ok: true, plan: req.dbUser.plan });
  });

  app.use(errorHandler);

  return {
    request: createRequestClient(app),
    repos,
    async close() {},
  };
}

test('full end-to-end authentication flow: signup, login, JWT validation, refresh rotation, logout, RBAC, OTP, and password reset', async (t) => {
  const srv = await createTestServer();
  t.after(() => srv.close());
  const { request, repos } = srv;

  // 1. Signup creates unverified account, sends verification OTP, and does NOT mint a session token
  const regRes = await request('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Aarav Tester',
      email: 'Aarav@Example.com',
      password: 'Password123!',
      rememberMe: true,
    }),
  });
  assert.equal(regRes.status, 201);
  const regBody = await regRes.json();
  assert.equal(regBody.ok, true);
  assert.equal(regBody.needsVerification, true);
  assert.equal(regBody.token, undefined);
  assert.equal(regBody.user.email, 'aarav@example.com');
  assert.equal(regBody.user.emailVerified, false);
  assert.equal(regBody.user.password, undefined);
  assert.equal(regBody.user.hasPassword, true);
  assert.equal(regBody.user.role, 'user');

  // Login blocked while email is unverified
  const unverifiedLogin = await request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'aarav@example.com', password: 'Password123!' }),
  });
  assert.equal(unverifiedLogin.status, 403);

  const regOtp = repos.sentEmails.findLast((e) => e.toEmail === 'aarav@example.com')?.otp;
  assert.match(regOtp, /^\d{6}$/);
  const regVerifyRes = await request('/api/auth/verify-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'aarav@example.com', otp: regOtp }),
  });
  assert.equal(regVerifyRes.status, 200);

  // Now login issues access token + refresh cookie
  const initialLoginRes = await request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'aarav@example.com',
      password: 'Password123!',
      rememberMe: true,
    }),
  });
  assert.equal(initialLoginRes.status, 200);
  const initialLoginBody = await initialLoginRes.json();
  assert.ok(initialLoginBody.token);

  const regCookie = extractRawCookieHeader(initialLoginRes, 'refreshToken');
  const regCookieAttr = extractCookieAttributes(initialLoginRes, 'refreshToken');
  assert.ok(regCookie, 'login must set refreshToken cookie');
  assert.match(regCookieAttr, /HttpOnly/i);

  // Duplicate signup blocked
  const dupRes = await request('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Aarav 2',
      email: 'aarav@example.com',
      password: 'Password123!',
    }),
  });
  assert.equal(dupRes.status, 400);

  // 2. Protected route & /me & RBAC as standard user
  const meRes = await request('/api/auth/me', {
    headers: { Authorization: `Bearer ${initialLoginBody.token}` },
  });
  assert.equal(meRes.status, 200);
  const meBody = await meRes.json();
  assert.equal(meBody.user.email, 'aarav@example.com');

  const adminDenied = await request('/api/admin/stats', {
    headers: { Authorization: `Bearer ${initialLoginBody.token}` },
  });
  assert.equal(adminDenied.status, 403);

  const premiumDenied = await request('/api/premium/data', {
    headers: { Authorization: `Bearer ${initialLoginBody.token}` },
  });
  assert.equal(premiumDenied.status, 403);

  // Refresh token cannot be used as Bearer access token
  const rawRefreshToken = regCookie.split('=')[1];
  const refreshAsAccess = await request('/api/protected', {
    headers: { Authorization: `Bearer ${rawRefreshToken}` },
  });
  assert.equal(refreshAsAccess.status, 401);

  const meRefreshAsAccess = await request('/api/auth/me', {
    headers: { Authorization: `Bearer ${rawRefreshToken}` },
  });
  assert.equal(meRefreshAsAccess.status, 401);

  // 3. Refresh token rotation & reuse detection
  const refreshRes = await request('/api/auth/refresh', {
    method: 'POST',
    headers: { Cookie: regCookie },
  });
  assert.equal(refreshRes.status, 200);
  const refreshBody = await refreshRes.json();
  assert.ok(refreshBody.token);
  const rotatedCookie = extractRawCookieHeader(refreshRes, 'refreshToken');
  assert.ok(rotatedCookie && rotatedCookie !== regCookie, 'refresh must rotate cookie');

  // Verify rememberMe=true refresh JWT has >7d expiration (~30d)
  const decodedRotated = jwt.verify(rotatedCookie.split('=')[1], process.env.JWT_REFRESH_SECRET);
  assert.equal(decodedRotated.rememberMe, true);
  assert.ok(decodedRotated.exp - decodedRotated.iat > 20 * 24 * 60 * 60);

  // Replaying old cookie must trigger SESSION_REVOKED and clear stored hash
  const replayRes = await request('/api/auth/refresh', {
    method: 'POST',
    headers: { Cookie: regCookie },
  });
  assert.equal(replayRes.status, 401);
  const replayBody = await replayRes.json();
  assert.equal(replayBody.error.code, 'SESSION_REVOKED');
  const userAfterReplay = await repos.users.findByEmail('aarav@example.com');
  assert.equal(userAfterReplay.refreshTokenHash, null);

  // 4. Login with rememberMe=false preserves 7d TTL
  const loginRes = await request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'aarav@example.com',
      password: 'Password123!',
      rememberMe: false,
    }),
  });
  assert.equal(loginRes.status, 200);
  const loginBody = await loginRes.json();
  const shortCookie = extractRawCookieHeader(loginRes, 'refreshToken');
  const decodedShort = jwt.verify(shortCookie.split('=')[1], process.env.JWT_REFRESH_SECRET);
  assert.equal(decodedShort.rememberMe, false);
  assert.ok(decodedShort.exp - decodedShort.iat <= 7 * 24 * 60 * 60 + 60);

  // 5. Change password rotates session and rejects wrong password
  const badChangeRes = await request('/api/auth/change-password', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${loginBody.token}`,
    },
    body: JSON.stringify({
      currentPassword: 'WrongPassword!',
      newPassword: 'NewPassword456!',
    }),
  });
  assert.equal(badChangeRes.status, 401);
  const badChangeBody = await badChangeRes.json();
  assert.equal(badChangeBody.error.code, 'INVALID_PASSWORD');

  const changeRes = await request('/api/auth/change-password', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${loginBody.token}`,
      Cookie: shortCookie,
    },
    body: JSON.stringify({
      currentPassword: 'Password123!',
      newPassword: 'NewPassword456!',
    }),
  });
  assert.equal(changeRes.status, 200);
  const changeBody = await changeRes.json();
  assert.ok(changeBody.token, 'change-password must return rotated access token');
  const postChangeCookie = extractRawCookieHeader(changeRes, 'refreshToken');
  assert.ok(postChangeCookie && postChangeCookie !== shortCookie);

  // Old cookie before change-password is now invalid
  const staleRefreshRes = await request('/api/auth/refresh', {
    method: 'POST',
    headers: { Cookie: shortCookie },
  });
  assert.equal(staleRefreshRes.status, 401);

  // 6. Logout via Bearer token fallback when refresh cookie is absent revokes DB refreshTokenHash
  const logoutRes = await request('/api/auth/logout', {
    method: 'POST',
    headers: { Authorization: `Bearer ${changeBody.token}` },
  });
  assert.equal(logoutRes.status, 200);
  const userAfterLogout = await repos.users.findByEmail('aarav@example.com');
  assert.equal(userAfterLogout.refreshTokenHash, null);

  // 7. Forgot password + Reset password
  repos.setFailEmailSend(true);
  const failedForgot = await request('/api/auth/forgot-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'aarav@example.com' }),
  });
  assert.equal(failedForgot.status, 502);
  assert.equal(
    Array.from(repos.otpRows.values()).filter((r) => r.tokenType === 'passwordReset' && !r.used).length,
    0,
    'failed email send must roll back unsent OTP'
  );

  repos.setFailEmailSend(false);
  const forgotRes = await request('/api/auth/forgot-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'aarav@example.com' }),
  });
  assert.equal(forgotRes.status, 200);
  const resetOtp = repos.sentEmails.findLast((e) => e.type === 'reset')?.otp;
  assert.match(resetOtp, /^\d{6}$/);

  const resetRes = await request('/api/auth/reset-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'aarav@example.com',
      otp: resetOtp,
      newPassword: 'ResetPassword789!',
    }),
  });
  assert.equal(resetRes.status, 200);

  // Login with reset password works
  const loginAfterReset = await request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'aarav@example.com',
      password: 'ResetPassword789!',
    }),
  });
  assert.equal(loginAfterReset.status, 200);
  const { token: activeToken } = await loginAfterReset.json();

  // 8. RBAC promotion & Founder/Admin separation enforced immediately by authMiddleware
  await repos.users.update(regBody.user.id, { role: 'admin' });
  const adminAllowed = await request('/api/admin/stats', {
    headers: { Authorization: `Bearer ${activeToken}` },
  });
  assert.equal(adminAllowed.status, 200);

  // Founder lifetime user gets Premium access WITHOUT admin privileges
  await repos.users.update(regBody.user.id, { role: 'user', isFounderLifetime: true, entitlementTier: 'FOUNDER' });
  const founderPremium = await request('/api/premium/data', {
    headers: { Authorization: `Bearer ${activeToken}` },
  });
  assert.equal(founderPremium.status, 200);
  const founderAdminDenied = await request('/api/admin/stats', {
    headers: { Authorization: `Bearer ${activeToken}` },
  });
  assert.equal(founderAdminDenied.status, 403);

  await repos.users.update(regBody.user.id, { accountStatus: 'suspended' });
  const suspendedProtected = await request('/api/protected', {
    headers: { Authorization: `Bearer ${activeToken}` },
  });
  assert.equal(suspendedProtected.status, 403);
  const suspendedBody = await suspendedProtected.json();
  assert.equal(suspendedBody.error.code, 'ACCOUNT_SUSPENDED');

  // 9. Email verification + Email OTP login + Google OAuth
  const unverifiedUser = await repos.users.create({
    name: 'Unverified User',
    email: 'verify@example.com',
    emailVerified: false,
    isVerified: false,
    role: 'user',
    plan: 'FREE',
  });
  const resendRes = await request('/api/auth/resend-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: unverifiedUser.email }),
  });
  assert.equal(resendRes.status, 200);
  const verifyOtp = repos.sentEmails.findLast((e) => e.toEmail === 'verify@example.com')?.otp;
  assert.match(verifyOtp, /^\d{6}$/);

  const verifyRes = await request('/api/auth/verify-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'verify@example.com', otp: verifyOtp }),
  });
  assert.equal(verifyRes.status, 200);
  const verifiedRecord = await repos.users.findById(unverifiedUser.id);
  assert.equal(verifiedRecord.emailVerified, true);

  // Email OTP login
  const otpReqRes = await request('/api/auth/email-login-request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'verify@example.com' }),
  });
  assert.equal(otpReqRes.status, 200);
  const loginOtp = repos.sentEmails.findLast((e) => e.toEmail === 'verify@example.com')?.otp;
  const otpVerifyRes = await request('/api/auth/email-login-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'verify@example.com', otp: loginOtp }),
  });
  assert.equal(otpVerifyRes.status, 200);
  const otpLoginBody = await otpVerifyRes.json();
  assert.ok(otpLoginBody.token);
  assert.equal(otpLoginBody.user.hasPassword, false);

  // Google OAuth login
  const googleRes = await request('/api/auth/google', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential: 'valid-google-credential-token-12345' }),
  });
  assert.equal(googleRes.status, 200);
  const googleBody = await googleRes.json();
  assert.equal(googleBody.user.email, 'googleuser@example.com');
  assert.equal(googleBody.user.provider, 'google');
  assert.equal(googleBody.user.hasPassword, false);
});

test('account lockout blocks brute-force password attempts after 5 failures', async (t) => {
  const srv = await createTestServer();
  t.after(() => srv.close());
  const { request, repos } = srv;

  const passwordHash = await bcrypt.hash('CorrectPass123', 10);
  await repos.users.create({
    name: 'Lockout User',
    email: 'lockout@example.com',
    password: passwordHash,
  });

  for (let i = 0; i < 4; i++) {
    const res = await request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'lockout@example.com', password: 'Wrong' }),
    });
    assert.equal(res.status, 401);
  }

  const fifthRes = await request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'lockout@example.com', password: 'Wrong' }),
  });
  assert.equal(fifthRes.status, 429);
  const fifthBody = await fifthRes.json();
  assert.equal(fifthBody.error.code, 'ACCOUNT_LOCKED');

  // Even correct password is blocked while locked
  const lockedCorrect = await request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'lockout@example.com', password: 'CorrectPass123' }),
  });
  assert.equal(lockedCorrect.status, 429);
});

test('security config dynamically evaluates cookie options and production CORS allowlist', () => {
  const prevEnv = {
    NODE_ENV: process.env.NODE_ENV,
    COOKIE_SAME_SITE: process.env.COOKIE_SAME_SITE,
    COOKIE_SECURE: process.env.COOKIE_SECURE,
    FRONTEND_URL: process.env.FRONTEND_URL,
    ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
    ALLOW_VERCEL_PREVIEWS: process.env.ALLOW_VERCEL_PREVIEWS,
  };

  try {
    process.env.NODE_ENV = 'development';
    delete process.env.COOKIE_SAME_SITE;
    delete process.env.COOKIE_SECURE;
    const devCookies = getCookieOptions();
    assert.equal(devCookies.httpOnly, true);
    assert.equal(devCookies.sameSite, 'lax');
    assert.equal(devCookies.secure, false);

    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'https://resume-pro.vercel.app';
    process.env.ALLOWED_ORIGINS = 'https://custom.example.com/';
    process.env.ALLOW_VERCEL_PREVIEWS = 'true';
    const prodCookies = getCookieOptions();
    assert.equal(prodCookies.httpOnly, true);
    assert.equal(prodCookies.sameSite, 'none');
    assert.equal(prodCookies.secure, true);

    assert.deepEqual(getCorsAllowedOrigins(), ['https://custom.example.com', 'https://resume-pro.vercel.app']);
    assert.equal(isOriginAllowed('https://resume-pro.vercel.app'), true);
    assert.equal(isOriginAllowed('https://custom.example.com/'), true);
    assert.equal(isOriginAllowed('https://preview-branch.vercel.app'), true);
    assert.equal(isOriginAllowed('https://evil.example.com'), false);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('hashToken produces deterministic SHA-256 hex digest for refresh token storage', () => {
  const digest1 = hashToken('sample-refresh-token');
  const digest2 = hashToken('sample-refresh-token');
  assert.equal(digest1, digest2);
  assert.equal(digest1.length, 64);
  assert.notEqual(digest1, 'sample-refresh-token');
});
