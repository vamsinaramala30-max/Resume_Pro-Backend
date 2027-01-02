import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import errorHandler from '../middleware/errorHandler.js';
import { createAdminRouter } from '../routes/admin.js';
import { createAiRouter } from '../routes/ai.js';
import { createSubscriberRouter } from '../routes/subscriber.js';
import { isEmailConfigured } from '../config/email.js';
import { getConfiguredProvider } from '../services/ai.service.js';

async function withServer(router, fn) {
  const app = express();
  app.use(express.json());
  app.use('/', router);
  app.use(errorHandler);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('Stage 1.1: admin router uses injected supabaseClient and validates security event UUID', async () => {
  let updatedId = null;
  const mockSb = {
    from(table) {
      assert.equal(table, 'security_events');
      return {
        update(payload) {
          return {
            eq(col, val) {
              assert.equal(col, 'id');
              updatedId = val;
              return {
                select() {
                  return {
                    async single() {
                      return { data: { id: val, status: payload.status }, error: null };
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  };

  const router = createAdminRouter({
    supabaseClient: mockSb,
    authMiddleware: (req, _res, next) => {
      req.user = { id: '11111111-1111-4111-8111-111111111111', role: 'admin' };
      next();
    },
    adminAuthMiddleware: (req, _res, next) => {
      req.admin = { roleSlug: 'super_admin', permissions: new Set(['security.events.manage']) };
      next();
    },
    requirePermission: () => (_req, _res, next) => next(),
  });

  await withServer(router, async (baseUrl) => {
    const badRes = await fetch(`${baseUrl}/security-events/not-a-uuid`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'resolved' }),
    });
    assert.equal(badRes.status, 400);
    const badJson = await badRes.json();
    assert.match(JSON.stringify(badJson), /Invalid security event ID/);

    const validId = '22222222-2222-4222-8222-222222222222';
    const okRes = await fetch(`${baseUrl}/security-events/${validId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'resolved' }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(updatedId, validId);
  });
});

test('Stage 1.2: ai.service exports openai provider and /status reports openai', async () => {
  assert.equal(getConfiguredProvider(), 'openai');
  const router = createAiRouter({
    isAIConfigured: () => true,
    getConfiguredModel: () => 'gpt-4o-mini',
  });
  await withServer(router, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/status`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.provider, 'openai');
    assert.equal(body.mode, 'openai');
  });
});

test('Stage 1.3: subscriber POST /subscribe uses injected subscribers repository', async () => {
  let createdEmail = null;
  const router = createSubscriberRouter({
    subscribers: {
      async findOne() {
        return null;
      },
      async create(record) {
        createdEmail = record.email;
        return record;
      },
    },
  });

  await withServer(router, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'Subscriber.Test@Example.com', name: 'Test' }),
    });
    assert.equal(res.status, 200);
    assert.equal(createdEmail, 'subscriber.test@example.com');
  });
});

test('Stage 1.4: config/env.js requires ADMIN_JWT_SECRET and ADMIN_MFA_ENCRYPTION_KEY in production', () => {
  const envModUrl = pathToFileURL(path.resolve('./config/env.js')).href;
  const baseEnv = {
    PATH: process.env.PATH,
    NODE_ENV: 'production',
    JWT_SECRET: 'ci-test-only-jwt-secret-placeholder-32-chars',
    JWT_REFRESH_SECRET: 'ci-test-only-refresh-secret-placeholder-32ch',
    SUPABASE_URL: 'https://ci-placeholder.supabase.invalid',
    SUPABASE_SERVICE_ROLE_KEY: 'ci-test-only-service-role-placeholder',
  };

  const missingAdminSecrets = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `import(${JSON.stringify(envModUrl)}).then((m) => m.validateRequired());`],
    { cwd: os.tmpdir(), env: baseEnv, encoding: 'utf8' }
  );
  assert.notEqual(missingAdminSecrets.status, 0);

  const validProd = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `import(${JSON.stringify(envModUrl)}).then((m) => m.validateRequired());`],
    {
      cwd: os.tmpdir(),
      env: {
        ...baseEnv,
        ADMIN_JWT_SECRET: 'ci-test-only-admin-jwt-secret-placeholder-32',
        ADMIN_MFA_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      },
      encoding: 'utf8',
    }
  );
  assert.equal(validProd.status, 0);
});

test('Stage 1.5: isEmailConfigured returns false when only BREVO_API_KEY is set', () => {
  const prevResend = process.env.RESEND_API_KEY;
  const prevBrevo = process.env.BREVO_API_KEY;
  try {
    delete process.env.RESEND_API_KEY;
    process.env.BREVO_API_KEY = 'xkeysib-test-only-brevo-key';
    assert.equal(isEmailConfigured(), false);
  } finally {
    if (prevResend !== undefined) process.env.RESEND_API_KEY = prevResend;
    else delete process.env.RESEND_API_KEY;
    if (prevBrevo !== undefined) process.env.BREVO_API_KEY = prevBrevo;
    else delete process.env.BREVO_API_KEY;
  }
});
