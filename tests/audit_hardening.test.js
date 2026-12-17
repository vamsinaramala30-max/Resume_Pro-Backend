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

import { isOriginAllowed } from '../config/security.js';
import { isEmailConfigured } from '../config/email.js';

import { createAuthRouter } from '../routes/auth.js';
import { createAssessmentsRouter } from '../routes/assessments.js';
import { createCareerRouter } from '../routes/career.js';
import { createResumeRouter } from '../routes/resume.js';
import subscriberRouter from '../routes/subscriber.js';
import storageRouter from '../routes/storage.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { uploadLimiter } from '../middleware/rateLimiters.js';
import errorHandler from '../middleware/errorHandler.js';
import {
  clearMemoryQuotaState,
  reserveAiQuotaSlot,
} from '../services/aiQuota.service.js';
import {
  SKILL_CATEGORIES,
  SKILL_CATALOG,
  SKILL_TOPICS,
  ASSESSMENT_QUESTIONS,
} from '../data/assessmentCatalog/index.js';
import { subscribers } from '../lib/db.js';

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
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();
      return true;
    };
    res.assignSocket(outSocket);

    const done = new Promise((resolve, reject) => {
      res.on('finish', () => {
        const rawText = Buffer.concat(chunks).toString('utf8');
        const headerEnd = rawText.indexOf('\r\n\r\n');
        const bodyText = headerEnd !== -1 ? rawText.slice(headerEnd + 4) : rawText;
        let parsed = null;
        try {
          parsed = bodyText ? JSON.parse(bodyText) : null;
        } catch {
          parsed = bodyText;
        }
        resolve({
          status: res.statusCode,
          headers: res.getHeaders(),
          body: parsed,
          raw: bodyText,
        });
      });
      res.on('error', reject);
    });

    app(req, res);
    if (payloadStr !== null) req.push(payloadStr);
    req.push(null);
    return done;
  };
}

function buildAuditTestHarness() {
  process.env.JWT_SECRET = 'audit_test_jwt_secret_key_minimum_32_characters';
  process.env.JWT_REFRESH_SECRET = 'audit_test_refresh_secret_key_minimum_32_chars';
  process.env.GOOGLE_CLIENT_ID = 'audit-google-client-id.apps.googleusercontent.com';

  const usersMap = new Map();
  const resumesMap = new Map();
  const resumeVersionsList = [];
  const careerProfilesMap = new Map();
  const requirementsList = [];
  const attemptsMap = new Map();
  const attemptQuestionsList = [];
  const responsesList = [];
  const resultsMap = new Map();
  const activitiesList = [];

  let forceDuplicateCreateError = false;
  let forceAlreadySubmittedOnce = false;

  const usersRepo = {
    async create(data) {
      if (forceDuplicateCreateError) {
        const err = new Error('duplicate key value violates unique constraint');
        err.code = '23505';
        throw err;
      }
      const id = data.id || crypto.randomUUID();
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
        refreshTokenHash: data.refreshTokenHash || null,
        accountStatus: data.accountStatus || 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      usersMap.set(id, row);
      return { ...row };
    },
    async findById(id) {
      const u = usersMap.get(id);
      return u ? { ...u } : null;
    },
    async findByEmail(email) {
      const clean = String(email || '').trim().toLowerCase();
      for (const u of usersMap.values()) {
        if (u.email === clean) return { ...u };
      }
      return null;
    },
    async findByGoogleId(googleId) {
      for (const u of usersMap.values()) {
        if (u.googleId === googleId) return { ...u };
      }
      return null;
    },
    async update(id, updates) {
      const existing = usersMap.get(id);
      if (!existing) throw new Error('User not found');
      const next = { ...existing, ...updates, updatedAt: new Date().toISOString() };
      usersMap.set(id, next);
      return { ...next };
    },
  };

  const resumesRepo = {
    async create(data) {
      const row = {
        id: crypto.randomUUID(),
        userId: data.userId,
        title: data.title || 'Untitled Resume',
        templateId: data.templateId || 'ats',
        schemaVersion: data.schemaVersion || 2,
        isMaster: Boolean(data.isMaster),
        isPublic: false,
        shareSlug: null,
        atsScore: data.atsScore || 0,
        payload: data.payload || {},
        deletedAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      resumesMap.set(row.id, row);
      return { ...row };
    },
    async find(query = {}, { page = 1, limit = 50 } = {}) {
      const all = Array.from(resumesMap.values()).filter(
        (r) => !r.deletedAt && (!query.userId || r.userId === query.userId)
      );
      const start = (Math.max(1, Number(page) || 1) - 1) * Math.max(1, Number(limit) || 50);
      return all.slice(start, start + limit).map((r) => ({ ...r }));
    },
    async countByUserId(userId) {
      return Array.from(resumesMap.values()).filter((r) => r.userId === userId && !r.deletedAt).length;
    },
    async countTotalHistoryByUserId(userId) {
      return Array.from(resumesMap.values()).filter((r) => r.userId === userId).length;
    },
    async findOne(query = {}) {
      for (const r of resumesMap.values()) {
        if (r.deletedAt) continue;
        if (query.id && r.id !== query.id) continue;
        if (query.userId && r.userId !== query.userId) continue;
        return { ...r };
      }
      return null;
    },
    async update(id, userId, updates) {
      const r = resumesMap.get(id);
      if (!r || r.userId !== userId || r.deletedAt) return null;
      const next = { ...r, ...updates, updatedAt: new Date().toISOString() };
      resumesMap.set(id, next);
      return { ...next };
    },
    async softDelete(id, userId) {
      const r = resumesMap.get(id);
      if (!r || r.userId !== userId || r.deletedAt) return null;
      r.deletedAt = new Date().toISOString();
      return { ...r };
    },
  };

  const versionsRepo = {
    async create({ resumeId, userId, label, schemaVersion, payload }) {
      const nextNum = resumeVersionsList.filter((v) => v.resumeId === resumeId).length + 1;
      const v = {
        id: crypto.randomUUID(),
        resumeId,
        userId,
        versionNumber: nextNum,
        label: label || `Version ${nextNum}`,
        schemaVersion: schemaVersion || 2,
        payload,
        createdAt: new Date().toISOString(),
      };
      resumeVersionsList.push(v);
      return { ...v };
    },
    async listByResume(resumeId, userId) {
      return resumeVersionsList.filter((v) => v.resumeId === resumeId && v.userId === userId);
    },
  };

  const careerProfilesRepo = {
    async findByUser(userId) {
      const row = careerProfilesMap.get(userId);
      return row ? structuredClone(row) : null;
    },
    async upsert(userId, profile) {
      const next = {
        id: careerProfilesMap.get(userId)?.id || crypto.randomUUID(),
        userId,
        ...structuredClone(profile),
        updatedAt: new Date().toISOString(),
      };
      careerProfilesMap.set(userId, next);
      return structuredClone(next);
    },
    async upsertOnboarding(userId, onboarding) {
      const existing = careerProfilesMap.get(userId) || {};
      const next = {
        ...existing,
        id: existing.id || crypto.randomUUID(),
        userId,
        ...structuredClone(onboarding),
        onboardingCompletedAt: existing.onboardingCompletedAt || new Date().toISOString(),
        firstResumeUnlockedAt: existing.firstResumeUnlockedAt || null,
        updatedAt: new Date().toISOString(),
      };
      careerProfilesMap.set(userId, next);
      return structuredClone(next);
    },
  };

  const careerActivitiesRepo = {
    async record(item) {
      activitiesList.push({ id: crypto.randomUUID(), ...item, createdAt: new Date().toISOString() });
    },
    async listByUser(userId) {
      return activitiesList.filter((a) => a.userId === userId);
    },
  };

  const skillCatalogRepo = {
    async listActive() {
      return SKILL_CATALOG.map((s) => ({
        ...s,
        topics: SKILL_TOPICS.filter((t) => t.skillId === s.id),
      }));
    },
    async findById(id) {
      const s = SKILL_CATALOG.find((x) => x.id === id);
      if (!s) return null;
      return { ...s, topics: SKILL_TOPICS.filter((t) => t.skillId === s.id) };
    },
    async findByIds(ids = []) {
      const set = new Set(ids);
      return SKILL_CATALOG.filter((s) => set.has(s.id)).map((s) => ({
        ...s,
        topics: SKILL_TOPICS.filter((t) => t.skillId === s.id),
      }));
    },
  };

  const skillCategoriesRepo = {
    async listActive() {
      return [...SKILL_CATEGORIES];
    },
  };

  const skillTopicsRepo = {
    async listBySkill(skillId) {
      return SKILL_TOPICS.filter((t) => t.skillId === skillId);
    },
  };

  const assessmentQuestionsRepo = {
    async listActiveReviewedBySkill(skillId) {
      return ASSESSMENT_QUESTIONS.filter((q) => q.skillId === skillId && q.isActive !== false);
    },
    async findByIds(ids = []) {
      const set = new Set(ids);
      return ASSESSMENT_QUESTIONS.filter((q) => set.has(q.id));
    },
  };

  const requirementsRepo = {
    async listByUser(userId) {
      return requirementsList.filter((r) => r.userId === userId).map((r) => ({ ...r }));
    },
    async findByUserAndSkill(userId, skillId) {
      const found = requirementsList.find((r) => r.userId === userId && r.skillId === skillId);
      return found ? { ...found } : null;
    },
    async ensureSkillsForUser(userId, skills = [], opts = {}) {
      for (const s of skills) {
        if (!requirementsList.some((r) => r.userId === userId && r.skillId === s.id)) {
          requirementsList.push({
            id: crypto.randomUUID(),
            userId,
            skillId: s.id,
            status: 'pending',
            targetDifficulty: opts.targetDifficulty || 'comprehensive',
            attemptsCount: 0,
            bestScorePercent: null,
            latestScorePercent: null,
            proficiencyBand: null,
            nextRetakeEligibleAt: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        }
      }
      return this.listByUser(userId);
    },
    async removePendingByUserAndSkill(userId, skillId) {
      const hasAttempt = Array.from(attemptsMap.values()).some(
        (a) => a.userId === userId && a.skillId === skillId
      );
      if (hasAttempt) return null;
      const idx = requirementsList.findIndex(
        (r) =>
          r.userId === userId &&
          r.skillId === skillId &&
          r.status === 'pending' &&
          r.attemptsCount === 0
      );
      if (idx < 0) return null;
      const [removed] = requirementsList.splice(idx, 1);
      return removed;
    },
  };

  const attemptsRepo = {
    async startAtomic({ userId, requirementId, skillId, difficultyMode, timeLimitSeconds, questionIds }) {
      const existingActive = Array.from(attemptsMap.values()).find(
        (a) => a.userId === userId && a.skillId === skillId && a.status === 'in_progress'
      );
      if (existingActive) {
        return { attemptId: existingActive.id, resumed: true, conflictCode: null, retryAfterSeconds: 0 };
      }
      const reqRow = requirementsList.find((r) => r.id === requirementId && r.userId === userId);
      const id = crypto.randomUUID();
      const now = Date.now();
      const attempt = {
        id,
        userId,
        requirementId,
        skillId,
        attemptNumber:
          Array.from(attemptsMap.values()).filter((a) => a.userId === userId && a.skillId === skillId).length + 1,
        difficultyMode: difficultyMode || 'comprehensive',
        assessmentVersion: 1,
        status: 'in_progress',
        questionCount: questionIds.length,
        currentQuestionIndex: 0,
        timeLimitSeconds: timeLimitSeconds || 900,
        startedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + (timeLimitSeconds || 900) * 1000).toISOString(),
      };
      attemptsMap.set(id, attempt);
      questionIds.forEach((qid, idx) => {
        attemptQuestionsList.push({
          id: crypto.randomUUID(),
          attemptId: id,
          userId,
          questionId: qid,
          questionOrder: idx,
        });
      });
      if (reqRow && reqRow.status === 'pending') {
        reqRow.status = 'in_progress';
      }
      return { attemptId: id, resumed: false, conflictCode: null, retryAfterSeconds: 0 };
    },
    async findByIdAndUser(attemptId, userId) {
      const a = attemptsMap.get(attemptId);
      return a && a.userId === userId ? { ...a } : null;
    },
    async listRecentlySeenQuestionIds() {
      return new Set();
    },
    async listByUser(userId, { skillId = null, limit = 50 } = {}) {
      return Array.from(attemptsMap.values())
        .filter((a) => a.userId === userId && (!skillId || a.skillId === skillId))
        .slice(0, limit);
    },
  };

  const attemptQuestionsRepo = {
    async listByAttempt(attemptId, userId) {
      return attemptQuestionsList
        .filter((aq) => aq.attemptId === attemptId && aq.userId === userId)
        .sort((a, b) => a.questionOrder - b.questionOrder);
    },
  };

  const responsesRepo = {
    async listByAttempt(attemptId, userId) {
      return responsesList.filter((r) => r.attemptId === attemptId && r.userId === userId);
    },
  };

  const resultsRepo = {
    async submitAtomic({ attemptId, userId, evaluatedResponses, result }) {
      const attempt = attemptsMap.get(attemptId);
      if (forceAlreadySubmittedOnce) {
        forceAlreadySubmittedOnce = false;
        const existingResult = Array.from(resultsMap.values()).find((r) => r.attemptId === attemptId);
        return {
          statusCode: 'ALREADY_SUBMITTED',
          resultId: existingResult?.id || null,
          gateUnlocked: false,
        };
      }
      if (!attempt || attempt.status === 'submitted') {
        const existingResult = Array.from(resultsMap.values()).find((r) => r.attemptId === attemptId);
        return {
          statusCode: 'ALREADY_SUBMITTED',
          resultId: existingResult?.id || null,
          gateUnlocked: false,
        };
      }
      attempt.status = 'submitted';
      for (const ev of evaluatedResponses) {
        responsesList.push({
          id: crypto.randomUUID(),
          attemptId,
          userId,
          ...ev,
        });
      }
      const resultRow = {
        id: crypto.randomUUID(),
        attemptId,
        userId,
        skillId: attempt.skillId,
        ...result,
      };
      resultsMap.set(resultRow.id, resultRow);

      const reqRow = requirementsList.find((r) => r.id === attempt.requirementId);
      if (reqRow) {
        reqRow.attemptsCount += 1;
        reqRow.latestScorePercent = result.scorePercent;
        reqRow.bestScorePercent = Math.max(reqRow.bestScorePercent || 0, result.scorePercent);
        reqRow.status = result.passed ? 'completed' : 'failed';
      }
      return { statusCode: 'SUBMITTED', resultId: resultRow.id, gateUnlocked: false };
    },
    async findByAttemptAndUser(attemptId, userId) {
      return Array.from(resultsMap.values()).find((r) => r.attemptId === attemptId && r.userId === userId) || null;
    },
    async listByUser(userId) {
      return Array.from(resultsMap.values()).filter((r) => r.userId === userId);
    },
  };

  const authMw = createAuthMiddleware({ findUserById: (id) => usersRepo.findById(id) });
  const noopLimiter = (_req, _res, next) => next();

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(
    '/api/auth',
    createAuthRouter({
      users: usersRepo,
      authMiddleware: authMw,
      verifyGoogleIdToken: async (cred) => {
        if (cred === 'victim-google-credential-token-12345') {
          return {
            sub: 'google-victim-sub',
            email: 'victim@example.com',
            email_verified: true,
            name: 'Real Victim',
            picture: 'https://example.com/pic.png',
          };
        }
        throw new Error('Invalid token');
      },
    })
  );
  app.use(
    '/api/career',
    createCareerRouter({
      authMiddleware: authMw,
      users: usersRepo,
      resumes: resumesRepo,
      careerProfiles: careerProfilesRepo,
      careerActivities: careerActivitiesRepo,
      userSkillRequirements: requirementsRepo,
      assessmentResults: resultsRepo,
      skillCatalog: skillCatalogRepo,
      skillCategories: skillCategoriesRepo,
    })
  );
  app.use(
    '/api/assessments',
    createAssessmentsRouter({
      authMiddleware: authMw,
      resumes: resumesRepo,
      careerProfiles: careerProfilesRepo,
      careerActivities: careerActivitiesRepo,
      skillCategories: skillCategoriesRepo,
      skillCatalog: skillCatalogRepo,
      skillTopics: skillTopicsRepo,
      assessmentQuestions: assessmentQuestionsRepo,
      userSkillRequirements: requirementsRepo,
      assessmentAttempts: attemptsRepo,
      assessmentAttemptQuestions: attemptQuestionsRepo,
      assessmentResponses: responsesRepo,
      assessmentResults: resultsRepo,
      assessmentReadLimiter: noopLimiter,
      assessmentStartLimiter: noopLimiter,
      assessmentAnswerLimiter: noopLimiter,
      assessmentSubmitLimiter: noopLimiter,
    })
  );
  app.use(
    '/api/resume',
    createResumeRouter({
      authMiddleware: authMw,
      users: usersRepo,
      resumes: resumesRepo,
      resumeVersions: versionsRepo,
      careerProfiles: careerProfilesRepo,
      userSkillRequirements: requirementsRepo,
      skillCatalog: skillCatalogRepo,
    })
  );
  app.use('/api/subscribe', subscriberRouter);
  app.use('/api/storage', storageRouter);
  app.use(errorHandler);

  return {
    request: createRequestClient(app),
    usersRepo,
    resumesRepo,
    versionsRepo,
    careerProfilesRepo,
    requirementsList,
    attemptsMap,
    responsesList,
    resultsMap,
    setForceDuplicateCreateError(v) {
      forceDuplicateCreateError = v;
    },
    setForceAlreadySubmittedOnce(v) {
      forceAlreadySubmittedOnce = v;
    },
  };
}

test('Security: PUT /api/career/profile cannot forge onboardingCompletedAt or firstResumeUnlockedAt to bypass assessment gate, and preserves onboarding fields when omitted', async () => {
  const ctx = buildAuditTestHarness();
  const user = await ctx.usersRepo.create({
    name: 'Gate Tester',
    email: 'gate-bypass@example.com',
    password: await bcrypt.hash('SecretPass123!', 10),
  });
  const token = jwt.sign({ id: user.id, role: 'user', type: 'access' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const headers = { Authorization: `Bearer ${token}` };

  // 1. Forged gate timestamps rejected/stripped -> gate stays locked
  const forgeRes = await ctx.request('/api/career/profile', {
    method: 'PUT',
    headers,
    body: {
      headline: 'Staff Engineer',
      onboardingCompletedAt: '2026-01-01T00:00:00.000Z',
      firstResumeUnlockedAt: '2026-01-01T00:00:00.000Z',
    },
  });
  assert.equal(forgeRes.status, 200);
  assert.equal(forgeRes.body.profile.onboardingCompletedAt, null);
  assert.equal(forgeRes.body.profile.firstResumeUnlockedAt, null);

  const gateRes = await ctx.request('/api/assessments/gate', { headers });
  assert.equal(gateRes.status, 200);
  assert.equal(gateRes.body.gate.unlocked, true);
  assert.equal(gateRes.body.gate.onboardingCompleted, false);
  assert.equal(gateRes.body.gate.assessmentsComplete, false);

  const resumeAttempt = await ctx.request('/api/resume', {
    method: 'POST',
    headers,
    body: { title: 'Allowed Unassessed Draft Resume', payload: { basics: { fullName: 'Test' } } },
  });
  assert.equal(resumeAttempt.status, 201);

  // 2. Real onboarding sets careerObjective + educationLevel; partial PUT /career/profile preserves them
  const py = SKILL_CATALOG.find((s) => s.slug === 'python');
  const onb = await ctx.request('/api/assessments/onboarding', {
    method: 'PUT',
    headers,
    body: {
      educationLevel: 'bachelor',
      experienceLevel: 'mid',
      primaryTargetRole: 'Backend Engineer',
      targetRoles: ['Backend Engineer'],
      careerObjective: 'Scale reliable backend systems.',
      selectedSkillIds: [py.id],
    },
  });
  assert.equal(onb.status, 200);

  const partialSave = await ctx.request('/api/career/profile', {
    method: 'PUT',
    headers,
    body: { headline: 'Backend Developer', summary: 'Experienced Python and API engineer.' },
  });
  assert.equal(partialSave.status, 200);
  assert.equal(partialSave.body.profile.careerObjective, 'Scale reliable backend systems.');
  assert.equal(partialSave.body.profile.educationLevel, 'bachelor');
  assert.equal(partialSave.body.profile.primaryTargetRole, 'Backend Engineer');
  assert.ok(partialSave.body.profile.onboardingCompletedAt);
});

test('Assessment Security & Concurrency: blocks deleting in-progress skill (question farming) and preserves winner detailedReview on ALREADY_SUBMITTED race', async () => {
  const ctx = buildAuditTestHarness();
  const user = await ctx.usersRepo.create({
    name: 'Assess Sec',
    email: 'assess-sec@example.com',
  });
  const token = jwt.sign({ id: user.id, role: 'user', type: 'access' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const headers = { Authorization: `Bearer ${token}` };

  const py = SKILL_CATALOG.find((s) => s.slug === 'python');
  const react = SKILL_CATALOG.find((s) => s.slug === 'react');

  const onbRes = await ctx.request('/api/assessments/onboarding', {
    method: 'PUT',
    headers,
    body: {
      educationLevel: 'bachelor',
      experienceLevel: 'mid',
      primaryTargetRole: 'Full-Stack Developer',
      targetRoles: ['Full-Stack Developer'],
      careerObjective: 'Build resilient full-stack applications.',
      selectedSkillIds: [py.id, react.id],
    },
  });
  assert.equal(onbRes.status, 200);

  // Start Python attempt (status transitions to in_progress, attemptsCount is still 0)
  const startPy = await ctx.request(`/api/assessments/skills/${py.id}/start`, {
    method: 'POST',
    headers,
    body: { difficultyMode: 'comprehensive' },
  });
  assert.equal(startPy.status, 201);
  const attemptId = startPy.body.attempt.id;

  // Attacker attempts to delete active Python skill before submitting -> MUST be blocked with 409
  const delInProgress = await ctx.request(`/api/assessments/skills/${py.id}`, {
    method: 'DELETE',
    headers,
  });
  assert.equal(delInProgress.status, 409);
  assert.equal(delInProgress.body.error.code, 'ASSESSMENT_HISTORY_LOCKED');

  // Unstarted React skill CAN still be deleted cleanly
  const delPending = await ctx.request(`/api/assessments/skills/${react.id}`, {
    method: 'DELETE',
    headers,
  });
  assert.equal(delPending.status, 200);

  // Submit winner first using reference solutions
  const buildCorrectPayload = (full) => {
    if (
      full.questionType === 'mcq' ||
      full.questionType === 'scenario' ||
      (full.questionType === 'debugging' && full.evaluationConfig?.responseFormat === 'single_choice')
    ) {
      return { selectedOptionId: full.answerKey.correctOptionId };
    }
    if (full.questionType === 'multi_select') {
      return { selectedOptionIds: [...full.answerKey.correctOptionIds] };
    }
    if (
      full.evaluationConfig?.responseFormat === 'code' ||
      full.questionType === 'coding' ||
      full.questionType === 'debugging'
    ) {
      return { code: full.answerKey.referenceSolution };
    }
    return { text: full.answerKey.referenceAnswer };
  };

  const attemptQs = startPy.body.questions;
  const winnerAnswers = attemptQs.map((q) => {
    const full = ASSESSMENT_QUESTIONS.find((aq) => aq.id === q.questionId);
    return {
      questionId: q.questionId,
      answerPayload: buildCorrectPayload(full),
      timeSpentSeconds: 10,
    };
  });

  const winnerRes = await ctx.request(`/api/assessments/attempts/${attemptId}/submit`, {
    method: 'POST',
    headers,
    body: { answers: winnerAnswers },
  });
  assert.equal(winnerRes.status, 200);
  assert.equal(winnerRes.body.idempotent, false);
  assert.equal(winnerRes.body.result.scorePercent, 100);

  // Simulate concurrent loser hitting gradeAndSubmitAttempt where attempt hadn't flipped status when read,
  // but submitAtomic returns ALREADY_SUBMITTED -> MUST return committed winner review, NOT loser's empty answers!
  const attemptRow = ctx.attemptsMap.get(attemptId);
  attemptRow.status = 'in_progress';
  ctx.setForceAlreadySubmittedOnce(true);

  const loserRaceRes = await ctx.request(`/api/assessments/attempts/${attemptId}/submit`, {
    method: 'POST',
    headers,
    body: { answers: [] },
  });
  assert.equal(loserRaceRes.status, 200);
  assert.equal(loserRaceRes.body.idempotent, true);
  assert.equal(loserRaceRes.body.result.scorePercent, 100);
  assert.equal(loserRaceRes.body.detailedReview.length, attemptQs.length);
  assert.ok(loserRaceRes.body.detailedReview.every((item) => item.isCorrect === true));

  // Idempotent retry when attempt.status === 'submitted' also includes detailedReview
  attemptRow.status = 'submitted';
  const idempRes = await ctx.request(`/api/assessments/attempts/${attemptId}/submit`, {
    method: 'POST',
    headers,
    body: { answers: [] },
  });
  assert.equal(idempRes.status, 200);
  assert.equal(idempRes.body.idempotent, true);
  assert.equal(idempRes.body.detailedReview.length, attemptQs.length);
});

test('Resume Security & Search Pagination: cross-user versions 404 ownership and multi-page search match accuracy', async () => {
  const ctx = buildAuditTestHarness();
  const userA = await ctx.usersRepo.create({
    name: 'Alice',
    email: 'alice-resume@example.com',
    plan: 'PRO',
    subscriptionStatus: 'active',
  });
  const userB = await ctx.usersRepo.create({
    name: 'Bob',
    email: 'bob-resume@example.com',
    plan: 'PRO',
    subscriptionStatus: 'active',
  });
  await ctx.careerProfilesRepo.upsert(userA.id, {
    headline: 'Engineer',
    onboardingCompletedAt: new Date().toISOString(),
    firstResumeUnlockedAt: new Date().toISOString(),
  });

  const tokA = jwt.sign({ id: userA.id, role: 'user', type: 'access' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const tokB = jwt.sign({ id: userB.id, role: 'user', type: 'access' }, process.env.JWT_SECRET, { expiresIn: '1h' });

  const r1 = await ctx.resumesRepo.create({ userId: userA.id, title: 'Alpha Systems', payload: { basics: { fullName: 'Alice' } } });
  await ctx.resumesRepo.create({ userId: userA.id, title: 'Beta Product', payload: { basics: { fullName: 'Alice' } } });
  await ctx.resumesRepo.create({ userId: userA.id, title: 'Gamma Data', payload: { basics: { fullName: 'Alice' } } });
  await ctx.resumesRepo.create({ userId: userA.id, title: 'Alpha Cloud', payload: { basics: { fullName: 'Alice' } } });
  await ctx.versionsRepo.create({ resumeId: r1.id, userId: userA.id, label: 'v1', payload: r1.payload });

  // Search must find matches beyond page 1 when limit=2
  const searchRes = await ctx.request('/api/resume?page=1&limit=2&search=alpha', {
    headers: { Authorization: `Bearer ${tokA}` },
  });
  assert.equal(searchRes.status, 200);
  assert.equal(searchRes.body.pagination.total, 2);
  assert.deepEqual(
    searchRes.body.resumes.map((r) => r.title),
    ['Alpha Systems', 'Alpha Cloud']
  );

  // User B accessing User A's resume versions must receive 404 (never 200 [])
  const versionsDenied = await ctx.request(`/api/resume/${r1.id}/versions`, {
    headers: { Authorization: `Bearer ${tokB}` },
  });
  assert.equal(versionsDenied.status, 404);
  assert.equal(versionsDenied.body.error.code, 'NOT_FOUND');
});

test('AI Quota Concurrency: simultaneous burst at used = limit - 1 allows only 1 reservation and rejects others with 429', async () => {
  clearMemoryQuotaState();
  const user = { id: 'user-quota-race', plan: 'FREE', subscriptionStatus: 'inactive', role: 'user' };

  const slowUsageRepo = {
    async countTodayByUser() {
      await new Promise((r) => setTimeout(r, 15));
      return 9; // FREE limit is 10 -> only 1 slot left
    },
    async record() {},
  };

  const outcomes = await Promise.allSettled([
    reserveAiQuotaSlot(user, { usageRepo: slowUsageRepo }),
    reserveAiQuotaSlot(user, { usageRepo: slowUsageRepo }),
    reserveAiQuotaSlot(user, { usageRepo: slowUsageRepo }),
  ]);

  const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
  const rejected = outcomes.filter((o) => o.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 2);
  assert.equal(rejected[0].reason.statusCode, 429);
  assert.equal(rejected[1].reason.statusCode, 429);

  await fulfilled[0].value.release();
});

test('Auth & API Reliability: register 23505 race returns 400 USER_EXISTS, Google clears unverified password pre-hijack, subscriber returns standard error envelope, storage requires auth and rate-limits', async () => {
  const ctx = buildAuditTestHarness();

  // 1. Register DB unique violation race -> clean 400 USER_EXISTS (not 500)
  ctx.setForceDuplicateCreateError(true);
  const raceReg = await ctx.request('/api/auth/register', {
    method: 'POST',
    body: { name: 'Race User', email: 'race@example.com', password: 'Password123!' },
  });
  ctx.setForceDuplicateCreateError(false);
  assert.equal(raceReg.status, 400);
  assert.equal(raceReg.body.error.code, 'USER_EXISTS');

  // 2. Unverified pre-created password account logged into by true Google owner revokes old password
  const attackerPass = await bcrypt.hash('AttackerPass123!', 10);
  await ctx.usersRepo.create({
    name: 'Pre Squatted',
    email: 'victim@example.com',
    password: attackerPass,
    emailVerified: false,
    isVerified: false,
    refreshTokenHash: 'old-attacker-hash',
  });

  const googleRes = await ctx.request('/api/auth/google', {
    method: 'POST',
    body: { credential: 'victim-google-credential-token-12345' },
  });
  assert.equal(googleRes.status, 200);
  assert.equal(googleRes.body.user.hasPassword, false);

  const attackerLogin = await ctx.request('/api/auth/login', {
    method: 'POST',
    body: { email: 'victim@example.com', password: 'AttackerPass123!' },
  });
  assert.equal(attackerLogin.status, 401);

  // 3. Subscriber duplicate 409 returns standardized { ok: false, error: { code, message } }
  const origFindOne = subscribers.findOne;
  subscribers.findOne = async () => ({ email: 'dup@example.com', status: 'active' });
  try {
    const subRes = await ctx.request('/api/subscribe/subscribe', {
      method: 'POST',
      body: { email: 'dup@example.com' },
    });
    assert.equal(subRes.status, 409);
    assert.equal(subRes.body.ok, false);
    assert.equal(subRes.body.error.code, 'ALREADY_SUBSCRIBED');
    assert.equal(subRes.body.error.message, 'Email already subscribed');
  } finally {
    subscribers.findOne = origFindOne;
  }

  // 4. Storage upload rejects unauthenticated requests cleanly
  const unauthUpload = await ctx.request('/api/storage/avatar', { method: 'POST' });
  assert.equal(unauthUpload.status, 401);
  assert.equal(typeof uploadLimiter, 'function');
});

test('Deployment CORS & Email config: OPTIONS preflight, error responses, case-insensitive origins, and Resend placeholder detection work accurately', async () => {
  const prevEnv = {
    NODE_ENV: process.env.NODE_ENV,
    FRONTEND_URL: process.env.FRONTEND_URL,
    ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
  };

  try {
    // 1. Placeholder Resend key must not report email service as configured
    process.env.RESEND_API_KEY = 're_your_resend_api_key';
    assert.equal(isEmailConfigured(), false);

    // 2. Production CORS allows exact/mixed-case allowlisted origins, retains headers on errors, rejects unknown origins
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'https://resume-pro1.vercel.app';
    process.env.ALLOWED_ORIGINS = 'https://resume-pro1.vercel.app,http://localhost:5173';

    const app = express();
    app.use(
      cors({
        origin: (origin, callback) => {
          if (isOriginAllowed(origin)) return callback(null, true);
          return callback(new Error(`CORS policy blocked origin: ${origin}`));
        },
        credentials: true,
        exposedHeaders: ['Content-Disposition'],
      })
    );
    app.use(express.json());
    app.post('/api/auth/email-login-request', (req, res) => {
      if (!req.body?.email) {
        return res.status(422).json({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'Email required' } });
      }
      return res.json({ ok: true });
    });
    app.use(errorHandler);

    const request = createRequestClient(app);

    const optLocal = await request('/api/auth/email-login-request', {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,authorization',
      },
    });
    assert.equal(optLocal.status, 204);
    assert.equal(optLocal.headers['access-control-allow-origin'], 'http://localhost:5173');
    assert.equal(optLocal.headers['access-control-allow-credentials'], 'true');
    assert.match(optLocal.headers['access-control-allow-methods'], /POST/);
    assert.match(optLocal.headers['access-control-allow-headers'], /content-type,authorization/i);

    const optVercelMixed = await request('/api/auth/email-login-request', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://Resume-Pro1.vercel.app',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,authorization',
      },
    });
    assert.equal(optVercelMixed.status, 204);
    assert.equal(optVercelMixed.headers['access-control-allow-origin'], 'https://Resume-Pro1.vercel.app');

    // Error response retains CORS headers for approved origin
    const errRes = await request('/api/auth/email-login-request', {
      method: 'POST',
      headers: { Origin: 'https://resume-pro1.vercel.app' },
      body: {},
    });
    assert.equal(errRes.status, 422);
    assert.equal(errRes.headers['access-control-allow-origin'], 'https://resume-pro1.vercel.app');
    assert.equal(errRes.headers['access-control-allow-credentials'], 'true');

    // Unapproved origin rejected cleanly without Access-Control-Allow-Origin
    const blockedRes = await request('/api/auth/email-login-request', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(blockedRes.status, 403);
    assert.equal(blockedRes.body.error.code, 'CORS_BLOCKED');
    assert.equal(blockedRes.headers['access-control-allow-origin'], undefined);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
