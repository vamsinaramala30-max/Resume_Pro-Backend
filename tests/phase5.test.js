import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import express from 'express';
import jwt from 'jsonwebtoken';

import {
  normalizeCareerProfile,
  computeCareerProfileCompleteness,
} from '../schemas/career.schema.js';
import { getDocumentsBucket } from '../config/supabase.js';
import {
  detectCareerDocumentType,
  sanitizeDownloadFilename,
  uploadProtectedDocument,
  downloadProtectedDocument,
  duplicateProtectedDocument,
} from '../services/careerDocument.service.js';
import {
  extractJobRequirements,
  recommendResumesForJob,
  generateCareerRecommendations,
  generateInterviewPrepWithAi,
} from '../services/careerAssistant.service.js';
import { createCareerRouter } from '../routes/career.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import errorHandler from '../middleware/errorHandler.js';

const RESUME_BACKEND = {
  id: '11111111-1111-4111-8111-111111111111',
  userId: 'user-a',
  title: 'Senior Backend Engineer',
  templateId: 'ats',
  isMaster: true,
  atsScore: 86,
  updatedAt: '2026-12-10T10:00:00.000Z',
  payload: {
    schemaVersion: 2,
    basics: {
      fullName: 'Aarav Mehta',
      headline: 'Senior Backend Engineer',
      email: 'aarav@example.com',
      phone: '+91 98765 00000',
      location: 'Bengaluru, India',
    },
    summary: {
      content: 'Backend engineer with 6 years building Node.js, TypeScript, PostgreSQL, and Kubernetes microservices.',
    },
    experience: [
      {
        id: 'e1',
        role: 'Senior Backend Engineer',
        company: 'CloudPay',
        startDate: '2022-01',
        current: true,
        bullets: ['Built distributed Node.js and PostgreSQL payment APIs handling 50k RPM with 99.99% uptime.'],
      },
    ],
    education: [{ id: 'ed1', degree: 'B.Tech', fieldOfStudy: 'CS', institution: 'IIIT Hyderabad', endDate: '2020' }],
    projects: [{ id: 'p1', name: 'TraceFlow', techStack: ['Node.js', 'Redis'], description: 'Distributed tracer', bullets: [] }],
    skills: [{ id: 's1', category: 'Technical', items: ['Node.js', 'TypeScript', 'PostgreSQL', 'Redis', 'Docker'] }],
  },
};

const RESUME_FRONTEND = {
  id: '22222222-2222-4222-8222-222222222222',
  userId: 'user-a',
  title: 'UI Designer & Frontend',
  templateId: 'modern',
  isMaster: false,
  atsScore: 74,
  updatedAt: '2026-12-11T10:00:00.000Z',
  payload: {
    schemaVersion: 2,
    basics: { fullName: 'Aarav Mehta', headline: 'Frontend Engineer' },
    summary: { content: 'Crafted accessible React and Figma design systems for B2B SaaS products.' },
    experience: [{ id: 'e2', role: 'Frontend Developer', company: 'PixelCraft', startDate: '2021-01', bullets: ['Built React UI library.'] }],
    education: [{ id: 'ed2', degree: 'B.Tech', institution: 'IIIT Hyderabad', endDate: '2020' }],
    projects: [],
    skills: [{ id: 's2', category: 'Frontend', items: ['React', 'Figma', 'CSS3'] }],
  },
};

const BACKEND_JD = `
Senior Backend Engineer
Requirements:
- 5+ years of experience with Node.js, TypeScript, and PostgreSQL
- Production experience with Redis, Kubernetes, and AWS
- Strong background in REST API design and CI/CD pipelines
`;

test('career profile normalization and completeness calculation preserve data accurately', () => {
  const empty = normalizeCareerProfile({}, { profession: 'Staff Engineer', location: 'Pune' });
  assert.equal(empty.headline, 'Staff Engineer');
  assert.equal(empty.location, 'Pune');
  const compEmpty = computeCareerProfileCompleteness(empty);
  assert.ok(compEmpty.percent < 50);
  assert.ok(compEmpty.missing.includes('Work Experience'));

  const full = normalizeCareerProfile({
    headline: 'Senior Backend Engineer',
    summary: 'Experienced backend systems engineer specializing in reliable distributed services.',
    phone: '+91 98765 00000',
    experience: RESUME_BACKEND.payload.experience,
    education: RESUME_BACKEND.payload.education,
    projects: RESUME_BACKEND.payload.projects,
    skills: RESUME_BACKEND.payload.skills,
  });
  const compFull = computeCareerProfileCompleteness(full);
  assert.equal(compFull.percent, 100);
  assert.equal(compFull.missing.length, 0);
});

test('career document magic-byte validator accepts valid files and rejects spoofed or binary files', () => {
  const pdf = detectCareerDocumentType(Buffer.from('%PDF-1.7\nhello'), 'offer.pdf', 'application/pdf');
  assert.equal(pdf?.ext, 'pdf');

  const docx = detectCareerDocumentType(
    Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
    'resume.docx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  );
  assert.equal(docx?.ext, 'docx');

  assert.throws(
    () => detectCareerDocumentType(Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'old.doc', 'application/msword'),
    { code: 'LEGACY_DOC_UNSUPPORTED', statusCode: 415 }
  );

  const png = detectCareerDocumentType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'cert.png', 'image/png');
  assert.equal(png?.ext, 'png');

  const txt = detectCareerDocumentType(Buffer.from('Hello cover letter notes\n', 'utf8'), 'notes.txt', 'text/plain');
  assert.equal(txt?.ext, 'txt');

  // Binary payload disguised as .txt must be rejected
  const spoofedTxt = detectCareerDocumentType(Buffer.from([0x4d, 0x5a, 0x00, 0x00]), 'evil.txt', 'text/plain');
  assert.equal(spoofedTxt, null);

  // Oversized > 10MB rejected
  assert.throws(
    () => detectCareerDocumentType(Buffer.alloc(10 * 1024 * 1024 + 1, 0x41), 'huge.txt', 'text/plain'),
    { code: 'FILE_TOO_LARGE', statusCode: 413 }
  );

  assert.equal(sanitizeDownloadFilename('../../etc/passwd"\r\n'), 'passwd');
});

test('career assistant deterministically recommends best matching resume, extracts missing skills, and creates grounded dashboard recommendations', () => {
  const reqs = extractJobRequirements(BACKEND_JD);
  assert.ok(reqs.some((r) => r.includes('Node.js')));

  const match = recommendResumesForJob([RESUME_FRONTEND, RESUME_BACKEND], {
    jobDescription: BACKEND_JD,
    targetRole: 'Senior Backend Engineer',
    company: 'Acme Cloud',
  });

  assert.equal(match.recommendedResume.resumeId, RESUME_BACKEND.id);
  assert.ok(match.rankedResumes[0].matchScore > match.rankedResumes[1].matchScore);
  assert.ok(match.recommendedResume.matchedKeywords.includes('Node.js'));
  assert.ok(
    match.recommendedResume.missingKeywords.includes('Kubernetes') ||
      match.recommendedResume.missingKeywords.includes('AWS')
  );
  assert.ok(match.disclaimer.includes('No qualifications or hiring outcomes'));

  const recs = generateCareerRecommendations({
    profile: {},
    resumes: [RESUME_FRONTEND],
    coverLetters: [],
    documents: [],
    applications: [
      {
        id: 'app-1',
        company: 'Acme',
        position: 'Backend Eng',
        status: 'saved',
        jobDescription: BACKEND_JD,
        followUpAt: new Date(Date.now() + 3600_000).toISOString(),
      },
    ],
    interviews: [
      {
        id: 'iv-1',
        company: 'Acme',
        position: 'Backend Eng',
        stage: 'technical',
        status: 'scheduled',
        scheduledAt: new Date(Date.now() + 5 * 3600_000).toISOString(),
        prepQuestions: [],
      },
    ],
  });
  assert.ok(recs.some((r) => r.id === 'complete-career-profile'));
  assert.ok(recs.some((r) => r.id === 'follow-up-reminders'));
  assert.ok(recs.some((r) => r.id === 'interview-prep-iv-1'));
});

test('AI interview prep validates structured questions and enforces anti-fabrication guardrails', async () => {
  let capturedPrompt = '';
  const prep = await generateInterviewPrepWithAi(RESUME_BACKEND.payload, {
    jobDescription: BACKEND_JD,
    company: 'Acme Cloud',
    position: 'Senior Backend Engineer',
    stage: 'technical',
    chatRunner: async (messages) => {
      capturedPrompt = messages[0].content;
      return {
        content: JSON.stringify({
          missingSkills: ['Kubernetes', 'AWS'],
          experienceGaps: [
            {
              requirement: 'Production Kubernetes orchestration',
              gapSummary: 'Resume shows Docker experience but does not list Kubernetes.',
              truthfulMitigation: 'Discuss containerization work with Docker and adjacent production uptime practices.',
            },
          ],
          questions: [
            {
              question: 'How did you design the CloudPay Node.js and PostgreSQL APIs for 50k RPM?',
              category: 'technical',
              focusArea: 'High-throughput API architecture and database tuning',
              suggestedTalkingPoints: ['CloudPay 50k RPM payment APIs', '99.99% uptime practices'],
            },
            {
              question: 'How do you use Redis for caching or rate limiting in backend services?',
              category: 'technical',
              focusArea: 'Caching & distributed state',
              suggestedTalkingPoints: ['TraceFlow project using Node.js and Redis'],
            },
            {
              question: 'The role mentions Kubernetes—what container orchestration concepts have you explored alongside Docker?',
              category: 'gap_probe',
              focusArea: 'Honest gap discussion',
              suggestedTalkingPoints: ['Docker experience on backend services'],
            },
          ],
          preparationTips: ['Review PostgreSQL indexing and connection pooling before the technical screen.'],
        }),
        model: 'test-model',
        usage: { promptTokens: 120, completionTokens: 160 },
      };
    },
  });

  assert.ok(capturedPrompt.includes('NEVER invent qualifications'));
  assert.ok(capturedPrompt.includes('NEVER predict or promise job application outcomes'));
  assert.equal(prep.questions.length, 3);
  assert.ok(prep.questions[0].id);
  assert.ok(prep.missingSkills.includes('Kubernetes'));
  assert.equal(prep.experienceGaps.length, 1);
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
        const headerBlock = headerEnd !== -1 ? rawText.slice(0, headerEnd) : '';
        resolve({
          status: res.statusCode,
          headers: headerBlock,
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

test('career HTTP routes enforce auth, user ownership, folder hierarchy guards, protected downloads, and CRUD persistence', async () => {
  const prevJwt = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-jwt-secret-phase5-at-least-32-chars';

  const dbState = {
    users: {
      'user-a': { id: 'user-a', email: 'a@example.com', role: 'user', plan: 'FREE', accountStatus: 'active' },
      'user-b': { id: 'user-b', email: 'b@example.com', role: 'user', plan: 'FREE', accountStatus: 'active' },
    },
    profiles: new Map(),
    folders: new Map(),
    resumes: new Map([[RESUME_BACKEND.id, { ...RESUME_BACKEND }]]),
    coverLetters: new Map(),
    docs: new Map([
      [
        '33333333-3333-4333-8333-333333333333',
        {
          id: '33333333-3333-4333-8333-333333333333',
          userId: 'user-a',
          folderId: null,
          title: 'AWS Certificate',
          fileName: 'aws-cert.pdf',
          docType: 'certificate',
          mimeType: 'application/pdf',
          sizeBytes: 14,
          storageBucket: 'career-documents',
          storagePath: 'user-a/aws-cert.pdf',
          tags: ['cloud'],
          isFavorite: false,
          notes: '',
          versionNumber: 1,
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
      ],
    ]),
    versions: [],
    applications: new Map(),
    interviews: new Map(),
    activities: [],
  };

  let idCounter = 10;
  const nextUuid = () => `00000000-0000-4000-8000-${String(++idCounter).padStart(12, '0')}`;

  const careerRouter = createCareerRouter({
    authMiddleware: createAuthMiddleware({ findUserById: async (id) => dbState.users[id] || null }),
    users: { findById: async (id) => dbState.users[id] || null },
    resumes: {
      find: async ({ userId }) => Array.from(dbState.resumes.values()).filter((r) => r.userId === userId),
      findOne: async ({ id, userId }) => {
        const r = dbState.resumes.get(id);
        return r && r.userId === userId ? r : null;
      },
      update: async (id, userId, updates) => {
        const r = dbState.resumes.get(id);
        if (!r || r.userId !== userId) return null;
        const next = { ...r, ...updates };
        dbState.resumes.set(id, next);
        return next;
      },
    },
    coverLetters: {
      findByUser: async (userId) => Array.from(dbState.coverLetters.values()).filter((c) => c.userId === userId),
      findById: async (id, userId) => {
        const c = dbState.coverLetters.get(id);
        return c && c.userId === userId ? c : null;
      },
      create: async (data) => {
        const c = { id: nextUuid(), ...data, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        dbState.coverLetters.set(c.id, c);
        return c;
      },
      update: async (id, userId, updates) => {
        const c = dbState.coverLetters.get(id);
        if (!c || c.userId !== userId) return null;
        const next = { ...c, ...updates };
        dbState.coverLetters.set(id, next);
        return next;
      },
    },
    careerProfiles: {
      findByUser: async (userId) => dbState.profiles.get(userId) || null,
      upsert: async (userId, data) => {
        const p = { id: nextUuid(), userId, ...data, updatedAt: new Date().toISOString() };
        dbState.profiles.set(userId, p);
        return p;
      },
    },
    documentFolders: {
      listByUser: async (userId) => Array.from(dbState.folders.values()).filter((f) => f.userId === userId),
      findById: async (id, userId) => {
        const f = dbState.folders.get(id);
        return f && f.userId === userId ? f : null;
      },
      create: async (data) => {
        const f = { id: nextUuid(), ...data, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        dbState.folders.set(f.id, f);
        return f;
      },
      update: async (id, userId, updates) => {
        const f = dbState.folders.get(id);
        if (!f || f.userId !== userId) return null;
        const next = { ...f, ...updates };
        dbState.folders.set(id, next);
        return next;
      },
      delete: async (id, userId) => {
        const f = dbState.folders.get(id);
        if (!f || f.userId !== userId) return null;
        dbState.folders.delete(id);
        return f;
      },
    },
    careerDocuments: {
      listByUser: async (userId) => Array.from(dbState.docs.values()).filter((d) => d.userId === userId),
      findById: async (id, userId) => {
        const d = dbState.docs.get(id);
        return d && d.userId === userId ? d : null;
      },
      create: async (data) => {
        const d = { id: nextUuid(), ...data, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        dbState.docs.set(d.id, d);
        return d;
      },
      update: async (id, userId, updates) => {
        const d = dbState.docs.get(id);
        if (!d || d.userId !== userId) return null;
        const next = { ...d, ...updates };
        dbState.docs.set(id, next);
        return next;
      },
      delete: async (id, userId) => {
        const d = dbState.docs.get(id);
        if (!d || d.userId !== userId) return null;
        dbState.docs.delete(id);
        return d;
      },
    },
    documentVersions: {
      listByEntity: async (userId, entityType, entityId) =>
        dbState.versions.filter((v) => v.userId === userId && v.entityType === entityType && v.entityId === entityId),
      findById: async (id, userId, entityType, entityId) =>
        dbState.versions.find(
          (v) => v.id === id && v.userId === userId && v.entityType === entityType && v.entityId === entityId
        ) || null,
      create: async (data) => {
        const v = { id: nextUuid(), versionNumber: dbState.versions.length + 1, ...data, createdAt: new Date().toISOString() };
        dbState.versions.push(v);
        return v;
      },
    },
    jobApplications: {
      listByUser: async (userId) => Array.from(dbState.applications.values()).filter((a) => a.userId === userId),
      findById: async (id, userId) => {
        const a = dbState.applications.get(id);
        return a && a.userId === userId ? a : null;
      },
      create: async (data) => {
        const a = { id: nextUuid(), ...data, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        dbState.applications.set(a.id, a);
        return a;
      },
      update: async (id, userId, updates) => {
        const a = dbState.applications.get(id);
        if (!a || a.userId !== userId) return null;
        const next = { ...a, ...updates };
        dbState.applications.set(id, next);
        return next;
      },
      delete: async (id, userId) => {
        const a = dbState.applications.get(id);
        if (!a || a.userId !== userId) return null;
        dbState.applications.delete(id);
        return a;
      },
    },
    interviews: {
      listByUser: async (userId) => Array.from(dbState.interviews.values()).filter((i) => i.userId === userId),
      findById: async (id, userId) => {
        const i = dbState.interviews.get(id);
        return i && i.userId === userId ? i : null;
      },
      create: async (data) => {
        const i = { id: nextUuid(), ...data, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        dbState.interviews.set(i.id, i);
        return i;
      },
      update: async (id, userId, updates) => {
        const i = dbState.interviews.get(id);
        if (!i || i.userId !== userId) return null;
        const next = { ...i, ...updates };
        dbState.interviews.set(id, next);
        return next;
      },
      delete: async (id, userId) => {
        const i = dbState.interviews.get(id);
        if (!i || i.userId !== userId) return null;
        dbState.interviews.delete(id);
        return i;
      },
    },
    careerActivities: {
      record: async (data) => {
        const act = { id: nextUuid(), ...data, createdAt: new Date().toISOString() };
        dbState.activities.unshift(act);
        return act;
      },
      listRecent: async (userId, limit = 25) =>
        dbState.activities.filter((a) => a.userId === userId).slice(0, limit),
    },
    downloadProtectedDocument: async ({ storagePath }) => Buffer.from(`%PDF-1.4\n${storagePath}`),
    isAIConfigured: () => false,
  });

  const app = express();
  app.use(express.json());
  app.use('/api/career', careerRouter);
  app.use(errorHandler);

  const request = createRequestClient(app);
  const tokenA = jwt.sign({ id: 'user-a', email: 'a@example.com', role: 'user' }, process.env.JWT_SECRET);
  const tokenB = jwt.sign({ id: 'user-b', email: 'b@example.com', role: 'user' }, process.env.JWT_SECRET);

  try {
    // 1. Unauthenticated rejected with 401
    const unauth = await request('/api/career/dashboard');
    assert.equal(unauth.status, 401);

    // 2. Seed Career Profile from Resume A without mutating Resume A
    const seedRes = await request(`/api/career/profile/import-from-resume/${RESUME_BACKEND.id}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { mode: 'merge' },
    });
    const seedJson = await seedRes.json();
    assert.equal(seedRes.status, 200);
    assert.equal(seedJson.profile.headline, 'Senior Backend Engineer');
    assert.equal(seedJson.profile.experience.length, 1);

    // User B cannot import User A's resume into User B's profile
    const crossImport = await request(`/api/career/profile/import-from-resume/${RESUME_BACKEND.id}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}` },
      body: {},
    });
    assert.equal(crossImport.status, 404);

    // 3. Create folder + subfolder & reject circular hierarchy
    const f1Res = await request('/api/career/folders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { name: '2026 Applications' },
    });
    const f1 = (await f1Res.json()).folder;
    assert.equal(f1Res.status, 201);

    const f2Res = await request('/api/career/folders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { name: 'Backend Roles', parentId: f1.id },
    });
    const f2 = (await f2Res.json()).folder;
    assert.equal(f2.parentId, f1.id);

    const circularRes = await request(`/api/career/folders/${f1.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { parentId: f2.id },
    });
    assert.equal(circularRes.status, 400);

    // 4. Protected document download works for owner and blocks other users
    const dlOwner = await request('/api/career/documents/33333333-3333-4333-8333-333333333333/download', {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(dlOwner.status, 200);
    assert.ok(dlOwner.headers.includes('X-Content-Type-Options: nosniff'));
    assert.ok(dlOwner.headers.includes('Content-Disposition: attachment; filename="aws-cert.pdf"'));

    const dlOther = await request('/api/career/documents/33333333-3333-4333-8333-333333333333/download', {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(dlOther.status, 404);

    // 5. Job Application CRUD & ownership check + Interview creation
    const appRes = await request('/api/career/applications', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: {
        company: 'Acme Cloud',
        position: 'Senior Backend Engineer',
        location: 'Remote',
        workMode: 'remote',
        jobDescription: BACKEND_JD,
        status: 'applied',
        priority: 'high',
        resumeId: RESUME_BACKEND.id,
      },
    });
    const createdApp = (await appRes.json()).application;
    assert.equal(appRes.status, 201);

    const crossApp = await request(`/api/career/applications/${createdApp.id}`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(crossApp.status, 404);

    const ivRes = await request('/api/career/interviews', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: {
        applicationId: createdApp.id,
        company: 'Acme Cloud',
        position: 'Senior Backend Engineer',
        stage: 'technical',
        scheduledAt: new Date(Date.now() + 86400_000).toISOString(),
        durationMinutes: 60,
        notes: 'Review PostgreSQL indexing.',
      },
    });
    assert.equal(ivRes.status, 201);

    // 6. Dashboard aggregates stats, recommendations, and recent activities
    const dashRes = await request('/api/career/dashboard', {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const dashJson = await dashRes.json();
    assert.equal(dashRes.status, 200);
    assert.equal(dashJson.stats.resumesCount, 1);
    assert.equal(dashJson.stats.applicationsTotal, 1);
    assert.equal(dashJson.stats.upcomingInterviewsCount, 1);
    assert.ok(dashJson.recentActivities.length >= 2);

    // 7. Deterministic match succeeds without OpenAI; AI interview prep returns 503 when unconfigured
    const matchRes = await request('/api/career/assistance/match', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { applicationId: createdApp.id },
    });
    const matchJson = await matchRes.json();
    assert.equal(matchRes.status, 200);
    assert.equal(matchJson.recommendedResume.resumeId, RESUME_BACKEND.id);

    const prepRes = await request('/api/career/assistance/interview-prep', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { applicationId: createdApp.id },
    });
    assert.equal(prepRes.status, 503);
    assert.equal((await prepRes.json()).error.code, 'AI_UNAVAILABLE');
  } finally {
    if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
  }
});

test('storage config reads SUPABASE_DOCUMENTS_BUCKET, defaults to career-documents, and preserves private bucket uploads and downloads', async () => {
  const prevBucket = process.env.SUPABASE_DOCUMENTS_BUCKET;
  const uploadCalls = [];
  const downloadCalls = [];

  const mockStorageClient = {
    storage: {
      from(bucketName) {
        return {
          async upload(path, _buf, options) {
            uploadCalls.push({ bucketName, path, options });
            return { error: null };
          },
          async download(path) {
            downloadCalls.push({ bucketName, path });
            const payload = Buffer.from('%PDF-1.7\nprivate');
            return {
              data: {
                async arrayBuffer() {
                  return payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
                },
              },
              error: null,
            };
          },
        };
      },
    },
  };

  try {
    delete process.env.SUPABASE_DOCUMENTS_BUCKET;
    assert.equal(getDocumentsBucket(), 'career-documents');

    process.env.SUPABASE_DOCUMENTS_BUCKET = '   ';
    assert.equal(getDocumentsBucket(), 'career-documents');

    const uploadedDefault = await uploadProtectedDocument({
      userId: 'user-a',
      buffer: Buffer.from('%PDF-1.7\nhello'),
      originalName: 'resume.pdf',
      mimetype: 'application/pdf',
      storageClient: mockStorageClient,
    });
    assert.equal(uploadedDefault.bucket, 'career-documents');
    assert.ok(uploadedDefault.storagePath.startsWith('user-a/'));
    assert.equal(uploadCalls[0].bucketName, 'career-documents');
    assert.equal(uploadCalls[0].options.upsert, false);
    assert.equal(uploadedDefault.url, undefined);

    process.env.SUPABASE_DOCUMENTS_BUCKET = ' career-documents-staging ';
    assert.equal(getDocumentsBucket(), 'career-documents-staging');

    const duplicated = await duplicateProtectedDocument({
      userId: 'user-a',
      sourceBucket: 'career-documents',
      sourcePath: uploadedDefault.storagePath,
      ext: 'pdf',
      mimeType: 'application/pdf',
      storageClient: mockStorageClient,
    });
    assert.equal(downloadCalls[0].bucketName, 'career-documents');
    assert.equal(duplicated.bucket, 'career-documents-staging');
    assert.equal(uploadCalls[1].bucketName, 'career-documents-staging');
    assert.equal(uploadCalls[1].options.upsert, false);

    // downloadProtectedDocument falls back to getDocumentsBucket when bucket is empty
    await downloadProtectedDocument({
      bucket: '',
      storagePath: 'user-a/doc.pdf',
      storageClient: mockStorageClient,
    });
    assert.equal(downloadCalls[1].bucketName, 'career-documents-staging');
  } finally {
    if (prevBucket !== undefined) process.env.SUPABASE_DOCUMENTS_BUCKET = prevBucket;
    else delete process.env.SUPABASE_DOCUMENTS_BUCKET;
  }
});
