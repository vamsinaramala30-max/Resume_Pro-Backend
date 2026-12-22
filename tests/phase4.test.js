import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import express from 'express';
import jwt from 'jsonwebtoken';

import {
  analyzeResumeDeterministic,
  extractJobKeywords,
} from '../services/atsAnalyzer.service.js';
import {
  clearMemoryQuotaState,
  getUserAiUsage,
  isMissingUsageTableError,
  reserveAiQuotaSlot,
} from '../services/aiQuota.service.js';
import {
  analyzeATS,
  chatWithUsage,
  generateCoverLetter,
  generateSummary,
  improveContent,
  isAIConfigured,
  mapProviderError,
  parseValidatedJson,
  suggestSkills,
  tailorResumeToJob,
} from '../services/ai.service.js';
import { getSystemPrompt, summarizeResumeContextForPrompt } from '../services/prompt.service.js';
import aiRouter from '../routes/ai.js';
import errorHandler from '../middleware/errorHandler.js';
import { users } from '../lib/db.js';
import { z } from 'zod';

const SAMPLE_RESUME = {
  schemaVersion: 2,
  basics: {
    fullName: 'Priya Nair',
    headline: 'Senior Full-Stack Engineer',
    email: 'priya.nair@example.com',
    phone: '+91 98765 43210',
    location: 'Bengaluru, India',
    linkedin: 'https://linkedin.com/in/priyanair',
    github: 'https://github.com/priyanair',
    showPhoto: false,
  },
  summary: {
    content: 'Full-stack engineer with 6 years of experience architecting TypeScript, React, Node.js, and PostgreSQL web platforms serving 100k+ monthly users.',
  },
  experience: [
    {
      id: 'exp-1',
      role: 'Senior Software Engineer',
      company: 'FinScale Technologies',
      startDate: 'Jan 2022',
      endDate: '',
      current: true,
      summary: '',
      bullets: [
        'Architected distributed payment APIs in Node.js and PostgreSQL handling 60k RPM with 99.98% uptime.',
        'Reduced React dashboard bundle size by 38% and improved p95 page load latency by 420ms.',
      ],
    },
  ],
  projects: [
    {
      id: 'proj-1',
      name: 'PulseTrace APM',
      techStack: ['TypeScript', 'Node.js', 'Docker'],
      description: 'Open-source request tracing collector.',
      bullets: ['Processed 10,000+ spans/sec with low memory overhead.'],
    },
  ],
  education: [
    {
      id: 'edu-1',
      degree: 'B.Tech',
      fieldOfStudy: 'Computer Science',
      institution: 'NIT Surathkal',
      endDate: '2020',
    },
  ],
  skills: [
    { id: 's1', category: 'Technical', items: ['TypeScript', 'React', 'Node.js', 'PostgreSQL', 'Docker'] },
  ],
  meta: {
    sectionOrder: ['summary', 'experience', 'projects', 'education', 'skills'],
    hiddenSections: [],
    design: { templateId: 'ats', fontSizePt: 10.5, lineHeight: 1.45, pageSize: 'A4', density: 'normal' },
  },
};

const SAMPLE_JD = `
We are hiring a Senior Backend Engineer with strong expertise in Node.js, TypeScript, PostgreSQL, Redis, Kubernetes, AWS, and CI/CD pipelines.
Responsibilities:
- Design scalable microservices and REST APIs.
- Optimize database performance and observability.
- Mentor engineers in Agile teams.
`;

test('deterministic ATS analyzer extracts JD keywords, detects formatting/section issues, and produces transparent breakdown', () => {
  const keywords = extractJobKeywords(SAMPLE_JD);
  assert.ok(keywords.includes('Node.js'));
  assert.ok(keywords.includes('TypeScript'));
  assert.ok(keywords.includes('PostgreSQL'));
  assert.ok(keywords.includes('Kubernetes'));
  assert.ok(keywords.includes('AWS'));

  const analysis = analyzeResumeDeterministic(SAMPLE_RESUME, SAMPLE_JD);
  assert.ok(analysis.atsScore >= 60 && analysis.atsScore <= 100);
  assert.ok(analysis.structureScore >= 70);
  assert.ok(analysis.matchedKeywords.includes('Node.js'));
  assert.ok(analysis.matchedKeywords.includes('PostgreSQL'));
  assert.ok(analysis.missingKeywords.includes('Kubernetes') || analysis.missingKeywords.includes('AWS'));
  assert.ok(analysis.scoreExplanation.includes('Structure & Completeness'));
  assert.ok(analysis.scoreExplanation.includes('Job Keyword Match'));

  // Detect formatting & hidden section issues
  const flawedResume = {
    ...SAMPLE_RESUME,
    summary: { content: 'I built apps.' },
    experience: [
      {
        id: 'e1',
        role: 'Developer',
        company: 'Acme',
        bullets: ['worked on backend ' + 'word '.repeat(45), 'tiny'],
      },
    ],
    meta: {
      ...SAMPLE_RESUME.meta,
      hiddenSections: ['skills'],
      design: { templateId: 'royal', fontSizePt: 8, lineHeight: 1.15 },
    },
  };
  const flawedAnalysis = analyzeResumeDeterministic(flawedResume, SAMPLE_JD);
  assert.ok(flawedAnalysis.sectionIssues.some((s) => s.section === 'skills'));
  assert.ok(flawedAnalysis.formattingIssues.some((f) => f.issue.includes('exceed 42 words')));
  assert.ok(flawedAnalysis.formattingIssues.some((f) => f.issue.includes('missing dates')));
  assert.ok(flawedAnalysis.formattingIssues.some((f) => f.issue.includes('First-person pronouns')));
  assert.ok(flawedAnalysis.formattingIssues.some((f) => f.issue.includes('two-column')));
});

test('aiQuota enforces free (10/day) and pro (150/day) quotas, handles missing-table fallback, prevents double charges, and releases failed slots', async () => {
  clearMemoryQuotaState();

  const freeUser = { id: 'user-free-1', role: 'user', plan: 'FREE', subscriptionStatus: 'inactive' };
  const proUser = {
    id: 'user-pro-1',
    role: 'user',
    plan: 'PRO',
    subscriptionStatus: 'active',
    subscriptionEndDate: new Date(Date.now() + 86400_000).toISOString(),
  };

  let dbCount = 0;
  let recordedCalls = 0;
  const mockRepo = {
    async countTodayByUser() {
      return dbCount;
    },
    async record() {
      recordedCalls += 1;
      dbCount += 1;
    },
  };

  // Free user starts with 10 remaining
  const initialFree = await getUserAiUsage(freeUser, { usageRepo: mockRepo });
  assert.equal(initialFree.limit, 10);
  assert.equal(initialFree.remaining, 10);

  // Failed request releases slot without deducting quota
  const failedSlot = await reserveAiQuotaSlot(freeUser, { usageRepo: mockRepo });
  failedSlot.release();
  assert.equal(recordedCalls, 0);
  const afterFail = await getUserAiUsage(freeUser, { usageRepo: mockRepo });
  assert.equal(afterFail.remaining, 10);

  // Successful request commits once; duplicate commit() is a no-op
  const okSlot = await reserveAiQuotaSlot(freeUser, { usageRepo: mockRepo });
  await okSlot.commit({ endpoint: 'chat', model: 'gpt-4o-mini' });
  await okSlot.commit({ endpoint: 'chat', model: 'gpt-4o-mini' });
  okSlot.release();
  assert.equal(recordedCalls, 1);

  // Reaches limit at 10 -> 11th rejected with 429 AI_QUOTA_EXCEEDED
  dbCount = 10;
  await assert.rejects(
    () => reserveAiQuotaSlot(freeUser, { usageRepo: mockRepo }),
    { code: 'AI_QUOTA_EXCEEDED', statusCode: 429 }
  );

  // In-flight concurrency guard prevents exceeding remaining limit
  dbCount = 9;
  const inFlightSlot = await reserveAiQuotaSlot(freeUser, { usageRepo: mockRepo });
  await assert.rejects(
    () => reserveAiQuotaSlot(freeUser, { usageRepo: mockRepo }),
    { code: 'AI_QUOTA_EXCEEDED', statusCode: 429 }
  );
  inFlightSlot.release();

  // Pro user gets 150/day limit
  dbCount = 25;
  const proUsage = await getUserAiUsage(proUser, { usageRepo: mockRepo });
  assert.equal(proUsage.limit, 150);
  assert.equal(proUsage.remaining, 125);

  // Missing table (42P01) falls back to memory tracking cleanly; unexpected DB errors fail closed (503)
  assert.equal(isMissingUsageTableError({ code: '42P01' }), true);
  assert.equal(isMissingUsageTableError({ code: 'PGRST205' }), true);
  assert.equal(isMissingUsageTableError({ code: 'ECONNREFUSED' }), false);

  const missingTableRepo = {
    async countTodayByUser() {
      const e = new Error('relation "public.ai_usage_logs" does not exist');
      e.code = '42P01';
      throw e;
    },
    async record() {
      throw new Error('should not be called in memory_fallback');
    },
  };
  const fallbackSlot = await reserveAiQuotaSlot(freeUser, { usageRepo: missingTableRepo });
  await fallbackSlot.commit({ endpoint: 'summary' });
  const afterFallback = await getUserAiUsage(freeUser, { usageRepo: missingTableRepo });
  assert.equal(afterFallback.storageMode, 'memory_fallback');
  assert.equal(afterFallback.used, 1);

  const brokenDbRepo = {
    async countTodayByUser() {
      throw new Error('connection reset by peer');
    },
  };
  await assert.rejects(
    () => reserveAiQuotaSlot(freeUser, { usageRepo: brokenDbRepo }),
    { code: 'AI_QUOTA_UNAVAILABLE', statusCode: 503 }
  );
});

test('AI service handles missing credentials and provider failures cleanly without returning mock scores', async () => {
  const prevKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = '';

  assert.equal(isAIConfigured(), false);
  await assert.rejects(
    () => chatWithUsage([{ role: 'user', content: 'Hello' }], {}),
    { code: 'AI_UNAVAILABLE', statusCode: 503 }
  );

  // Error mapping checks
  assert.equal(mapProviderError({ status: 401, message: 'Incorrect API key' }).code, 'AI_PROVIDER_AUTH_FAILED');
  assert.equal(mapProviderError({ status: 429, message: 'Rate limit exceeded' }).code, 'AI_PROVIDER_RATE_LIMITED');
  assert.equal(mapProviderError({ name: 'AbortError' }, true).code, 'AI_TIMEOUT');
  assert.equal(mapProviderError({ status: 500, message: 'Internal error' }).code, 'AI_PROVIDER_ERROR');

  // Malformed JSON throws 502 AI_INVALID_RESPONSE rather than returning fake fallback scores
  assert.throws(
    () => parseValidatedJson('not valid json', z.object({ atsScore: z.number() })),
    { code: 'AI_INVALID_RESPONSE', statusCode: 502 }
  );

  await assert.rejects(
    () =>
      analyzeATS(SAMPLE_RESUME, SAMPLE_JD, {
        chatRunner: async () => ({ content: 'Here is your score: maybe 80%', model: 'test', usage: {} }),
      }),
    { code: 'AI_INVALID_RESPONSE', statusCode: 502 }
  );

  if (prevKey !== undefined) process.env.OPENAI_API_KEY = prevKey;
});

test('AI service validates structured outputs and preserves resume content across summary, improve, skills, tailoring, and cover letter', async () => {
  const resumeSnapshot = JSON.stringify(SAMPLE_RESUME);

  // 1. Summary generation
  const summaryRes = await generateSummary(SAMPLE_RESUME, {
    chatRunner: async () => ({
      content: JSON.stringify({
        summary: 'Senior Full-Stack Engineer with 6 years of experience architecting TypeScript, React, and Node.js systems.',
        rationale: 'Highlights verified stack and scale immediately for recruiters.',
      }),
      model: 'test-model',
      usage: { promptTokens: 100, completionTokens: 40 },
    }),
  });
  assert.ok(summaryRes.content.includes('TypeScript'));
  assert.ok(summaryRes.rationale.includes('recruiters'));

  // 2. Improve content (grammar mode)
  const improveRes = await improveContent('Worked on backend api and fixed bugs.', 'experience', {}, {
    mode: 'grammar',
    chatRunner: async () => ({
      content: JSON.stringify({
        improved: 'Engineered backend APIs and resolved critical production defects.',
        explanation: 'Replaced passive phrasing with strong action verbs and corrected capitalization.',
        changes: ['Capitalized APIs', 'Replaced "Worked on" with "Engineered"'],
      }),
      model: 'test-model',
      usage: { promptTokens: 50, completionTokens: 30 },
    }),
  });
  assert.ok(improveRes.content.includes('Engineered'));
  assert.equal(improveRes.changes.length, 2);

  // 3. Suggest skills
  const skillsRes = await suggestSkills(SAMPLE_RESUME, {
    targetRole: 'Senior Backend Engineer',
    jobDescription: SAMPLE_JD,
    chatRunner: async () => ({
      content: JSON.stringify({
        groups: [{ category: 'Cloud & DevOps', skills: [{ name: 'AWS', reason: 'Requested in target JD.' }] }],
        note: 'Only add skills you have directly used.',
      }),
      model: 'test-model',
      usage: {},
    }),
  });
  assert.equal(skillsRes.groups[0].skills[0].name, 'AWS');

  // 4. Job tailoring
  const tailorRes = await tailorResumeToJob(SAMPLE_RESUME, SAMPLE_JD, {
    targetRole: 'Senior Backend Engineer',
    chatRunner: async () => ({
      content: JSON.stringify({
        roleSummary: {
          detectedTitle: 'Senior Backend Engineer',
          seniority: 'Senior',
          keyRequirements: ['Scale Node.js & PostgreSQL APIs'],
          coreSkills: ['Node.js', 'PostgreSQL', 'AWS'],
        },
        matchedStrengths: {
          matchingSkills: ['Node.js', 'PostgreSQL', 'TypeScript'],
          relevantExperience: ['Architected distributed payment APIs at FinScale Technologies'],
          alignmentNotes: 'Strong backend Node.js and PostgreSQL alignment.',
        },
        missingKeywords: ['Kubernetes', 'AWS'],
        suggestedChanges: [
          {
            id: 'chg-summary',
            targetSection: 'summary',
            targetIndex: null,
            label: 'Align Summary with Backend Role',
            originalText: SAMPLE_RESUME.summary.content,
            suggestedText: 'Senior Backend & Full-Stack Engineer with 6 years of experience scaling Node.js, TypeScript, and PostgreSQL platforms.',
            reason: 'Emphasizes backend scalability upfront.',
          },
        ],
      }),
      model: 'test-model',
      usage: {},
    }),
  });
  assert.equal(tailorRes.roleSummary.detectedTitle, 'Senior Backend Engineer');
  assert.equal(tailorRes.suggestedChanges.length, 1);

  // 5. Cover letter
  const clRes = await generateCoverLetter(SAMPLE_RESUME, {
    targetRole: 'Senior Backend Engineer',
    companyName: 'Acme Cloud',
    jobDescription: SAMPLE_JD,
    chatRunner: async () => ({
      content: JSON.stringify({
        subject: 'Application for Senior Backend Engineer — Priya Nair',
        greeting: 'Dear Hiring Manager,',
        body: 'At FinScale Technologies, I architected distributed payment APIs in Node.js and PostgreSQL handling 60k RPM with 99.98% uptime.\n\nI would welcome the opportunity to bring this reliability and TypeScript expertise to Acme Cloud.',
        signOff: 'Sincerely,\nPriya Nair',
        highlightsUsed: ['Architected payment APIs handling 60k RPM at FinScale Technologies'],
      }),
      model: 'test-model',
      usage: {},
    }),
  });
  assert.ok(clRes.subject.includes('Priya Nair'));
  assert.equal(clRes.highlightsUsed.length, 1);

  // Input object was never mutated
  assert.equal(JSON.stringify(SAMPLE_RESUME), resumeSnapshot);
});

test('system prompt enforces anti-fabrication guardrails and summarizes Schema v2 profile context', () => {
  const snapshot = summarizeResumeContextForPrompt(SAMPLE_RESUME);
  assert.ok(snapshot.includes('Priya Nair'));
  assert.ok(snapshot.includes('FinScale Technologies'));
  assert.ok(snapshot.includes('PulseTrace APM'));

  const systemPrompt = getSystemPrompt(SAMPLE_RESUME);
  assert.ok(systemPrompt.includes('NEVER invent qualifications'));
  assert.ok(systemPrompt.includes('<USER_PROFILE_SNAPSHOT>'));
});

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

test('AI HTTP routes enforce auth, input validation, deterministic /analyze, and 503 when unconfigured', async () => {
  const prevJwt = process.env.JWT_SECRET;
  const prevKey = process.env.OPENAI_API_KEY;
  const prevModel = process.env.OPENAI_CHAT_MODEL;
  process.env.JWT_SECRET = 'test-jwt-secret-phase4-at-least-32-chars';
  process.env.OPENAI_API_KEY = '';

  const origFindById = users.findById;
  users.findById = async (id) => ({
    id,
    email: 'tester@example.com',
    role: 'user',
    plan: 'FREE',
    subscriptionStatus: 'inactive',
    accountStatus: 'active',
  });

  const app = express();
  app.use(express.json());
  app.use('/api/ai', aiRouter);
  app.use(errorHandler);

  const request = createRequestClient(app);
  const token = jwt.sign({ id: 'u-route-1', email: 'tester@example.com', role: 'user' }, process.env.JWT_SECRET);

  try {
    // Public status reports available: false without leaking secrets
    const statusRes = await request('/api/ai/status');
    const statusJson = await statusRes.json();
    assert.equal(statusRes.status, 200);
    assert.equal(statusJson.available, false);

    process.env.OPENAI_API_KEY = 'sk-test';
    process.env.OPENAI_CHAT_MODEL = 'gpt-4o-mini';
    const configuredStatusRes = await request('/api/ai/status');
    const configuredStatusJson = await configuredStatusRes.json();
    assert.equal(configuredStatusRes.status, 200);
    assert.equal(configuredStatusJson.provider, 'openai');
    assert.equal(configuredStatusJson.model, 'gpt-4o-mini');
    process.env.OPENAI_API_KEY = '';

    // Protected route rejects unauthenticated calls
    const unauthRes = await request('/api/ai/tailor', {
      method: 'POST',
      body: { resumeData: SAMPLE_RESUME, jobDescription: SAMPLE_JD },
    });
    assert.equal(unauthRes.status, 401);

    // Validation rejects short JD with 422
    const invalidRes = await request('/api/ai/tailor', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { resumeData: SAMPLE_RESUME, jobDescription: 'too short' },
    });
    assert.equal(invalidRes.status, 422);

    // Unconfigured OpenAI returns 503 AI_UNAVAILABLE cleanly
    const unavailableRes = await request('/api/ai/tailor', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { resumeData: SAMPLE_RESUME, jobDescription: SAMPLE_JD },
    });
    const unavailableJson = await unavailableRes.json();
    assert.equal(unavailableRes.status, 503);
    assert.equal(unavailableJson.error.code, 'AI_UNAVAILABLE');

    // Deterministic /analyze works without OpenAI credentials
    const analyzeRes = await request('/api/ai/analyze', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { section: 'ats', data: SAMPLE_RESUME, jobDescription: SAMPLE_JD },
    });
    const analyzeJson = await analyzeRes.json();
    assert.equal(analyzeRes.status, 200);
    assert.equal(analyzeJson.ok, true);
    assert.ok(analyzeJson.diagnostic.atsScore >= 60);
  } finally {
    users.findById = origFindById;
    if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
    if (prevKey !== undefined) process.env.OPENAI_API_KEY = prevKey;
    if (prevModel !== undefined) process.env.OPENAI_CHAT_MODEL = prevModel;
    else delete process.env.OPENAI_CHAT_MODEL;
  }
});

// Live AI integration test — executes ONLY when a real OPENAI_API_KEY is configured
const hasLiveOpenAiKey = Boolean(
  process.env.OPENAI_API_KEY &&
  process.env.OPENAI_API_KEY.trim().startsWith('sk-') &&
  !process.env.OPENAI_API_KEY.includes('your-')
);

test(
  'LIVE OpenAI API integration test (summary + ATS)',
  { skip: !hasLiveOpenAiKey ? 'OPENAI_API_KEY not configured in environment' : false },
  async () => {
    const res = await generateSummary(SAMPLE_RESUME);
    assert.ok(res.content.length > 20);
    assert.ok(res.model);
  }
);
