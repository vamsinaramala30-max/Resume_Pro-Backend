import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import express from 'express';
import jwt from 'jsonwebtoken';

import { buildCanonicalAtsReport } from '../services/atsContract.js';
import {
  analyzeATS,
  chatWithUsage,
  getClient,
  isProviderQuotaExhaustedError,
  isRetryableProviderError,
  mapProviderError,
  parseDurationHeaderToMs,
  parseRetryAfterMs,
} from '../services/ai.service.js';
import {
  clearMemoryQuotaState,
  getUserAiUsage,
  reserveAiQuotaSlot,
} from '../services/aiQuota.service.js';
import { createAiLimiter } from '../middleware/rateLimiters.js';
import { createAiRouter } from '../routes/ai.js';
import { createAssessmentsRouter } from '../routes/assessments.js';
import { isMissingAssessmentSchemaError, loadUserAssessmentSnapshot } from '../services/skillEvidence.service.js';
import AppError from '../shared/errors/AppError.js';
import errorHandler from '../middleware/errorHandler.js';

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
        const headerBlock = headerEnd !== -1 ? rawText.slice(0, headerEnd) : '';
        const bodyText = headerEnd !== -1 ? rawText.slice(headerEnd + 4) : rawText;
        const respHeaders = {};
        for (const line of headerBlock.split('\r\n').slice(1)) {
          const idx = line.indexOf(':');
          if (idx > 0) {
            respHeaders[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
          }
        }
        resolve({
          status: res.statusCode,
          headers: respHeaders,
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

const SAMPLE_RESUME = {
  schemaVersion: 2,
  basics: {
    fullName: 'Priya Nair',
    headline: 'Senior Backend Engineer',
    email: 'priya@example.com',
    phone: '+91 98765 43210',
    linkedin: 'https://linkedin.com/in/priya',
  },
  summary: {
    content: 'Backend engineer with 5 years of experience scaling Node.js and PostgreSQL services across distributed systems.',
  },
  experience: [
    {
      id: 'e1',
      role: 'Senior Backend Engineer',
      company: 'FinScale',
      startDate: 'Jan 2022',
      current: true,
      bullets: [
        'Architected distributed REST APIs handling 60k RPM with 99.98% uptime.',
        'Reduced PostgreSQL query latency by 40% across core billing pipelines.',
      ],
    },
  ],
  projects: [
    {
      id: 'p1',
      name: 'PulseTrace',
      techStack: ['Node.js', 'Docker'],
      description: 'Tracing collector',
      bullets: ['Processed 10k spans/sec'],
    },
  ],
  education: [{ id: 'ed1', degree: 'B.Tech', institution: 'NIT', endDate: '2020' }],
  skills: [{ id: 's1', category: 'Core', items: ['Node.js', 'PostgreSQL', 'Docker', 'TypeScript', 'Redis'] }],
};

test('Error 1: ATS canonical contract validates scores without fabricating and aligns /analyze and /ats responses', async () => {
  assert.throws(() => buildCanonicalAtsReport(null), { code: 'ATS_INVALID_REPORT', statusCode: 502 });
  assert.throws(() => buildCanonicalAtsReport({ matchedKeywords: ['Node.js'] }), {
    code: 'ATS_INVALID_REPORT',
    statusCode: 502,
  });

  const aiReport = await analyzeATS(SAMPLE_RESUME, 'Seeking Node.js, PostgreSQL, Docker, Kubernetes.', {
    chatRunner: async () => ({
      content: JSON.stringify({
        atsScore: 84,
        readabilityScore: 82,
        matchedKeywords: ['Node.js', 'PostgreSQL'],
        missingKeywords: ['Kubernetes'],
        formattingIssues: [],
        suggestions: [{ priority: 'medium', title: 'Add Kubernetes', reason: 'In JD', action: 'Add if experienced' }],
        scoreExplanation: 'Strong backend alignment.',
      }),
      model: 'gpt-4o-mini',
      usage: { promptTokens: 80, completionTokens: 40 },
    }),
  });

  assert.equal(aiReport.source, 'ai');
  assert.equal(aiReport.total, aiReport.atsScore);
  assert.ok(['A+', 'A', 'B', 'C', 'D', 'F'].includes(aiReport.grade));

  const prevJwt = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-secret-production-errors-32-chars!!';
  const usersMap = new Map([
    ['u-ats-1', { id: 'u-ats-1', email: 'ats@example.com', role: 'user', plan: 'FREE', accountStatus: 'active' }],
  ]);
  const mockAuth = (req, res, next) => {
    const token = req.headers.authorization?.slice(7);
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = { id: decoded.id, email: decoded.email, role: 'user' };
    req.dbUser = usersMap.get(decoded.id);
    next();
  };

  const router = createAiRouter({
    authMiddleware: mockAuth,
    users: { findById: async (id) => usersMap.get(id) || null },
    careerProfiles: { findByUser: async () => null },
    userSkillRequirements: { listByUser: async () => [] },
    assessmentResults: { listByUser: async () => [] },
    skillCatalog: { listActive: async () => [] },
    skillCategories: { listAll: async () => [] },
    isAIConfigured: () => true,
    getConfiguredModel: () => 'gpt-4o-mini',
    reserveAiQuotaSlot: async (user) =>
      reserveAiQuotaSlot(user, {
        usageRepo: { countTodayByUser: async () => 0, record: async () => {} },
      }),
    analyzeATS: async () => aiReport,
  });

  const app = express();
  app.use(express.json());
  app.use('/api/ai', router);
  app.use(errorHandler);
  const request = createRequestClient(app);
  const token = jwt.sign({ id: 'u-ats-1', email: 'ats@example.com' }, process.env.JWT_SECRET);

  try {
    const detRes = await request('/api/ai/analyze', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { section: 'ats', data: SAMPLE_RESUME, jobDescription: 'Node.js, Kubernetes' },
    });
    const detJson = await detRes.json();
    assert.equal(detRes.status, 200);
    assert.equal(detJson.report.source, 'deterministic');
    assert.equal(detJson.report.atsScore, detJson.diagnostic.atsScore);
    assert.equal(detJson.report.total, detJson.report.atsScore);
    assert.ok(detJson.report.grade);

    const aiRes = await request('/api/ai/ats', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { resumeData: SAMPLE_RESUME, jobDescription: 'Node.js, Kubernetes' },
    });
    const aiJson = await aiRes.json();
    assert.equal(aiRes.status, 200);
    assert.equal(aiJson.report.source, 'ai');
    assert.equal(aiJson.report.atsScore, aiJson.atsScore);
    assert.equal(aiJson.report.total, aiJson.atsScore);
    assert.equal(aiJson.report.grade, aiJson.grade);
  } finally {
    if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
  }
});

test('Error 2: AI provider disables SDK double-retries, distinguishes quota exhaustion vs rate limits, respects Retry-After, and passes signal cleanly', async () => {
  // 1. OpenAI SDK client disables internal maxRetries so there is no 3x3=9 amplification
  const prevKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-test-1234567890abcdef';
  try {
    const client = getClient();
    assert.equal(client.maxRetries, 0);
  } finally {
    if (prevKey !== undefined) process.env.OPENAI_API_KEY = prevKey;
    else delete process.env.OPENAI_API_KEY;
  }

  // 2. Duration & Retry-After header parsing
  assert.equal(parseDurationHeaderToMs('250ms'), 250);
  assert.equal(parseDurationHeaderToMs('1.5s'), 1500);
  assert.equal(parseDurationHeaderToMs('1m30s'), 90_000);
  assert.equal(parseRetryAfterMs({ headers: new Headers({ 'retry-after-ms': '450' }) }), 450);
  assert.equal(parseRetryAfterMs({ headers: { 'Retry-After': '4' } }), 4000);
  assert.equal(parseRetryAfterMs({ headers: { 'x-ratelimit-reset-requests': '2s' } }), 2000);

  // 3. Quota exhaustion vs transient rate limit classification
  const quotaErr = {
    status: 429,
    code: 'insufficient_quota',
    message: 'You exceeded your current quota, please check your plan and billing details.',
  };
  assert.equal(isProviderQuotaExhaustedError(quotaErr), true);
  assert.equal(isRetryableProviderError(quotaErr), false);
  const mappedQuota = mapProviderError(quotaErr);
  assert.equal(mappedQuota.statusCode, 503);
  assert.equal(mappedQuota.code, 'AI_PROVIDER_QUOTA_EXHAUSTED');
  assert.equal(mappedQuota.details.source, 'ai_provider_quota');

  const rateLimitErr = {
    status: 429,
    code: 'rate_limit_exceeded',
    message: 'Rate limit reached for gpt-4o-mini',
    headers: new Headers({ 'retry-after': '7' }),
  };
  assert.equal(isProviderQuotaExhaustedError(rateLimitErr), false);
  assert.equal(isRetryableProviderError(rateLimitErr), true);
  const mappedRateLimit = mapProviderError(rateLimitErr);
  assert.equal(mappedRateLimit.statusCode, 429);
  assert.equal(mappedRateLimit.code, 'AI_PROVIDER_RATE_LIMITED');
  assert.equal(mappedRateLimit.retryAfterSeconds, 7);
  assert.equal(mappedRateLimit.details.source, 'ai_provider_rate_limit');

  // 4. insufficient_quota must NEVER be retried (exactly 1 attempt)
  let quotaCalls = 0;
  await assert.rejects(
    () =>
      chatWithUsage([{ role: 'user', content: 'Hi' }], {}, {
        clientOverride: {
          chat: {
            completions: {
              create: async () => {
                quotaCalls += 1;
                throw quotaErr;
              },
            },
          },
        },
      }),
    { code: 'AI_PROVIDER_QUOTA_EXHAUSTED', statusCode: 503 }
  );
  assert.equal(quotaCalls, 1);

  // 5. Transient 429 retries up to retry limit, respects Retry-After, and passes signal only in 2nd arg
  const prevRetries = process.env.OPENAI_RATE_LIMIT_RETRIES;
  const prevDelay = process.env.OPENAI_RATE_LIMIT_BASE_DELAY_MS;
  const prevMaxWait = process.env.OPENAI_MAX_RETRY_WAIT_MS;
  process.env.OPENAI_RATE_LIMIT_RETRIES = '2';
  process.env.OPENAI_RATE_LIMIT_BASE_DELAY_MS = '50';
  process.env.OPENAI_MAX_RETRY_WAIT_MS = '1000';

  try {
    let transientCalls = 0;
    let sawSignalInBody = false;
    let sawSignalInOptions = false;
    const okReply = await chatWithUsage([{ role: 'user', content: 'Hello' }], {}, {
      clientOverride: {
        chat: {
          completions: {
            create: async (body, opts) => {
              transientCalls += 1;
              if ('signal' in body) sawSignalInBody = true;
              if (opts?.signal instanceof AbortSignal) sawSignalInOptions = true;
              if (transientCalls < 3) {
                throw {
                  status: 429,
                  message: 'rate_limit exceeded',
                  headers: { 'retry-after-ms': '60' },
                };
              }
              return {
                model: 'gpt-4o-mini',
                choices: [{ message: { content: 'Helpful answer' } }],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              };
            },
          },
        },
      },
    });
    assert.equal(transientCalls, 3);
    assert.equal(okReply.content, 'Helpful answer');
    assert.equal(sawSignalInBody, false);
    assert.equal(sawSignalInOptions, true);

    // 6. Fail-fast when Retry-After exceeds maxRetryWaitMs (does not stall or loop)
    let longWaitCalls = 0;
    await assert.rejects(
      () =>
        chatWithUsage([{ role: 'user', content: 'Hello' }], {}, {
          clientOverride: {
            chat: {
              completions: {
                create: async () => {
                  longWaitCalls += 1;
                  throw {
                    status: 429,
                    message: 'rate_limit exceeded',
                    headers: { 'retry-after': '120' },
                  };
                },
              },
            },
          },
        }),
      (err) => {
        assert.equal(err.code, 'AI_PROVIDER_RATE_LIMITED');
        assert.equal(err.statusCode, 429);
        assert.equal(err.retryAfterSeconds, 120);
        return true;
      }
    );
    assert.equal(longWaitCalls, 1);
  } finally {
    if (prevRetries !== undefined) process.env.OPENAI_RATE_LIMIT_RETRIES = prevRetries;
    else delete process.env.OPENAI_RATE_LIMIT_RETRIES;
    if (prevDelay !== undefined) process.env.OPENAI_RATE_LIMIT_BASE_DELAY_MS = prevDelay;
    else delete process.env.OPENAI_RATE_LIMIT_BASE_DELAY_MS;
    if (prevMaxWait !== undefined) process.env.OPENAI_MAX_RETRY_WAIT_MS = prevMaxWait;
    else delete process.env.OPENAI_MAX_RETRY_WAIT_MS;
  }
});

test('Error 2: /api/ai/chat isolates per-user rate limiters, enforces single active chat concurrency, propagates Retry-After, and preserves quota on failure', async () => {
  clearMemoryQuotaState();
  const prevJwt = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-secret-chat-429-hardening-32ch';

  const usersMap = new Map([
    ['u-chat-1', { id: 'u-chat-1', email: 'c1@example.com', role: 'user', plan: 'FREE', accountStatus: 'active' }],
    ['u-chat-2', { id: 'u-chat-2', email: 'c2@example.com', role: 'user', plan: 'FREE', accountStatus: 'active' }],
  ]);

  let usedCount = 0;
  const mockUsageRepo = {
    async countTodayByUser() {
      return usedCount;
    },
    async record() {
      usedCount += 1;
    },
  };

  let chatBehavior = 'ok';
  let releasePendingChat;

  const router = createAiRouter({
    authMiddleware: (req, res, next) => {
      const token = req.headers.authorization?.slice(7);
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      req.user = { id: decoded.id, email: decoded.email, role: 'user' };
      req.dbUser = usersMap.get(decoded.id);
      next();
    },
    aiLimiter: createAiLimiter({ limit: 4, windowMs: 60_000 }),
    users: { findById: async (id) => usersMap.get(id) || null },
    careerProfiles: { findByUser: async () => null },
    userSkillRequirements: { listByUser: async () => [] },
    assessmentResults: { listByUser: async () => [] },
    skillCatalog: { listActive: async () => [] },
    skillCategories: { listAll: async () => [] },
    isAIConfigured: () => true,
    getConfiguredModel: () => 'gpt-4o-mini',
    getUserAiUsage: (user) => getUserAiUsage(user, { usageRepo: mockUsageRepo }),
    reserveAiQuotaSlot: (user, opts) => reserveAiQuotaSlot(user, { ...opts, usageRepo: mockUsageRepo }),
    chatWithUsage: async () => {
      if (chatBehavior === 'slow') {
        await new Promise((resolve) => {
          releasePendingChat = resolve;
        });
        return { content: 'Slow reply', model: 'gpt-4o-mini', usage: { promptTokens: 5, completionTokens: 5 } };
      }
      if (chatBehavior === 'provider_429') {
        throw mapProviderError({
          status: 429,
          message: 'Rate limit exceeded',
          headers: { 'retry-after': '9' },
        });
      }
      if (chatBehavior === 'provider_quota') {
        throw mapProviderError({
          status: 429,
          code: 'insufficient_quota',
          message: 'You exceeded your current quota',
        });
      }
      return { content: 'OK reply', model: 'gpt-4o-mini', usage: { promptTokens: 5, completionTokens: 5 } };
    },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/ai', router);
  app.use(errorHandler);
  const request = createRequestClient(app);

  const token1 = jwt.sign({ id: 'u-chat-1', email: 'c1@example.com' }, process.env.JWT_SECRET);
  const token2 = jwt.sign({ id: 'u-chat-2', email: 'c2@example.com' }, process.env.JWT_SECRET);

  try {
    // 1. Concurrent duplicate chat by same user rejected with 429 AI_CONCURRENCY_LIMITED + Retry-After
    chatBehavior = 'slow';
    const firstPromise = request('/api/ai/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token1}` },
      body: { messages: [{ role: 'user', content: 'First message' }] },
    });
    await new Promise((r) => setTimeout(r, 20));
    const dupRes = await request('/api/ai/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token1}` },
      body: { messages: [{ role: 'user', content: 'Duplicate message' }] },
    });
    const dupJson = await dupRes.json();
    assert.equal(dupRes.status, 429);
    assert.equal(dupJson.error.code, 'AI_CONCURRENCY_LIMITED');
    assert.equal(dupJson.error.details.source, 'application_concurrency_limit');
    assert.equal(dupRes.headers['retry-after'], '2');

    releasePendingChat?.();
    const firstRes = await firstPromise;
    assert.equal(firstRes.status, 200);
    assert.equal(usedCount, 1);

    // 2. Provider transient 429 propagates Retry-After and does not deduct quota
    chatBehavior = 'provider_429';
    const prov429Res = await request('/api/ai/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token1}` },
      body: { messages: [{ role: 'user', content: 'Second message' }] },
    });
    const prov429Json = await prov429Res.json();
    assert.equal(prov429Res.status, 429);
    assert.equal(prov429Json.error.code, 'AI_PROVIDER_RATE_LIMITED');
    assert.equal(prov429Json.error.details.source, 'ai_provider_rate_limit');
    assert.equal(prov429Res.headers['retry-after'], '9');
    assert.equal(usedCount, 1);

    // 3. Provider quota exhaustion returns 503 AI_PROVIDER_QUOTA_EXHAUSTED (distinct from 429 rate limit)
    chatBehavior = 'provider_quota';
    const provQuotaRes = await request('/api/ai/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token1}` },
      body: { messages: [{ role: 'user', content: 'Third message' }] },
    });
    const provQuotaJson = await provQuotaRes.json();
    assert.equal(provQuotaRes.status, 503);
    assert.equal(provQuotaJson.error.code, 'AI_PROVIDER_QUOTA_EXHAUSTED');
    assert.equal(provQuotaJson.error.details.source, 'ai_provider_quota');
    assert.equal(provQuotaJson.error.details.retryable, false);
    assert.equal(usedCount, 1);

    // 4. Fifth request from User 1 hits app aiLimiter (limit=4), while User 2 on same IP succeeds!
    chatBehavior = 'ok';
    const appLimitRes = await request('/api/ai/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token1}` },
      body: { messages: [{ role: 'user', content: 'Fifth message' }] },
    });
    const appLimitJson = await appLimitRes.json();
    assert.equal(appLimitRes.status, 429);
    assert.equal(appLimitJson.error.code, 'RATE_LIMITED');
    assert.equal(appLimitJson.error.details.source, 'application_rate_limit');
    assert.ok(Number(appLimitRes.headers['retry-after']) >= 1);

    const user2Res = await request('/api/ai/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token2}` },
      body: { messages: [{ role: 'user', content: 'User 2 message' }] },
    });
    assert.equal(user2Res.status, 200);
  } finally {
    if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
  }
});

test('loadUserAssessmentSnapshot & GET /api/assessments/gate handle ASSESSMENT_MIGRATION_REQUIRED without 503 crashes', async () => {
  const migrationErr = new AppError({
    statusCode: 503,
    code: 'ASSESSMENT_MIGRATION_REQUIRED',
    message: 'Skill Assessment Engine database tables are not migrated yet.',
    expose: true,
  });

  assert.equal(isMissingAssessmentSchemaError(migrationErr), true);

  const snapshot = await loadUserAssessmentSnapshot('user-1', {
    userSkillRequirements: {
      listByUser: async () => {
        throw migrationErr;
      },
    },
    assessmentResults: { listByUser: async () => [] },
    skillCatalog: { listActive: async () => [] },
    skillCategories: { listActive: async () => [] },
  });
  assert.equal(snapshot.migration010Required, true);
  assert.deepEqual(snapshot.requirements, []);

  const app = express();
  app.use(express.json());
  app.use(
    '/api/assessments',
    createAssessmentsRouter({
      authMiddleware: (req, _res, next) => {
        req.user = { id: 'user-1', role: 'user' };
        next();
      },
      assessmentReadLimiter: (_req, _res, next) => next(),
      resumes: { countTotalHistoryByUserId: async () => 1, countByUserId: async () => 1 },
      careerProfiles: { findByUser: async () => null },
      userSkillRequirements: {
        listByUser: async () => {
          throw migrationErr;
        },
      },
      skillCategories: { listActive: async () => { throw migrationErr; } },
      skillCatalog: { listActive: async () => { throw migrationErr; } },
      assessmentResults: { listByUser: async () => [] },
      assessmentAttempts: { listByUser: async () => [] },
    })
  );
  app.use(errorHandler);

  const request = createRequestClient(app);
  for (const ep of ['/api/assessments/gate', '/api/assessments/catalog', '/api/assessments/dashboard', '/api/assessments/history']) {
    const res = await request(ep);
    const json = await res.json();
    assert.equal(res.status, 200, `${ep} should not return 503`);
    assert.equal(json.ok, true);
    assert.equal(json.migrationRequired, true);
    if (ep.endsWith('/gate')) assert.equal(json.gate.unlocked, true);
    if (ep.endsWith('/catalog')) assert.ok(Array.isArray(json.skills) && json.skills.length > 0);
  }
});
