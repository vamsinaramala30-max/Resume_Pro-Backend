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

import {
  hashOtp,
  verifyOtpAgainstHash,
  createOtpToken,
  createOrReplaceOtpToken,
  getActiveTokenRow,
  invalidatePreviousOtps,
  markOtpUsed,
  deleteOtpTokenById,
  incrementOtpAttempts,
  verifyOtpToken,
} from '../services/otpTokens.service.js';
import { createAuthRouter } from '../routes/auth.js';
import errorHandler from '../middleware/errorHandler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function createMockOtpSupabase({ rpcMode = 'enforce_purpose' } = {}) {
  const tables = {
    email_verification_tokens: [],
    password_reset_tokens: [],
  };
  const rpcCalls = [];

  function matchFilters(row, filters) {
    return filters.every((f) => {
      if (f.op === 'eq') return row[f.col] === f.val;
      if (f.op === 'gt') return String(row[f.col]) > String(f.val);
      if (f.op === 'gte') return String(row[f.col]) >= String(f.val);
      if (f.op === 'lt') return Number(row[f.col]) < Number(f.val);
      return true;
    });
  }

  function makeBuilder(tableName) {
    const state = {
      op: 'select',
      payload: null,
      filters: [],
      orderBy: null,
      limitCount: null,
      singleMode: null,
      returnRows: false,
    };

    const builder = {
      select() {
        if (state.op === 'insert' || state.op === 'update') {
          state.returnRows = true;
        }
        return builder;
      },
      insert(payload) {
        state.op = 'insert';
        state.payload = payload;
        return builder;
      },
      update(payload) {
        state.op = 'update';
        state.payload = payload;
        return builder;
      },
      delete() {
        state.op = 'delete';
        return builder;
      },
      eq(col, val) {
        state.filters.push({ op: 'eq', col, val });
        return builder;
      },
      gt(col, val) {
        state.filters.push({ op: 'gt', col, val });
        return builder;
      },
      gte(col, val) {
        state.filters.push({ op: 'gte', col, val });
        return builder;
      },
      lt(col, val) {
        state.filters.push({ op: 'lt', col, val });
        return builder;
      },
      order(col, opts = {}) {
        state.orderBy = { col, ascending: opts.ascending !== false };
        return builder;
      },
      limit(n) {
        state.limitCount = n;
        return builder;
      },
      maybeSingle() {
        state.singleMode = 'maybeSingle';
        return builder;
      },
      then(resolve, reject) {
        try {
          const rows = tables[tableName];
          if (!rows) {
            return resolve({ data: null, error: { message: `Unknown table ${tableName}` } });
          }

          if (state.op === 'insert') {
            const row = {
              id: crypto.randomUUID(),
              created_at: new Date().toISOString(),
              ...state.payload,
              purpose:
                tableName === 'email_verification_tokens'
                  ? state.payload.purpose ?? 'emailVerification'
                  : undefined,
            };
            rows.push(row);
            const out = state.singleMode ? { ...row } : [{ ...row }];
            return resolve({ data: out, error: null });
          }

          if (state.op === 'update') {
            const matched = [];
            for (const row of rows) {
              if (matchFilters(row, state.filters)) {
                Object.assign(row, state.payload);
                matched.push({ ...row });
              }
            }
            const out = state.singleMode ? (matched[0] ?? null) : matched;
            return resolve({ data: out, error: null });
          }

          if (state.op === 'delete') {
            for (let i = rows.length - 1; i >= 0; i -= 1) {
              if (matchFilters(rows[i], state.filters)) {
                rows.splice(i, 1);
              }
            }
            return resolve({ data: null, error: null });
          }

          let result = rows.filter((r) => matchFilters(r, state.filters)).map((r) => ({ ...r }));
          if (state.orderBy) {
            const { col, ascending } = state.orderBy;
            result.sort((a, b) => {
              if (a[col] === b[col]) return 0;
              return (a[col] > b[col] ? 1 : -1) * (ascending ? 1 : -1);
            });
          }
          if (typeof state.limitCount === 'number') {
            result = result.slice(0, state.limitCount);
          }
          const out = state.singleMode ? (result[0] ?? null) : result;
          return resolve({ data: out, error: null });
        } catch (err) {
          return reject ? reject(err) : resolve({ data: null, error: { message: err.message } });
        }
      },
    };
    return builder;
  }

  return {
    tables,
    rpcCalls,
    from(tableName) {
      return makeBuilder(tableName);
    },
    async rpc(fnName, params) {
      rpcCalls.push({ fnName, params });
      if (rpcMode === 'unavailable') {
        return { data: null, error: { message: 'RPC unavailable' } };
      }
      if (fnName !== 'increment_otp_attempt_atomic') {
        return { data: null, error: { message: `Unknown RPC ${fnName}` } };
      }

      const { p_token_type, p_token_id, p_max_attempts = 5 } = params;
      const nowIso = new Date().toISOString();

      if (p_token_type === 'emailVerification' || p_token_type === 'emailLogin') {
        const row = tables.email_verification_tokens.find(
          (r) =>
            r.id === p_token_id &&
            r.purpose === p_token_type &&
            r.used === false &&
            r.expires_at > nowIso &&
            r.attempts < p_max_attempts
        );
        if (!row) {
          return { data: [{ updated: false, attempts: p_max_attempts, locked: true }], error: null };
        }
        row.attempts += 1;
        return {
          data: [{ updated: true, attempts: row.attempts, locked: row.attempts >= p_max_attempts }],
          error: null,
        };
      }

      if (p_token_type === 'passwordReset') {
        const row = tables.password_reset_tokens.find(
          (r) =>
            r.id === p_token_id &&
            r.used === false &&
            r.expires_at > nowIso &&
            r.attempts < p_max_attempts
        );
        if (!row) {
          return { data: [{ updated: false, attempts: p_max_attempts, locked: true }], error: null };
        }
        row.attempts += 1;
        return {
          data: [{ updated: true, attempts: row.attempts, locked: row.attempts >= p_max_attempts }],
          error: null,
        };
      }

      return { data: null, error: { message: `Invalid token type: ${p_token_type}` } };
    },
  };
}

function createHttpClient(app) {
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

test('E1.1 (1-3): Login & verification OTP creation and independent invalidation', async () => {
  const client = createMockOtpSupabase();
  const userId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  const verRes = await createOrReplaceOtpToken({
    userId,
    tokenType: 'emailVerification',
    otp: '111222',
    expiresAt,
    client,
  });
  assert.equal(verRes.ok, true);
  assert.equal(verRes.row.purpose, 'emailVerification');

  const loginRes = await createOrReplaceOtpToken({
    userId,
    tokenType: 'emailLogin',
    otp: '333444',
    expiresAt,
    client,
  });
  assert.equal(loginRes.ok, true);
  assert.equal(loginRes.row.purpose, 'emailLogin');

  // Both tokens must remain active simultaneously
  const activeVer = await getActiveTokenRow({ userId, tokenType: 'emailVerification', client });
  const activeLogin = await getActiveTokenRow({ userId, tokenType: 'emailLogin', client });
  assert.equal(activeVer?.id, verRes.row.id);
  assert.equal(activeLogin?.id, loginRes.row.id);

  // Invalidating emailLogin must NOT invalidate emailVerification
  await invalidatePreviousOtps({ userId, tokenType: 'emailLogin', client });
  assert.equal(await getActiveTokenRow({ userId, tokenType: 'emailLogin', client }), null);
  assert.equal((await getActiveTokenRow({ userId, tokenType: 'emailVerification', client }))?.id, verRes.row.id);
});

test('E1.1 (4-5): Independent cooldown and independent resend limits across purposes', async () => {
  const client = createMockOtpSupabase();
  const userId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  // Create emailLogin OTP -> triggers cooldown for emailLogin only
  const login1 = await createOrReplaceOtpToken({
    userId,
    tokenType: 'emailLogin',
    otp: '123456',
    expiresAt,
    cooldownMinutes: 1,
    maxResendAttempts: 2,
    client,
  });
  assert.equal(login1.ok, true);

  const loginCooldown = await createOrReplaceOtpToken({
    userId,
    tokenType: 'emailLogin',
    otp: '654321',
    expiresAt,
    cooldownMinutes: 1,
    maxResendAttempts: 2,
    client,
  });
  assert.equal(loginCooldown.ok, false);
  assert.equal(loginCooldown.reason, 'COOLDOWN');

  // emailVerification must NOT be blocked by emailLogin cooldown
  const ver1 = await createOrReplaceOtpToken({
    userId,
    tokenType: 'emailVerification',
    otp: '999888',
    expiresAt,
    cooldownMinutes: 1,
    maxResendAttempts: 2,
    client,
  });
  assert.equal(ver1.ok, true);

  // Exhaust resend limit on emailLogin (cooldownMinutes: 0 so we test resend count)
  // Mark prior login row used/older and push resend_count to maxResendAttempts
  client.tables.email_verification_tokens
    .filter((r) => r.purpose === 'emailLogin')
    .forEach((r) => {
      r.used = true;
      r.resend_count = 2;
    });

  const loginLimit = await createOrReplaceOtpToken({
    userId,
    tokenType: 'emailLogin',
    otp: '777666',
    expiresAt,
    cooldownMinutes: 0,
    maxResendAttempts: 2,
    client,
  });
  assert.equal(loginLimit.ok, false);
  assert.equal(loginLimit.reason, 'RESEND_LIMIT');

  // emailVerification resend limit remains independent
  const ver2 = await createOrReplaceOtpToken({
    userId,
    tokenType: 'emailVerification',
    otp: '555444',
    expiresAt,
    cooldownMinutes: 0,
    maxResendAttempts: 2,
    client,
  });
  assert.equal(ver2.ok, true);
  assert.equal(ver2.row.resend_count, 1);
});

test('E1.1 (6): Purpose-scoped hashing prevents bypass in createOtpToken and createOrReplaceOtpToken', async () => {
  const client = createMockOtpSupabase();
  const userId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const unScopedHash = await hashOtp('123456', 'emailVerification');

  await assert.rejects(
    () =>
      createOtpToken({
        userId,
        tokenType: 'emailLogin',
        otpHash: unScopedHash,
        expiresAt,
        client,
      }),
    /requires raw otp for purpose-scoped hashing/
  );

  await assert.rejects(
    () =>
      createOrReplaceOtpToken({
        userId,
        tokenType: 'emailLogin',
        otpHash: unScopedHash,
        expiresAt,
        client,
      }),
    /requires raw otp for purpose-scoped hashing/
  );

  // Even if a caller passes a bogus otpHash alongside raw otp, createOtpToken enforces purpose-scoped hash
  const created = await createOtpToken({
    userId,
    tokenType: 'emailLogin',
    otp: '123456',
    otpHash: unScopedHash,
    expiresAt,
    client,
  });
  assert.equal(await verifyOtpAgainstHash('123456', created.otp_hash, 'emailLogin'), true);
  assert.equal(await verifyOtpAgainstHash('123456', created.otp_hash, 'emailVerification'), false);
});

test('E1.1 (7-10): Expiration, max attempts, atomic consumption, and concurrent verification', async () => {
  const client = createMockOtpSupabase();
  const userId = crypto.randomUUID();

  // 7. Expiration
  const expiredAt = new Date(Date.now() - 60 * 1000).toISOString();
  await createOtpToken({
    userId,
    tokenType: 'emailLogin',
    otp: '111111',
    expiresAt: expiredAt,
    client,
  });
  const expiredRes = await verifyOtpToken({
    userId,
    tokenType: 'emailLogin',
    otp: '111111',
    client,
  });
  assert.deepEqual(expiredRes, { ok: false, reason: 'OTP_EXPIRED_OR_INVALID' });

  // 8. Maximum attempts (isolated from emailVerification)
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  await createOrReplaceOtpToken({
    userId,
    tokenType: 'emailVerification',
    otp: '222222',
    expiresAt,
    client,
  });
  await createOrReplaceOtpToken({
    userId,
    tokenType: 'emailLogin',
    otp: '333333',
    expiresAt,
    client,
  });

  for (let i = 0; i < 4; i += 1) {
    const r = await verifyOtpToken({ userId, tokenType: 'emailLogin', otp: '000000', maxAttempts: 5, client });
    assert.deepEqual(r, { ok: false, reason: 'INVALID_OTP' });
  }
  const lockedRes = await verifyOtpToken({ userId, tokenType: 'emailLogin', otp: '000000', maxAttempts: 5, client });
  assert.deepEqual(lockedRes, { ok: false, reason: 'OTP_LOCKED' });

  // Verification OTP must still succeed because attempts were isolated
  const verOk = await verifyOtpToken({ userId, tokenType: 'emailVerification', otp: '222222', maxAttempts: 5, client });
  assert.deepEqual(verOk, { ok: true });

  // 9. Atomic consumption prevents replay
  const replay = await verifyOtpToken({ userId, tokenType: 'emailVerification', otp: '222222', maxAttempts: 5, client });
  assert.deepEqual(replay, { ok: false, reason: 'OTP_EXPIRED_OR_INVALID' });

  // 10. Concurrent verification: only one succeeds
  await createOrReplaceOtpToken({
    userId,
    tokenType: 'emailLogin',
    otp: '444444',
    expiresAt,
    cooldownMinutes: 0,
    client,
  });
  const [c1, c2] = await Promise.all([
    verifyOtpToken({ userId, tokenType: 'emailLogin', otp: '444444', client }),
    verifyOtpToken({ userId, tokenType: 'emailLogin', otp: '444444', client }),
  ]);
  const successes = [c1, c2].filter((r) => r.ok === true);
  const failures = [c1, c2].filter((r) => r.ok === false);
  assert.equal(successes.length, 1);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].reason, 'OTP_EXPIRED_OR_INVALID');
});

test('E1.1 (11): RPC token-purpose mapping enforces purpose match and preserves passwordReset', async () => {
  const client = createMockOtpSupabase({ rpcMode: 'enforce_purpose' });
  const userId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  const loginRow = await createOtpToken({ userId, tokenType: 'emailLogin', otp: '123123', expiresAt, client });
  const resetRow = await createOtpToken({
    userId,
    tokenType: 'passwordReset',
    otp: '456456',
    expiresAt,
    client,
  });

  // Calling incrementOtpAttempts with mismatched purpose ('emailVerification') for an 'emailLogin' tokenId must not increment
  const mismatch = await incrementOtpAttempts({
    userId,
    tokenType: 'emailVerification',
    tokenId: loginRow.id,
    maxAttempts: 5,
    client,
  });
  assert.equal(mismatch.locked, true);
  assert.equal(client.rpcCalls[0].params.p_token_type, 'emailVerification');
  assert.equal(loginRow.attempts, 0);

  // Calling with matching purpose ('emailLogin') increments properly
  const match = await incrementOtpAttempts({
    userId,
    tokenType: 'emailLogin',
    tokenId: loginRow.id,
    maxAttempts: 5,
    client,
  });
  assert.equal(match.attempts, 1);
  assert.equal(match.locked, false);
  assert.equal(client.rpcCalls[1].params.p_token_type, 'emailLogin');

  // Password reset RPC mapping remains intact
  const resetInc = await incrementOtpAttempts({
    userId,
    tokenType: 'passwordReset',
    tokenId: resetRow.id,
    maxAttempts: 5,
    client,
  });
  assert.equal(resetInc.attempts, 1);
  assert.equal(client.rpcCalls[2].params.p_token_type, 'passwordReset');
});

test('E1.1 (12): Migration 028 SQL is idempotent, backward-compatible, and preserves RPC security', () => {
  const sql = fs.readFileSync(path.join(ROOT_DIR, 'migrations', '028_otp_purpose_isolation.sql'), 'utf8');

  assert.match(sql, /ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'emailVerification'/i);
  assert.match(sql, /CHECK\s*\(\s*purpose\s+IN\s*\(\s*'emailVerification'\s*,\s*'emailLogin'\s*\)\s*\)/i);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS\s+idx_evt_user_purpose_used_created/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.increment_otp_attempt_atomic\s*\(/i);
  assert.match(sql, /p_token_type\s+TEXT,\s*p_token_id\s+UUID,\s*p_max_attempts\s+INTEGER\s+DEFAULT\s+5/i);
  assert.match(sql, /RETURNS TABLE\s*\(\s*updated\s+BOOLEAN,\s*attempts\s+INTEGER,\s*locked\s+BOOLEAN\s*\)/i);
  assert.match(sql, /AND\s+evt\.purpose\s*=\s*p_token_type/i);
  assert.match(sql, /ELSIF\s+p_token_type\s*=\s*'passwordReset'/i);
  assert.match(sql, /SECURITY DEFINER/i);
  assert.match(sql, /SET search_path\s*=\s*public,\s*pg_temp/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.increment_otp_attempt_atomic\(TEXT, UUID, INTEGER\) FROM PUBLIC, anon, authenticated;/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.increment_otp_attempt_atomic\(TEXT, UUID, INTEGER\) TO service_role;/i);
});

test('E1.1 (13-14): Preflight script prevents false-positive markers, handles missing migration history, and is read-only', () => {
  const sql = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'preflightProduction022_026.sql'), 'utf8');

  // Read-only guarantee: no DDL/DML statements
  assert.equal(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|TRUNCATE)\b/i.test(sql.replace(/--.*$/gm, '')), false);

  // 003 no longer falsely claims verified via 001's update_users_updated_at trigger
  assert.equal(/\('003',\s*'trigger',\s*'public',\s*'users',\s*'update_users_updated_at'\)/.test(sql), false);
  assert.match(sql, /\('003',\s*'repair_col',\s*'public',\s*'users',\s*'last_login'\)/);

  // 011 no longer checks assessment_questions table existence (created by 010)
  assert.equal(/\('011',\s*'table',\s*'public',\s*'assessment_questions'/.test(sql), false);
  assert.match(sql, /\('011',\s*'seed_011'/);

  // 017 verifies its own schema changes and 018 verifies its own seed data (not 017's domain_slug column)
  assert.equal(/\('018',\s*'column',\s*'public',\s*'skill_catalog',\s*'domain_slug'\)/.test(sql), false);
  assert.match(sql, /\('017',\s*'column',\s*'public',\s*'skill_catalog',\s*'domain_slug'\)/);
  assert.match(sql, /\('017',\s*'column',\s*'public',\s*'career_profiles',\s*'professional_field'\)/);
  assert.match(sql, /\('018',\s*'seed_018'/);

  // Honest status reporting for unverified/ambiguous evidence
  assert.match(sql, /STRUCTURAL_PRESENCE_ONLY/);
  assert.match(sql, /EXECUTION_UNVERIFIED/);

  // Missing migration history handling
  assert.match(sql, /supabase_migrations[\s\S]*schema_migrations/);
  assert.match(sql, /WHEN\s+h\.exists_flag\s+THEN\s+query_to_xml/);
});

test('E1.1 (15): Existing auth flows (register, verify-email, login, email-login, password-reset) remain compatible', async () => {
  const prevJwt = process.env.JWT_SECRET;
  const prevRefresh = process.env.JWT_REFRESH_SECRET;
  process.env.JWT_SECRET = 'e1-1-test-jwt-secret-at-least-32-chars!!';
  process.env.JWT_REFRESH_SECRET = 'e1-1-test-refresh-secret-at-least-32-chars!!';

  try {
    const client = createMockOtpSupabase();
    const users = [];
    const sent = [];

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use(
      '/api/auth',
      createAuthRouter({
        users: {
          async findByEmail(email) {
            return users.find((u) => u.email === email) || null;
          },
          async findById(id) {
            return users.find((u) => u.id === id) || null;
          },
          async create(data) {
            const u = {
              id: crypto.randomUUID(),
              role: 'user',
              plan: 'FREE',
              entitlementTier: 'FREE',
              accountStatus: 'active',
              tokenVersion: 0,
              failedLoginAttempts: 0,
              lockedUntil: null,
              ...data,
            };
            users.push(u);
            return { ...u };
          },
          async update(id, patch) {
            const u = users.find((item) => item.id === id);
            if (!u) return null;
            Object.assign(u, patch);
            return { ...u };
          },
        },
        securityAuditLogs: { async create() {} },
        createOrReplaceOtpToken: (args) => createOrReplaceOtpToken({ ...args, client }),
        verifyOtpToken: (args) => verifyOtpToken({ ...args, client }),
        deleteOtpTokenById: (args) => deleteOtpTokenById({ ...args, client }),
        sendVerifyEmailOtp: async ({ toEmail, otp }) => sent.push({ type: 'verify', toEmail, otp }),
        sendForgotPasswordOtp: async ({ toEmail, otp }) => sent.push({ type: 'reset', toEmail, otp }),
        otpLimiter: (req, res, next) => next(),
        authLoginLimiter: (req, res, next) => next(),
        passwordResetLimiter: (req, res, next) => next(),
        refreshLimiter: (req, res, next) => next(),
      })
    );
    app.use(errorHandler);

    const request = createHttpClient(app);

    // 1. Register
    const reg = await request('/api/auth/register', {
      method: 'POST',
      body: { name: 'Alice', email: 'alice@example.com', password: 'Password123!' },
    });
    assert.equal(reg.status, 201);
    const verifyOtp = sent.find((s) => s.type === 'verify')?.otp;
    assert.ok(verifyOtp);

    // 2. Verify email
    const ver = await request('/api/auth/verify-email', {
      method: 'POST',
      body: { email: 'alice@example.com', otp: verifyOtp },
    });
    assert.equal(ver.status, 200);
    assert.equal(ver.body.ok, true);

    // 3. Password login
    const login = await request('/api/auth/login', {
      method: 'POST',
      body: { email: 'alice@example.com', password: 'Password123!' },
    });
    assert.equal(login.status, 200);
    assert.equal(login.body.ok, true);
    assert.equal(login.body.user?.email, 'alice@example.com');

    // 4. Email login request + verify
    const emailLoginReq = await request('/api/auth/email-login-request', {
      method: 'POST',
      body: { email: 'alice@example.com' },
    });
    assert.equal(emailLoginReq.status, 200);
    const loginOtp = sent.filter((s) => s.type === 'verify').at(-1)?.otp;
    assert.ok(loginOtp);

    const emailLoginVer = await request('/api/auth/email-login-verify', {
      method: 'POST',
      body: { email: 'alice@example.com', otp: loginOtp },
    });
    assert.equal(emailLoginVer.status, 200);
    assert.equal(emailLoginVer.body.ok, true);
    assert.equal(emailLoginVer.body.user?.email, 'alice@example.com');

    // 5. Forgot password + reset password
    const forgot = await request('/api/auth/forgot-password', {
      method: 'POST',
      body: { email: 'alice@example.com' },
    });
    assert.equal(forgot.status, 200);
    const resetOtp = sent.find((s) => s.type === 'reset')?.otp;
    assert.ok(resetOtp);

    const reset = await request('/api/auth/reset-password', {
      method: 'POST',
      body: { email: 'alice@example.com', otp: resetOtp, newPassword: 'NewPassword123!' },
    });
    assert.equal(reset.status, 200);
    assert.equal(reset.body.ok, true);
  } finally {
    if (prevJwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevJwt;
    if (prevRefresh === undefined) delete process.env.JWT_REFRESH_SECRET;
    else process.env.JWT_REFRESH_SECRET = prevRefresh;
  }
});
