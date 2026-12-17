import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import express from 'express';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { Document, Packer, Paragraph, TextRun } from 'docx';

import errorHandler from '../middleware/errorHandler.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { createResumeRouter } from '../routes/resume.js';
import { createAiRouter } from '../routes/ai.js';
import { createCareerRouter } from '../routes/career.js';
import {
  computeResumeAtsHeuristic,
  normalizeResumePayload,
  validateResumeWriteInput,
} from '../schemas/resume.schema.js';
import {
  analyzeResumeDeterministic,
  extractJobKeywords,
  flattenResumeText,
} from '../services/atsAnalyzer.service.js';
import { isAIConfigured } from '../services/ai.service.js';
import { importResumeFromBuffer } from '../services/resumeParser.service.js';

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
      payloadStr = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
      headers['content-length'] = String(Buffer.byteLength(payloadStr));
      if (!headers['content-type']) headers['content-type'] = 'application/json';
    }
    req.headers = headers;

    const res = new http.ServerResponse(req);
    const chunks = [];
    const outSocket = new PassThrough();
    outSocket.writable = true;
    outSocket.write = (chunk, encoding, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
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
        resolve({ status: res.statusCode, body: json });
      });
      res.on('error', reject);
    });

    app(req, res);
    if (payloadStr !== null) req.push(payloadStr);
    req.push(null);
    return responsePromise;
  };
}

const VALID_RESUME = {
  schemaVersion: 2,
  basics: {
    fullName: 'Ananya Rao',
    headline: 'Backend Software Engineer',
    email: 'ananya.rao@example.com',
    phone: '+91 98765 00011',
    location: 'Bengaluru, India',
    linkedin: 'https://linkedin.com/in/ananyarao',
  },
  summary: {
    content:
      'Backend engineer with 4 years of experience designing resilient Node.js APIs, PostgreSQL data models, and containerized cloud services for high-throughput SaaS systems.',
  },
  experience: [
    {
      id: 'exp-1',
      role: 'Software Engineer',
      company: 'ScaleGrid',
      startDate: 'Jan 2022',
      current: true,
      bullets: [
        'Engineered distributed billing APIs serving 45k RPM with 99.95% uptime.',
        'Reduced PostgreSQL p95 query latency by 38% via partial indexing and pooling.',
        'Automated CI/CD smoke verification pipelines cutting deployment rollbacks by 50%.',
        'Mentored 3 junior engineers on TypeScript testing and incident diagnostics.',
      ],
      achievements: ['Awarded Q4 Reliability Champion'],
    },
  ],
  projects: [
    {
      id: 'proj-1',
      name: 'QueueWatch',
      techStack: ['Node.js', 'Redis', 'Docker'],
      description: 'Worker queue inspector with dead-letter replay.',
      bullets: ['Processed 12,000 events/min with sub-50ms dashboard updates.'],
    },
    {
      id: 'proj-2',
      name: 'SchemaDiff',
      techStack: ['TypeScript', 'PostgreSQL'],
      description: 'Zero-downtime Postgres migration validator.',
      bullets: ['Prevented 100% of locking DDL regressions across 40+ PRs.'],
    },
  ],
  education: [
    {
      id: 'edu-1',
      degree: 'B.Tech in Computer Science',
      institution: 'IIIT Hyderabad',
      startDate: '2017',
      endDate: '2021',
      gradeType: 'CGPA',
      gradeValue: '8.7/10',
    },
  ],
  skills: [
    {
      id: 'core',
      category: 'Core',
      items: ['Node.js', 'TypeScript', 'PostgreSQL', 'Redis', 'Docker', 'REST API', 'CI/CD', 'Git', 'Linux', 'SQL'],
    },
  ],
  certifications: [{ id: 'c1', name: 'AWS Certified Developer', issuer: 'Amazon' }],
  meta: {
    sectionOrder: ['summary', 'experience', 'projects', 'education', 'skills', 'certifications'],
    hiddenSections: [],
    design: { templateId: 'ats', pageSize: 'A4', density: 'normal' },
  },
};

test('Phase 3 Stage 1: Resume engine validates malformed payloads, enforces version/ownership isolation, and preserves user records', async () => {
  const prevJwt = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'phase3-test-jwt-secret-at-least-32-chars!!';

  const usersMap = new Map([
    [
      'user-a',
      {
        id: 'user-a',
        email: 'a@example.com',
        role: 'user',
        plan: 'PRO',
        subscriptionStatus: 'active',
        subscriptionEndDate: new Date(Date.now() + 86400_000).toISOString(),
        accountStatus: 'active',
        emailVerified: true,
        tokenVersion: 0,
      },
    ],
    [
      'user-b',
      {
        id: 'user-b',
        email: 'b@example.com',
        role: 'user',
        plan: 'FREE',
        subscriptionStatus: 'inactive',
        accountStatus: 'active',
        emailVerified: true,
        tokenVersion: 0,
      },
    ],
  ]);

  const resumesMap = new Map();
  const versionsList = [];

  const usersRepo = {
    findById: async (id) => usersMap.get(id) || null,
  };
  const resumesRepo = {
    async create(data) {
      const id = uuidv4();
      const row = { id, ...data, deletedAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      resumesMap.set(id, row);
      return { ...row };
    },
    async find(query = {}) {
      return Array.from(resumesMap.values()).filter((r) => !r.deletedAt && (!query.userId || r.userId === query.userId));
    },
    async findOne(query = {}) {
      return (
        Array.from(resumesMap.values()).find(
          (r) => !r.deletedAt && (!query.id || r.id === query.id) && (!query.userId || r.userId === query.userId)
        ) || null
      );
    },
    async update(id, userId, patch) {
      const cur = resumesMap.get(id);
      if (!cur || cur.userId !== userId || cur.deletedAt) return null;
      const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
      resumesMap.set(id, next);
      return { ...next };
    },
    async softDelete(id, userId) {
      const cur = resumesMap.get(id);
      if (!cur || cur.userId !== userId || cur.deletedAt) return null;
      cur.deletedAt = new Date().toISOString();
      return { ...cur };
    },
    async countByUserId(userId) {
      return Array.from(resumesMap.values()).filter((r) => !r.deletedAt && r.userId === userId).length;
    },
    async countTotalHistoryByUserId(userId) {
      return Array.from(resumesMap.values()).filter((r) => r.userId === userId).length;
    },
  };
  const versionsRepo = {
    async create(data) {
      const v = {
        id: uuidv4(),
        versionNumber: versionsList.filter((x) => x.resumeId === data.resumeId).length + 1,
        ...data,
        createdAt: new Date().toISOString(),
      };
      versionsList.push(v);
      return v;
    },
    async listByResume(resumeId, userId) {
      return versionsList.filter((v) => v.resumeId === resumeId && v.userId === userId).reverse();
    },
    async findById(versionId, resumeId, userId) {
      return versionsList.find((v) => v.id === versionId && v.resumeId === resumeId && v.userId === userId) || null;
    },
  };

  const authMw = createAuthMiddleware({ findUserById: usersRepo.findById });
  const router = createResumeRouter({
    authMiddleware: authMw,
    users: usersRepo,
    resumes: resumesRepo,
    resumeVersions: versionsRepo,
    checkResumeCreationGate: async () => ({ unlocked: true }),
  });

  const app = express();
  app.use(express.json());
  app.use('/api/resume', router);
  app.use(errorHandler);
  const request = createRequestClient(app);

  const tokenA = jwt.sign({ id: 'user-a', email: 'a@example.com', tv: 0 }, process.env.JWT_SECRET);
  const tokenB = jwt.sign({ id: 'user-b', email: 'b@example.com', tv: 0 }, process.env.JWT_SECRET);

  try {
    // 1. Rejects malformed section payload (422) rather than wiping to empty resume
    assert.throws(() => validateResumeWriteInput({ experience: 'not-an-array' }), {
      statusCode: 422,
      code: 'INVALID_RESUME_PAYLOAD',
    });

    const badCreate = await request('/api/resume', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { title: 'Broken', payload: { experience: 'bad', basics: {} } },
    });
    assert.equal(badCreate.status, 422);
    assert.equal(badCreate.body.error.code, 'INVALID_RESUME_PAYLOAD');

    // 2. Creates valid resume & initial version
    const createRes = await request('/api/resume', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { title: 'Ananya Backend', templateId: 'luxury', payload: VALID_RESUME },
    });
    assert.equal(createRes.status, 201);
    const resumeIdA = createRes.body.resume.id;
    assert.equal(createRes.body.resume.atsScore, computeResumeAtsHeuristic(VALID_RESUME));

    // 3. Autosave update with createVersion creates v2, and restore brings back v1 cleanly
    const updatedPayload = { ...VALID_RESUME, summary: { content: 'Updated concise backend engineering summary with strong delivery metrics across systems.' } };
    const updateRes = await request(`/api/resume/${resumeIdA}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { payload: updatedPayload, createVersion: true, versionLabel: 'v2 edit' },
    });
    assert.equal(updateRes.status, 200);
    assert.equal(updateRes.body.resume.payload.summary.content, updatedPayload.summary.content);

    const listVersions = await request(`/api/resume/${resumeIdA}/versions`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(listVersions.status, 200);
    assert.equal(listVersions.body.versions.length, 2);
    const initialVer = listVersions.body.versions.find((v) => v.versionNumber === 1);

    const restoreRes = await request(`/api/resume/${resumeIdA}/versions/${initialVer.id}/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.body.resume.payload.summary.content, VALID_RESUME.summary.content);

    // 4. User B isolation: cannot read, edit, duplicate, or delete User A's resume
    const bGet = await request(`/api/resume/${resumeIdA}`, { headers: { Authorization: `Bearer ${tokenB}` } });
    assert.equal(bGet.status, 404);
    const bPut = await request(`/api/resume/${resumeIdA}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenB}` },
      body: { title: 'Hijacked' },
    });
    assert.equal(bPut.status, 404);
    const bDel = await request(`/api/resume/${resumeIdA}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(bDel.status, 404);

    // Verify User A's resume title & content remain untouched
    const aGet = await request(`/api/resume/${resumeIdA}`, { headers: { Authorization: `Bearer ${tokenA}` } });
    assert.equal(aGet.status, 200);
    assert.equal(aGet.body.resume.title, 'Ananya Backend');
  } finally {
    if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
  }
});

test('Phase 3 Stage 2: ATS scoring is consistent, respects hiddenSections, supports entry-level resumes, and handles malformed/empty inputs', () => {
  const jd = 'Looking for Node.js, PostgreSQL, Redis, Docker, Kubernetes, and TypeScript experience.';

  // Consistency across repeated evaluations
  const r1 = analyzeResumeDeterministic(VALID_RESUME, jd);
  const r2 = analyzeResumeDeterministic(VALID_RESUME, jd);
  assert.deepEqual(r1, r2);
  assert.equal(computeResumeAtsHeuristic(VALID_RESUME), analyzeResumeDeterministic(VALID_RESUME).atsScore);

  // Deduplicated keywords (no duplicate React/react)
  const kws = extractJobKeywords('React, react, NODE.JS, Node.js, PostgreSQL');
  assert.equal(kws.filter((k) => k.toLowerCase() === 'react').length, 1);

  // Hidden section exclusion: hiding projects removes QueueWatch/SchemaDiff from flattenResumeText
  const withHiddenProjects = {
    ...VALID_RESUME,
    meta: { ...VALID_RESUME.meta, hiddenSections: ['projects'] },
  };
  const visibleText = flattenResumeText(withHiddenProjects);
  assert.equal(visibleText.includes('QueueWatch'), false);

  // Entry-level fairness: student with 0 experience + 2 projects + education + skills
  const studentResume = {
    ...VALID_RESUME,
    experience: [],
  };
  const studentReport = analyzeResumeDeterministic(studentResume);
  assert.ok(studentReport.atsScore >= 70, `Expected fair entry-level score >= 70, got ${studentReport.atsScore}`);
  assert.ok(studentReport.scoreExplanation.includes('Entry-level weighting'));

  // Empty / malformed inputs produce 0 without NaN or fabricated scores
  const emptyReport = analyzeResumeDeterministic({});
  assert.equal(emptyReport.atsScore, 0);
  assert.equal(emptyReport.formattingScore, 0);
  assert.equal(emptyReport.readabilityScore, 0);

  const nullNormalized = normalizeResumePayload(null);
  assert.equal(computeResumeAtsHeuristic(nullNormalized), 0);
});

test('Phase 3 Stage 3: DOCX native bullets, date ranges (to / Till Date), and credential IDs round-trip cleanly on import', async () => {
  const docx = new Document({
    sections: [
      {
        children: [
          new Paragraph({ children: [new TextRun('Vikram Joshi')] }),
          new Paragraph({ children: [new TextRun('vikram.joshi@example.com | +91 98111 22334 | Pune, India')] }),
          new Paragraph({ children: [new TextRun('Work Experience')] }),
          new Paragraph({ children: [new TextRun('Backend Developer — FinCore | Jan 2023 to Till Date')] }),
          new Paragraph({ bullet: { level: 0 }, children: [new TextRun('Built Kafka consumers handling 20k msg/sec')] }),
          new Paragraph({ bullet: { level: 0 }, children: [new TextRun('Cut API latency by 32% using Redis cache')] }),
          new Paragraph({ children: [new TextRun('Skills: Node.js, Kafka, Redis, PostgreSQL')] }),
          new Paragraph({ children: [new TextRun('Certifications')] }),
          new Paragraph({ children: [new TextRun('CKAD — CNCF • ID: LF-9921')] }),
        ],
      },
    ],
  });
  const buf = await Packer.toBuffer(docx);
  const imported = await importResumeFromBuffer({ buffer: buf, filename: 'vikram.docx' });
  assert.equal(imported.format, 'docx');
  assert.equal(imported.payload.basics.fullName, 'Vikram Joshi');
  assert.equal(imported.payload.experience.length, 1);
  assert.equal(imported.payload.experience[0].current, true);
  assert.equal(imported.payload.experience[0].bullets.length, 2);
  assert.ok(imported.payload.skills.some((g) => g.items.includes('Kafka')));
  assert.equal(imported.payload.certifications[0].credentialId, 'LF-9921');
});

test('Phase 3 Stage 4: Zero-cost AI deterministic endpoints & AI_MODE=deterministic work with zero OpenAI key and never fabricate', async () => {
  const prevMode = process.env.AI_MODE;
  const prevKey = process.env.OPENAI_API_KEY;
  const prevJwt = process.env.JWT_SECRET;
  process.env.OPENAI_API_KEY = 'sk-should-be-ignored-in-deterministic-mode';
  process.env.AI_MODE = 'deterministic';
  process.env.JWT_SECRET = 'phase3-ai-test-jwt-secret-at-least-32!!';

  assert.equal(isAIConfigured(), false, 'AI_MODE=deterministic must disable OpenAI calls');

  const usersMap = new Map([
    ['u-det-1', { id: 'u-det-1', email: 'det@example.com', role: 'user', plan: 'FREE', accountStatus: 'active' }],
  ]);
  const authMw = (req, _res, next) => {
    const token = req.headers.authorization?.slice(7);
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = { id: decoded.id, email: decoded.email, role: 'user' };
    next();
  };

  const aiRouter = createAiRouter({
    authMiddleware: authMw,
    users: { findById: async (id) => usersMap.get(id) || null },
    careerProfiles: { findByUser: async () => null },
    userSkillRequirements: { listByUser: async () => [] },
    assessmentResults: { listByUser: async () => [] },
    skillCatalog: { listActive: async () => [] },
    skillCategories: { listAll: async () => [] },
  });

  const careerRouter = createCareerRouter({
    authMiddleware: authMw,
    users: { findById: async (id) => usersMap.get(id) || null },
    resumes: { find: async () => [{ id: uuidv4(), userId: 'u-det-1', isMaster: true, title: 'Master', payload: VALID_RESUME }] },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/ai', aiRouter);
  app.use('/api/career', careerRouter);
  app.use(errorHandler);
  const request = createRequestClient(app);
  const token = jwt.sign({ id: 'u-det-1', email: 'det@example.com' }, process.env.JWT_SECRET);

  try {
    const statusRes = await request('/api/ai/status');
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.available, false);
    assert.equal(statusRes.body.mode, 'deterministic');
    assert.equal(statusRes.body.deterministicAvailable, true);

    const summaryRes = await request('/api/ai/deterministic/summary', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { userProfile: VALID_RESUME },
    });
    assert.equal(summaryRes.status, 200);
    assert.equal(summaryRes.body.source, 'deterministic');
    assert.ok(summaryRes.body.summary.length >= 20);
    assert.ok(summaryRes.body.limitation);

    const improveRes = await request('/api/ai/deterministic/improve', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { content: 'worked on backend APIs and helped with caching', section: 'experience', mode: 'impact' },
    });
    assert.equal(improveRes.status, 200);
    assert.match(improveRes.body.improved, /^Developed/i);

    const tailorRes = await request('/api/ai/deterministic/tailor', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { resumeData: VALID_RESUME, jobDescription: 'Seeking a Senior Node.js and Kubernetes engineer with PostgreSQL and Redis experience.' },
    });
    assert.equal(tailorRes.status, 200);
    assert.equal(tailorRes.body.source, 'deterministic');
    assert.ok(tailorRes.body.missingKeywords.includes('Kubernetes'));

    const clRes = await request('/api/ai/deterministic/cover-letter', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { resumeData: VALID_RESUME, targetRole: 'Backend Engineer', companyName: 'FinCloud' },
    });
    assert.equal(clRes.status, 200);
    assert.equal(clRes.body.source, 'deterministic');
    assert.ok(clRes.body.coverLetter.body.includes('ScaleGrid'));

    const prepRes = await request('/api/career/assistance/interview-prep', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { position: 'Backend Engineer', jobDescription: 'Node.js, PostgreSQL, Kubernetes required', allowFallback: true },
    });
    assert.equal(prepRes.status, 200);
    assert.equal(prepRes.body.source, 'deterministic');
    assert.ok(prepRes.body.questions.length >= 3);

    // Chat still requires LLM and never fakes conversational AI
    const chatRes = await request('/api/ai/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { messages: [{ role: 'user', content: 'Hello' }] },
    });
    assert.equal(chatRes.status, 503);
    assert.equal(chatRes.body.error.code, 'AI_UNAVAILABLE');
  } finally {
    if (prevMode !== undefined) process.env.AI_MODE = prevMode;
    else delete process.env.AI_MODE;
    if (prevKey !== undefined) process.env.OPENAI_API_KEY = prevKey;
    else delete process.env.OPENAI_API_KEY;
    if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
  }
});
