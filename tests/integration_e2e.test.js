import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { v4 as uuidv4 } from 'uuid';

import errorHandler from '../middleware/errorHandler.js';
import { createAssessmentsRouter } from '../routes/assessments.js';
import { createResumeRouter } from '../routes/resume.js';
import { createCareerRouter } from '../routes/career.js';
import { createAiRouter } from '../routes/ai.js';
import {
  SKILL_CATEGORIES,
  SKILL_CATALOG,
  SKILL_TOPICS,
  ASSESSMENT_QUESTIONS,
} from '../data/assessmentCatalog/index.js';
import {
  generateSummary,
  improveContent,
  suggestSkills,
  analyzeATS,
  tailorResumeToJob,
  generateCoverLetter,
} from '../services/ai.service.js';
import { reserveAiQuotaSlot, getUserAiUsage } from '../services/aiQuota.service.js';
import { isActivePremium } from '../utils/premium.js';
import AppError from '../shared/errors/AppError.js';

function createStatefulMockPlatform() {
  const users = new Map();
  const careerProfiles = new Map();
  const requirements = [];
  const attempts = new Map();
  const attemptQuestions = [];
  const responses = [];
  const results = [];
  const resumes = new Map();
  const resumeVersions = [];
  const coverLetters = new Map();
  const documents = new Map();
  const folders = new Map();
  const applications = new Map();
  const interviews = new Map();
  const activities = [];
  const aiLogs = [];

  const catalogById = new Map(SKILL_CATALOG.map((s) => [s.id, { ...s, isActive: true }]));
  const categoriesById = new Map(SKILL_CATEGORIES.map((c) => [c.id, { ...c, isActive: true }]));
  const topicByKey = new Map(SKILL_TOPICS.map((t) => [`${t.skillSlug}:${t.slug}`, t]));
  const enrichedCatalog = SKILL_CATALOG.map((s) => ({
    ...s,
    isActive: true,
    topics: SKILL_TOPICS.filter((t) => t.skillId === s.id),
    categorySlug: categoriesById.get(s.categoryId)?.slug || '',
    categoryName: categoriesById.get(s.categoryId)?.name || '',
  }));
  const enrichedQuestions = ASSESSMENT_QUESTIONS.map((q) => ({
    ...q,
    topicId: topicByKey.get(`${q.skillSlug}:${q.topicSlug}`)?.id || q.topicId,
    topicName: topicByKey.get(`${q.skillSlug}:${q.topicSlug}`)?.name || q.topicSlug,
    isActive: true,
    reviewStatus: 'reviewed',
  }));

  const repos = {
    users: {
      async findById(id) {
        return users.get(id) || null;
      },
    },
    careerProfiles: {
      async findByUser(userId) {
        return careerProfiles.get(userId) || null;
      },
      async upsert(userId, data) {
        const existing = careerProfiles.get(userId) || {};
        const next = {
          id: existing.id || uuidv4(),
          userId,
          ...existing,
          ...data,
          updatedAt: new Date().toISOString(),
        };
        careerProfiles.set(userId, next);
        return next;
      },
      async upsertOnboarding(userId, data) {
        const existing = careerProfiles.get(userId) || {};
        const next = {
          id: existing.id || uuidv4(),
          userId,
          ...existing,
          ...data,
          discoveryStatus: 'completed',
          onboardingCompletedAt: existing.onboardingCompletedAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        careerProfiles.set(userId, next);
        return next;
      },
    },
    skillCategories: {
      async listActive() {
        return SKILL_CATEGORIES.map((c) => ({ ...c, isActive: true }));
      },
    },
    skillCatalog: {
      async listActive() {
        return enrichedCatalog;
      },
      async findById(id) {
        return enrichedCatalog.find((s) => s.id === id) || null;
      },
      async findByIds(ids = []) {
        const set = new Set(ids);
        return enrichedCatalog.filter((s) => set.has(s.id));
      },
    },
    skillTopics: {
      async listBySkill(skillId) {
        const sk = catalogById.get(skillId);
        return SKILL_TOPICS.filter((t) => t.skillSlug === sk?.slug);
      },
    },
    assessmentQuestions: {
      async listActiveReviewedBySkill(skillId) {
        return enrichedQuestions.filter((q) => q.skillId === skillId && q.reviewStatus === 'reviewed');
      },
      async findByIds(ids = []) {
        const set = new Set(ids);
        return enrichedQuestions.filter((q) => set.has(q.id));
      },
    },
    userSkillRequirements: {
      async listByUser(userId) {
        return requirements.filter((r) => r.userId === userId);
      },
      async findByUserAndSkill(userId, skillId) {
        return requirements.find((r) => r.userId === userId && r.skillId === skillId) || null;
      },
      async ensureSkillsForUser(userId, skills = [], opts = {}) {
        for (const s of skills) {
          const existing = requirements.find((r) => r.userId === userId && r.skillId === s.id);
          if (!existing) {
            requirements.push({
              id: uuidv4(),
              userId,
              skillId: s.id,
              isRequired: opts.isRequired ?? true,
              source: opts.source || 'catalog',
              targetDifficulty: opts.targetDifficulty || 'comprehensive',
              status: 'pending',
              bestScorePercent: null,
              latestScorePercent: null,
              proficiencyBand: null,
              attemptsCount: 0,
              passedAt: null,
              lastAttemptAt: null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            });
          }
        }
        return requirements.filter((r) => r.userId === userId);
      },
      async removePendingByUserAndSkill(userId, skillId) {
        const idx = requirements.findIndex(
          (r) => r.userId === userId && r.skillId === skillId && r.status === 'pending'
        );
        if (idx < 0) return false;
        requirements.splice(idx, 1);
        return true;
      },
    },
    assessmentAttempts: {
      async startAtomic({
        userId,
        requirementId,
        skillId,
        difficultyMode,
        assessmentVersion = 1,
        timeLimitSeconds = 900,
        cooldownMinutes = 0,
        questionIds = [],
      }) {
        const existingInProgress = Array.from(attempts.values()).find(
          (a) => a.userId === userId && a.skillId === skillId && a.status === 'in_progress'
        );
        if (existingInProgress) {
          return {
            attemptId: existingInProgress.id,
            resumed: true,
            conflictCode: null,
            retryAfterSeconds: 0,
          };
        }
        const reqRow = requirements.find((r) => r.id === requirementId);
        if (
          cooldownMinutes > 0 &&
          reqRow?.nextRetakeEligibleAt &&
          new Date(reqRow.nextRetakeEligibleAt).getTime() > Date.now()
        ) {
          const remainSec = Math.ceil(
            (new Date(reqRow.nextRetakeEligibleAt).getTime() - Date.now()) / 1000
          );
          return {
            attemptId: null,
            resumed: false,
            conflictCode: 'RETAKE_COOLDOWN',
            retryAfterSeconds: remainSec,
          };
        }
        const attemptNumber =
          Array.from(attempts.values()).filter((a) => a.userId === userId && a.skillId === skillId).length + 1;
        const id = uuidv4();
        const startedAt = new Date().toISOString();
        const expiresAt = new Date(Date.now() + Number(timeLimitSeconds || 900) * 1000).toISOString();
        const attempt = {
          id,
          userId,
          skillId,
          requirementId,
          attemptNumber,
          difficultyMode,
          assessmentVersion,
          status: 'in_progress',
          startedAt,
          expiresAt,
          timeLimitSeconds,
          questionCount: questionIds.length,
          currentQuestionIndex: 0,
        };
        attempts.set(id, attempt);
        questionIds.forEach((qid, idx) => {
          const fullQ = enrichedQuestions.find((fq) => fq.id === qid);
          attemptQuestions.push({
            id: uuidv4(),
            attemptId: id,
            userId,
            questionId: qid,
            questionOrder: idx + 1,
            displayOrder: idx,
            topicName: fullQ?.topicName || 'General',
            difficulty: fullQ?.difficulty,
            questionType: fullQ?.questionType,
            marks: fullQ?.scoringWeight || 1,
          });
        });
        return { attemptId: id, resumed: false, conflictCode: null, retryAfterSeconds: 0 };
      },
      async findByIdAndUser(id, userId) {
        const a = attempts.get(id);
        return a && a.userId === userId ? a : null;
      },
      async listRecentlySeenQuestionIds(userId, skillId) {
        const attIds = Array.from(attempts.values())
          .filter((a) => a.userId === userId && a.skillId === skillId)
          .map((a) => a.id);
        return attemptQuestions.filter((aq) => attIds.includes(aq.attemptId)).map((aq) => aq.questionId);
      },
      async listByUser(userId) {
        return Array.from(attempts.values()).filter((a) => a.userId === userId);
      },
    },
    assessmentAttemptQuestions: {
      async listByAttempt(attemptId) {
        return attemptQuestions
          .filter((aq) => aq.attemptId === attemptId)
          .sort((a, b) => a.displayOrder - b.displayOrder);
      },
    },
    assessmentResponses: {
      async listByAttempt(attemptId) {
        return responses.filter((r) => r.attemptId === attemptId);
      },
      async saveAnswersAtomic({ attemptId, userId, currentQuestionIndex, answers = [] }) {
        const att = attempts.get(attemptId);
        if (!att || att.userId !== userId || att.status !== 'in_progress') {
          return { statusCode: 'NOT_EDITABLE' };
        }
        att.currentQuestionIndex = currentQuestionIndex;
        for (const ans of answers) {
          const idx = responses.findIndex((r) => r.attemptId === attemptId && r.questionId === ans.questionId);
          const row = {
            id: idx >= 0 ? responses[idx].id : uuidv4(),
            attemptId,
            userId,
            questionId: ans.questionId,
            answerPayload: ans.answerPayload ?? ans,
            updatedAt: new Date().toISOString(),
          };
          if (idx >= 0) responses[idx] = row;
          else responses.push(row);
        }
        return { statusCode: 'SAVED', savedCount: answers.length };
      },
    },
    assessmentResults: {
      async submitAtomic({ attemptId, userId, evaluatedResponses, result, cooldownMinutes = 0 }) {
        const att = attempts.get(attemptId);
        if (!att || att.userId !== userId) return { statusCode: 'NOT_FOUND' };
        if (att.status === 'submitted') {
          const existing = results.find((r) => r.attemptId === attemptId);
          return { statusCode: 'ALREADY_SUBMITTED', result: existing };
        }
        att.status = 'submitted';
        att.submittedAt = new Date().toISOString();
        for (const ev of evaluatedResponses) {
          const idx = responses.findIndex((r) => r.attemptId === attemptId && r.questionId === ev.questionId);
          const row = {
            id: idx >= 0 ? responses[idx].id : uuidv4(),
            attemptId,
            userId,
            ...ev,
          };
          if (idx >= 0) responses[idx] = row;
          else responses.push(row);
        }
        const savedResult = {
          id: uuidv4(),
          attemptId,
          userId,
          skillId: att.skillId,
          ...result,
          createdAt: new Date().toISOString(),
        };
        results.push(savedResult);

        const reqRow = requirements.find((r) => r.userId === userId && r.skillId === att.skillId);
        if (reqRow) {
          reqRow.attemptsCount = (reqRow.attemptsCount || 0) + 1;
          reqRow.latestAttemptId = attemptId;
          reqRow.latestScorePercent = result.scorePercent;
          reqRow.latestProficiencyLevel = result.proficiencyLevel;
          reqRow.updatedAt = savedResult.createdAt;
          if (result.passed) {
            reqRow.status = 'completed';
            reqRow.bestAttemptId = reqRow.bestAttemptId || attemptId;
            reqRow.bestScorePercent = Math.max(reqRow.bestScorePercent || 0, result.scorePercent);
            reqRow.bestProficiencyLevel = result.proficiencyLevel;
            reqRow.completedAt = reqRow.completedAt || savedResult.createdAt;
            const prof = careerProfiles.get(userId);
            const allReqs = requirements.filter((r) => r.userId === userId && r.isRequired);
            if (prof && allReqs.every((r) => r.status === 'completed') && !prof.firstResumeUnlockedAt) {
              prof.firstResumeUnlockedAt = savedResult.createdAt;
            }
          } else {
            if (reqRow.status !== 'completed') reqRow.status = 'failed';
            if (cooldownMinutes > 0) {
              reqRow.nextRetakeEligibleAt = new Date(Date.now() + cooldownMinutes * 60_000).toISOString();
            }
          }
        }
        return {
          statusCode: 'SUBMITTED',
          resultId: savedResult.id,
          gateUnlocked: Boolean(careerProfiles.get(userId)?.firstResumeUnlockedAt),
        };
      },
      async findByAttemptAndUser(attemptId, userId) {
        return results.find((r) => r.attemptId === attemptId && r.userId === userId) || null;
      },
      async listByUser(userId) {
        return results.filter((r) => r.userId === userId);
      },
    },
    resumes: {
      async countByUserId(userId) {
        return Array.from(resumes.values()).filter((r) => r.userId === userId && !r.deletedAt).length;
      },
      async countTotalHistoryByUserId(userId) {
        return Array.from(resumes.values()).filter((r) => r.userId === userId).length;
      },
      async find({ userId } = {}, opts = {}) {
        return Array.from(resumes.values())
          .filter((r) => r.userId === userId && !r.deletedAt)
          .slice(0, opts.limit || 100);
      },
      async findOne({ id, userId } = {}) {
        const r = resumes.get(id);
        return r && r.userId === userId && !r.deletedAt ? r : null;
      },
      async findPublicBySlug(slug) {
        return Array.from(resumes.values()).find((r) => r.shareSlug === slug && r.isPublic && !r.deletedAt) || null;
      },
      async create(data) {
        const id = uuidv4();
        const now = new Date().toISOString();
        const row = {
          id,
          ...data,
          deletedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        resumes.set(id, row);
        return row;
      },
      async update(id, userId, patch) {
        const existing = resumes.get(id);
        if (!existing || existing.userId !== userId || existing.deletedAt) return null;
        const next = { ...existing, ...patch, updatedAt: new Date().toISOString() };
        resumes.set(id, next);
        return next;
      },
      async softDelete(id, userId) {
        const existing = resumes.get(id);
        if (!existing || existing.userId !== userId || existing.deletedAt) return null;
        existing.deletedAt = new Date().toISOString();
        return existing;
      },
    },
    resumeVersions: {
      async create(v) {
        const row = { id: uuidv4(), ...v, createdAt: new Date().toISOString() };
        resumeVersions.push(row);
        return row;
      },
      async listByResume(resumeId, userId) {
        return resumeVersions
          .filter((v) => v.resumeId === resumeId && v.userId === userId)
          .reverse();
      },
      async findById(versionId, resumeId, userId) {
        return (
          resumeVersions.find(
            (v) => v.id === versionId && v.resumeId === resumeId && v.userId === userId
          ) || null
        );
      },
    },
    coverLetters: {
      async findByUser(userId) {
        return Array.from(coverLetters.values()).filter((c) => c.userId === userId);
      },
    },
    careerDocuments: {
      async listByUser(userId) {
        return Array.from(documents.values()).filter((d) => d.userId === userId && !d.deletedAt);
      },
    },
    documentFolders: {
      async listByUser(userId) {
        return Array.from(folders.values()).filter((f) => f.userId === userId);
      },
    },
    jobApplications: {
      async listByUser(userId) {
        return Array.from(applications.values()).filter((a) => a.userId === userId);
      },
    },
    interviews: {
      async listByUser(userId) {
        return Array.from(interviews.values()).filter((i) => i.userId === userId);
      },
    },
    careerActivities: {
      async listRecent(userId, limit = 15) {
        return activities.filter((a) => a.userId === userId).slice(0, limit);
      },
      async record(entry) {
        activities.unshift({ id: uuidv4(), ...entry, createdAt: new Date().toISOString() });
      },
    },
    aiUsageLogs: {
      async countTodayByUser(userId) {
        return aiLogs.filter((l) => l.userId === userId).length;
      },
      async record(log) {
        const row = { id: uuidv4(), ...log, createdAt: new Date().toISOString() };
        aiLogs.push(row);
        return row;
      },
    },
  };

  const authMiddleware = (req, res, next) => {
    const userId = req.headers['x-test-user'];
    if (!userId || !users.has(userId)) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
    req.user = { id: userId, role: users.get(userId).role || 'user' };
    req.dbUser = users.get(userId);
    next();
  };

  const isPremiumMw = async (req, res, next) => {
    const user = users.get(req.user?.id);
    if (!user || !isActivePremium(user)) {
      return next(
        new AppError({
          statusCode: 403,
          code: 'PREMIUM_REQUIRED',
          message: 'Active Pro subscription required.',
          expose: true,
        })
      );
    }
    next();
  };

  const noopLimiter = (_req, _res, next) => next();
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.use(
    '/api/assessments',
    createAssessmentsRouter({
      ...repos,
      authMiddleware,
      assessmentReadLimiter: noopLimiter,
      assessmentStartLimiter: noopLimiter,
      assessmentAnswerLimiter: noopLimiter,
      assessmentSubmitLimiter: noopLimiter,
    })
  );
  app.use(
    '/api/resume',
    createResumeRouter({
      ...repos,
      authMiddleware,
      isPremium: isPremiumMw,
    })
  );
  app.use(
    '/api/career',
    createCareerRouter({
      ...repos,
      authMiddleware,
    })
  );
  app.use(
    '/api/ai',
    createAiRouter({
      ...repos,
      authMiddleware,
    })
  );
  app.use(errorHandler);

  async function request(urlPath, { method = 'GET', userId = null, body = undefined } = {}) {
    const rawBody = body !== undefined ? JSON.stringify(body) : '';
    const socket = new PassThrough();
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = urlPath;
    req.headers = {
      'content-type': 'application/json',
      ...(userId ? { 'x-test-user': userId } : {}),
      ...(rawBody ? { 'content-length': Buffer.byteLength(rawBody).toString() } : {}),
    };
    const res = new http.ServerResponse(req);
    const chunks = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    return new Promise((resolve, reject) => {
      res.write = (chunk, enc, cb) => {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc));
        return origWrite(chunk, enc, cb);
      };
      res.end = (chunk, enc, cb) => {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc));
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = text;
        try {
          parsed = text ? JSON.parse(text) : {};
        } catch {
          // keep text
        }
        resolve({ status: res.statusCode, body: parsed });
        return origEnd(chunk, enc, cb);
      };
      res.on('error', reject);
      app(req, res);
      if (rawBody) req.push(rawBody);
      req.push(null);
    });
  }

  return { users, resumes, careerProfiles, requirements, results, enrichedCatalog, enrichedQuestions, repos, request };
}

test('E2E User Journey: Gate -> Onboarding -> Assessment Pass -> Skill Addition -> Profile Separation -> ATS & JD Match -> Recommendations -> Cloud Save & Entitlements', async () => {
  const ctx = createStatefulMockPlatform();
  const freeUserId = uuidv4();
  const legacyUserId = uuidv4();
  const proUserId = uuidv4();

  ctx.users.set(freeUserId, {
    id: freeUserId,
    name: 'Asha Dev',
    email: 'asha@example.com',
    plan: 'free',
    subscriptionStatus: 'inactive',
    isPremium: false,
    role: 'user',
    status: 'active',
  });
  ctx.users.set(legacyUserId, {
    id: legacyUserId,
    name: 'Ravi Legacy',
    email: 'ravi@example.com',
    plan: 'free',
    subscriptionStatus: 'inactive',
    isPremium: false,
    role: 'user',
    status: 'active',
  });
  ctx.users.set(proUserId, {
    id: proUserId,
    name: 'Maya Pro',
    email: 'maya@example.com',
    plan: 'pro',
    subscriptionStatus: 'active',
    isPremium: true,
    role: 'user',
    status: 'active',
  });

  // Seed legacy user with an existing saved resume (zero assessments)
  const legacyResume = await ctx.repos.resumes.create({
    userId: legacyUserId,
    title: 'Legacy Backend CV',
    templateId: 'ats',
    payload: { basics: { fullName: 'Ravi Legacy', email: 'ravi@example.com' }, skills: [{ category: 'Core', items: ['Go'] }] },
    atsScore: 62,
  });

  // 1. Legacy existing user retains full access to view, update, and create without lock
  const legacyGate = await ctx.request('/api/resume/gate', { userId: legacyUserId });
  assert.equal(legacyGate.status, 200);
  assert.equal(legacyGate.body.gate.unlocked, true);
  assert.equal(legacyGate.body.gate.reason, 'EXISTING_RESUME_OWNER');

  const legacyEdit = await ctx.request(`/api/resume/${legacyResume.id}`, {
    method: 'PUT',
    userId: legacyUserId,
    body: {
      title: 'Legacy Backend CV Updated',
      templateId: 'ats',
      payload: {
        schemaVersion: 2,
        basics: { fullName: 'Ravi Legacy', email: 'ravi@example.com' },
        summary: { content: 'Experienced systems developer maintaining distributed Go APIs.' },
        skills: [{ category: 'Core', items: ['Go', 'Docker'] }],
      },
    },
  });
  assert.equal(legacyEdit.status, 200);
  assert.equal(legacyEdit.body.resume.title, 'Legacy Backend CV Updated');

  // 2. New user is NOT blocked from creating resumes by backend gate before onboarding/assessments
  const gateBefore = await ctx.request('/api/resume/gate', { userId: freeUserId });
  assert.equal(gateBefore.status, 200);
  assert.equal(gateBefore.body.gate.unlocked, true);
  assert.equal(gateBefore.body.gate.assessmentsComplete, false);

  const earlyAllowed = await ctx.request('/api/resume', {
    method: 'POST',
    userId: proUserId,
    body: {
      title: 'Early Unblocked Draft Resume',
      templateId: 'ats',
      payload: { basics: { fullName: 'Maya Early' } },
    },
  });
  assert.equal(earlyAllowed.status, 201);

  const pythonSkill = ctx.enrichedCatalog.find((s) => s.slug === 'python');
  const sqlSkill = ctx.enrichedCatalog.find((s) => s.slug === 'sql');
  const reactSkill = ctx.enrichedCatalog.find((s) => s.slug === 'react');
  assert.ok(pythonSkill && sqlSkill && reactSkill);

  // 3. Complete Career Onboarding with Python & SQL selected
  const onboardRes = await ctx.request('/api/assessments/onboarding', {
    method: 'PUT',
    userId: freeUserId,
    body: {
      careerObjective: 'Build reliable backend APIs and data pipelines using Python and SQL.',
      primaryTargetRole: 'Backend Engineer',
      targetRoles: ['Backend Engineer', 'Data Engineer'],
      educationLevel: 'bachelor',
      experienceLevel: 'mid',
      selectedSkillIds: [pythonSkill.id, sqlSkill.id],
      preferredDifficulty: 'comprehensive',
    },
  });
  assert.equal(onboardRes.status, 200);
  assert.equal(onboardRes.body.gate.unlocked, true);
  assert.equal(onboardRes.body.gate.assessmentsComplete, false);
  assert.equal(onboardRes.body.gate.requiredTotal, 2);

  // Resume creation still works while onboarding assessments are pending!
  const unblockedPending = await ctx.request('/api/resume/gate', { userId: freeUserId });
  assert.equal(unblockedPending.status, 200);
  assert.equal(unblockedPending.body.gate.pendingSkills.length, 2);

  // 4. Fail Python once first (verifies weak topics + assessmentsComplete stays false), then retake & pass Python + SQL
  const startPyFail = await ctx.request(`/api/assessments/skills/${pythonSkill.id}/start`, {
    method: 'POST',
    userId: freeUserId,
    body: { difficultyMode: 'beginner' },
  });
  assert.equal(startPyFail.status, 201);
  const submitPyFail = await ctx.request(`/api/assessments/attempts/${startPyFail.body.attempt.id}/submit`, {
    method: 'POST',
    userId: freeUserId,
    body: { answers: [] },
  });
  assert.equal(submitPyFail.status, 200);
  assert.equal(submitPyFail.body.result.passed, false);
  assert.equal(submitPyFail.body.gate.assessmentsComplete, false);

  // Retake and pass Python with correct reference answers
  const reqPy = ctx.requirements.find((r) => r.userId === freeUserId && r.skillId === pythonSkill.id);
  reqPy.nextRetakeEligibleAt = new Date(Date.now() - 1000).toISOString();

  const startPyPass = await ctx.request(`/api/assessments/skills/${pythonSkill.id}/retake`, {
    method: 'POST',
    userId: freeUserId,
    body: { difficultyMode: 'comprehensive' },
  });
  assert.equal(startPyPass.status, 201);
  const buildAnswerPayload = (questionId) => {
    const q = ctx.enrichedQuestions.find((fq) => fq.id === questionId);
    if (
      q.questionType === 'mcq' ||
      q.questionType === 'scenario' ||
      (q.questionType === 'debugging' && q.evaluationConfig?.responseFormat === 'single_choice')
    ) {
      return { selectedOptionId: q.answerKey.correctOptionId };
    }
    if (q.questionType === 'multi_select') {
      return { selectedOptionIds: [...q.answerKey.correctOptionIds] };
    }
    if (q.evaluationConfig?.responseFormat === 'code' || q.questionType === 'coding' || q.questionType === 'debugging') {
      return { code: q.answerKey.referenceSolution };
    }
    return { text: q.answerKey.referenceAnswer };
  };

  const pyCorrectAnswers = startPyPass.body.questions.map((q) => ({
    questionId: q.questionId,
    answerPayload: buildAnswerPayload(q.questionId),
  }));
  const submitPyPass = await ctx.request(`/api/assessments/attempts/${startPyPass.body.attempt.id}/submit`, {
    method: 'POST',
    userId: freeUserId,
    body: { answers: pyCorrectAnswers },
  });
  assert.equal(submitPyPass.status, 200);
  assert.equal(submitPyPass.body.result.passed, true);
  // SQL is still pending, so assessmentsComplete stays false
  assert.equal(submitPyPass.body.gate.assessmentsComplete, false);

  // Start & pass SQL
  const startSqlPass = await ctx.request(`/api/assessments/skills/${sqlSkill.id}/start`, {
    method: 'POST',
    userId: freeUserId,
    body: { difficultyMode: 'comprehensive' },
  });
  assert.equal(startSqlPass.status, 201);
  const sqlCorrectAnswers = startSqlPass.body.questions.map((q) => ({
    questionId: q.questionId,
    answerPayload: buildAnswerPayload(q.questionId),
  }));
  const submitSqlPass = await ctx.request(`/api/assessments/attempts/${startSqlPass.body.attempt.id}/submit`, {
    method: 'POST',
    userId: freeUserId,
    body: { answers: sqlCorrectAnswers },
  });
  assert.equal(submitSqlPass.status, 200);
  assert.equal(submitSqlPass.body.result.passed, true);
  assert.equal(submitSqlPass.body.gate.assessmentsComplete, true);

  // 5. Add a NEW skill (React) -> MUST stay pending (NOT marked assessed until passed!)
  const addReactRes = await ctx.request('/api/assessments/skills', {
    method: 'POST',
    userId: freeUserId,
    body: { skillIds: [reactSkill.id], syncToCareerProfile: true },
  });
  assert.equal(addReactRes.status, 201);
  const reactReq = addReactRes.body.requirements.find((r) => r.skillId === reactSkill.id);
  assert.equal(reactReq.status, 'pending');
  assert.equal(addReactRes.body.gate.pendingSkills.some((s) => s.skillId === reactSkill.id), true);

  // 6. Save unified Career Profile with entered experience, project, certification, objective & self-reported Figma
  const saveProfileRes = await ctx.request('/api/career/profile', {
    method: 'PUT',
    userId: freeUserId,
    body: {
      headline: 'Backend Software Engineer',
      summary: 'Built REST APIs and PostgreSQL data pipelines with automated testing.',
      careerObjective: 'Scale distributed Python APIs and reliable SQL storage layers.',
      primaryTargetRole: 'Backend Engineer',
      educationLevel: 'bachelor',
      experienceLevel: 'mid',
      phone: '+91 98765 00000',
      location: 'Bengaluru, India',
      github: 'https://github.com/asha-dev',
      targetRoles: ['Backend Engineer', 'Data Engineer'],
      workMode: 'hybrid',
      experience: [
        {
          role: 'Software Engineer',
          company: 'DataForge Labs',
          startDate: 'Jan 2024',
          current: true,
          summary: 'Engineered Python microservices and PostgreSQL query optimization.',
          bullets: [
            'Reduced API p95 latency by 38% across high-volume Python FastAPI endpoints.',
            'Automated Docker CI/CD pipelines cutting release cycle duration by 45%.',
          ],
        },
      ],
      education: [{ degree: 'B.Tech', fieldOfStudy: 'Computer Science', institution: 'VIT', endDate: '2023' }],
      projects: [
        {
          name: 'QueryPulse Profiler',
          techStack: ['Python', 'PostgreSQL', 'Redis'],
          description: 'CLI and dashboard analyzing slow PostgreSQL query plans.',
          bullets: ['Identified missing composite indexes cutting report latency by 60%.'],
        },
      ],
      certifications: [{ name: 'AWS Cloud Practitioner', issuer: 'AWS', credentialId: 'AWS-CP-1024' }],
      skills: [{ category: 'User Added', items: ['Figma', 'Python'] }],
    },
  });
  assert.equal(saveProfileRes.status, 200);
  assert.equal(saveProfileRes.body.profile.careerObjective, 'Scale distributed Python APIs and reliable SQL storage layers.');
  // Verify user-entered vs assessed vs project/experience evidence are strictly separated
  const getProfileRes = await ctx.request('/api/career/profile', { userId: freeUserId });
  assert.equal(getProfileRes.status, 200);
  const ev = getProfileRes.body.skillEvidence;
  assert.equal(ev.assessed.some((s) => s.name === 'Python' && s.isAssessed === true), true);
  assert.equal(ev.assessed.some((s) => s.name === 'SQL' && s.isAssessed === true), true);
  assert.equal(ev.pendingAssessment.some((s) => s.name === 'React'), true);
  assert.equal(ev.assessed.some((s) => s.name === 'Figma'), false);
  assert.equal(ev.selfReported.some((s) => s.name === 'Figma'), true);
  assert.equal(ev.projectSupported.some((s) => s.name === 'Redis'), true);
  assert.equal(ev.experienceSupported.some((s) => s.name === 'Docker'), true);
  // Passing SQL assessment must NEVER invent fake experience entry mentioning SQL
  assert.equal(getProfileRes.body.profile.experience.length, 1);

  // 7. Create first resume (note SQL assessed in profile is intentionally omitted from resume skills to test recommendation/JD gap)
  const createResumeRes = await ctx.request('/api/resume', {
    method: 'POST',
    userId: freeUserId,
    body: {
      title: 'Backend Engineer CV',
      templateId: 'ats',
      payload: {
        schemaVersion: 2,
        basics: {
          fullName: 'Asha Dev',
          email: 'asha@example.com',
          phone: '+91 98765 00000',
          github: 'https://github.com/asha-dev',
          headline: 'Backend Software Engineer',
        },
        summary: {
          content: 'Backend engineer specializing in resilient Python APIs, Redis caching, and automated delivery pipelines.',
        },
        experience: saveProfileRes.body.profile.experience,
        education: saveProfileRes.body.profile.education,
        projects: saveProfileRes.body.profile.projects,
        certifications: saveProfileRes.body.profile.certifications,
        skills: [{ category: 'Backend', items: ['Python', 'Docker', 'Redis'] }],
        meta: {
          design: { templateId: 'ats', pageSize: 'A4' },
        },
      },
    },
  });
  assert.equal(createResumeRes.status, 201);
  const createdResume = createResumeRes.body.resume;

  // 8. Run Deterministic ATS & Job Description Matching
  const jdText = `
    We are hiring a Backend Engineer with Python, SQL, PostgreSQL, Docker, and Kubernetes.
    Must have experience optimizing REST APIs and relational database queries.
  `;
  const atsRes = await ctx.request('/api/ai/analyze', {
    method: 'POST',
    userId: freeUserId,
    body: {
      section: 'ats',
      data: createdResume.payload,
      jobDescription: jdText,
    },
  });
  assert.equal(atsRes.status, 200);
  const diag = atsRes.body.diagnostic;
  assert.ok(diag.atsScore > 0 && diag.atsScore <= 100);
  assert.ok(diag.sectionCompletenessScore > 0);
  assert.ok(diag.formattingScore >= 80);
  assert.ok(diag.keywordCoverage.totalCount >= 4);
  assert.ok(diag.relevantExperience.length >= 1);
  assert.ok(diag.relevantProjects.length >= 1);
  // SQL is missing from resume text, but user PASSED SQL assessment -> flagged for review!
  assert.equal(
    diag.assessedNotOnResumeMatches.some((m) => m.skillName === 'SQL'),
    true,
    'Assessed SQL not on resume should surface in assessedNotOnResumeMatches'
  );
  assert.match(diag.disclaimer, /do not guarantee/i);

  const matchRes = await ctx.request('/api/career/assistance/match', {
    method: 'POST',
    userId: freeUserId,
    body: { jobDescription: jdText, targetRole: 'Backend Engineer' },
  });
  assert.equal(matchRes.status, 200);
  assert.equal(matchRes.body.recommendedResume.resumeId, createdResume.id);
  assert.ok(matchRes.body.recommendedResume.relevantProjects.length >= 1);
  assert.ok(matchRes.body.recommendedResume.relevantExperience.length >= 1);
  assert.ok(matchRes.body.recommendedResume.assessedNotOnResumeMatches.some((m) => m.skillName === 'SQL'));
  assert.match(matchRes.body.disclaimer, /no qualifications or hiring outcomes/i);

  // 9. Career Recommendations on /api/career/dashboard & /api/assessments/dashboard
  const careerDash = await ctx.request('/api/career/dashboard', { userId: freeUserId });
  assert.equal(careerDash.status, 200);
  assert.equal(careerDash.body.stats.assessedSkillsCount, 2);
  assert.equal(careerDash.body.stats.pendingAssessmentsCount, 1);
  assert.ok(careerDash.body.recommendations.some((r) => r.category === 'skills_to_improve'));
  assert.ok(careerDash.body.recommendations.some((r) => r.category === 'resume_improvements'));

  const skillsDash = await ctx.request('/api/assessments/dashboard', { userId: freeUserId });
  assert.equal(skillsDash.status, 200);
  assert.ok(skillsDash.body.recommendations.length >= 1);

  // 10. Subscription & Usage Enforcement (Free limit = 3 resumes + no version history; Pro = unlimited + versions)
  await ctx.request('/api/resume', {
    method: 'POST',
    userId: freeUserId,
    body: { title: 'Resume 2', templateId: 'ats', payload: createdResume.payload },
  });
  await ctx.request('/api/resume', {
    method: 'POST',
    userId: freeUserId,
    body: { title: 'Resume 3', templateId: 'ats', payload: createdResume.payload },
  });
  const fourthBlocked = await ctx.request('/api/resume', {
    method: 'POST',
    userId: freeUserId,
    body: { title: 'Resume 4 Blocked', templateId: 'ats', payload: createdResume.payload },
  });
  assert.equal(fourthBlocked.status, 403);
  assert.equal(fourthBlocked.body.error.code, 'RESUME_LIMIT_REACHED');

  const freeVersionBlocked = await ctx.request(`/api/resume/${createdResume.id}/versions`, {
    userId: freeUserId,
  });
  assert.equal(freeVersionBlocked.status, 403);
  assert.equal(freeVersionBlocked.body.error.code, 'PREMIUM_REQUIRED');

  // Verify AI usage quota tracking (10/day Free vs 150/day Pro)
  const freeUsage = await getUserAiUsage(ctx.users.get(freeUserId), { usageRepo: ctx.repos.aiUsageLogs });
  assert.equal(freeUsage.limit, 10);
  const proUsage = await getUserAiUsage(ctx.users.get(proUserId), { usageRepo: ctx.repos.aiUsageLogs });
  assert.equal(proUsage.limit, 150);
  const slot = await reserveAiQuotaSlot(ctx.users.get(freeUserId), { usageRepo: ctx.repos.aiUsageLogs });
  await slot.commit({ endpoint: 'summary', model: 'gpt-4o-mini', promptTokens: 100, completionTokens: 50 });
  const afterCommit = await getUserAiUsage(ctx.users.get(freeUserId), { usageRepo: ctx.repos.aiUsageLogs });
  assert.equal(afterCommit.used, 1);
  assert.equal(afterCommit.remaining, 9);

  // Pro user creates resume, updates it cleanly creating versions, and restores cleanly
  await ctx.repos.careerProfiles.upsertOnboarding(proUserId, {
    onboardingCompletedAt: new Date().toISOString(),
    firstResumeUnlockedAt: new Date().toISOString(),
  });
  await ctx.repos.userSkillRequirements.ensureSkillsForUser(proUserId, [pythonSkill], { isRequired: true });
  ctx.requirements.find((r) => r.userId === proUserId).status = 'completed';

  const proRes1 = await ctx.request('/api/resume', {
    method: 'POST',
    userId: proUserId,
    body: { title: 'Pro Master CV', templateId: 'luxury', payload: createdResume.payload },
  });
  assert.equal(proRes1.status, 201);
  const proVersions = await ctx.request(`/api/resume/${proRes1.body.resume.id}/versions`, {
    userId: proUserId,
  });
  assert.equal(proVersions.status, 200);
  assert.ok(proVersions.body.versions.length >= 1);
});

test('AI Services inject verified Career Profile + Assessment context with strict non-fabrication prompts', async () => {
  const capturedPrompts = [];
  const makeChatRunner = (jsonReply) => async (messages, context) => {
    capturedPrompts.push({ prompt: messages[0].content, context });
    return {
      content: JSON.stringify(jsonReply),
      model: 'gpt-4o-mini',
      usage: { promptTokens: 50, completionTokens: 40 },
    };
  };

  const sampleResume = {
    schemaVersion: 2,
    basics: { fullName: 'Asha Dev', email: 'asha@example.com', headline: 'Backend Engineer' },
    summary: { content: 'Builds Python microservices and relational storage.' },
    experience: [
      {
        role: 'Backend Engineer',
        company: 'FinScale',
        bullets: ['Built REST APIs serving 20k requests per minute.'],
      },
    ],
    projects: [{ name: 'QueryPulse', techStack: ['Python', 'PostgreSQL'], description: 'Query analyzer' }],
    education: [{ degree: 'B.Tech', institution: 'VIT', endDate: '2023' }],
    certifications: [{ name: 'AWS CP', issuer: 'AWS', credentialId: 'ID-123' }],
    skills: [{ category: 'Core', items: ['Python'] }],
  };

  const skillEvidence = {
    assessed: [{ name: 'SQL', bestScorePercent: 92, proficiencyBand: 'advanced' }],
    pendingAssessment: [{ name: 'React' }],
    projectSupported: [{ name: 'PostgreSQL' }],
    experienceSupported: [{ name: 'REST APIs' }],
  };

  const summaryRes = await generateSummary(
    { ...sampleResume, careerObjective: 'Architect resilient payment pipelines.', skillEvidence },
    {
      chatRunner: makeChatRunner({
        summary: 'Backend Engineer experienced in building REST APIs with verified SQL proficiency.',
        rationale: 'Highlights backend API work while keeping assessed SQL distinct from work roles.',
      }),
    }
  );
  assert.ok(summaryRes.content.includes('Backend Engineer'));
  assert.match(capturedPrompts[0].prompt, /NEVER invent/i);
  assert.match(capturedPrompts[0].prompt, /DO NOT equate with paid work experience/i);
  assert.match(capturedPrompts[0].prompt, /SQL \(92%, advanced\)/);

  const improveRes = await improveContent('Built REST APIs for checkout.', 'experience', {}, {
    mode: 'impact',
    chatRunner: makeChatRunner({
      improved: 'Engineered resilient REST APIs powering checkout workflows.',
      explanation: 'Stronger action verb without fabricating numbers.',
      changes: ['Replaced Built with Engineered'],
    }),
  });
  assert.match(improveRes.content, /Engineered/);
  assert.match(capturedPrompts[1].prompt, /NEVER fabricate/i);

  const suggestRes = await suggestSkills(sampleResume, {
    targetRole: 'Backend Engineer',
    jobDescription: 'Seeking Python, SQL, and Docker expertise.',
    skillEvidence,
    chatRunner: makeChatRunner({
      groups: [{ category: 'Verified & Assessed', skills: [{ name: 'SQL', reason: 'Verified via Skill Assessment (92%)' }] }],
      note: 'SQL is verified in assessments and ready to include if relevant.',
    }),
  });
  assert.equal(suggestRes.groups[0].skills[0].name, 'SQL');
  assert.match(capturedPrompts[2].prompt, /SQL \(92%\)/);

  const atsAi = await analyzeATS(sampleResume, 'Looking for Python, SQL, Docker', {
    skillEvidence,
    chatRunner: makeChatRunner({
      atsScore: 78,
      readabilityScore: 80,
      matchedKeywords: ['Python'],
      missingKeywords: ['SQL', 'Docker'],
      formattingIssues: [],
      suggestions: [{ priority: 'medium', title: 'Add SQL', reason: 'Verified in assessments', action: 'Add SQL under Skills' }],
      scoreExplanation: 'Grounded ATS blend.',
    }),
  });
  assert.ok(atsAi.atsScore > 0);
  assert.ok(atsAi.assessedNotOnResumeMatches.some((m) => m.skillName === 'SQL'));
  assert.match(atsAi.disclaimer, /do not guarantee/i);

  const tailorRes = await tailorResumeToJob(sampleResume, 'Need Python, SQL, and Docker for backend APIs.', {
    targetRole: 'Backend Engineer',
    skillEvidence,
    chatRunner: makeChatRunner({
      roleSummary: { detectedTitle: 'Backend Engineer', seniority: 'Mid', keyRequirements: ['Python APIs'], coreSkills: ['Python', 'SQL'] },
      matchedStrengths: { matchingSkills: ['Python'], relevantExperience: ['Backend Engineer at FinScale'], alignmentNotes: 'Strong API match.' },
      missingKeywords: ['SQL', 'Docker'],
      suggestedChanges: [],
    }),
  });
  assert.ok(tailorRes.assessedNotOnResumeMatches.some((m) => m.skillName === 'SQL'));
  assert.ok(tailorRes.relevantProjects.some((p) => p.name === 'QueryPulse'));

  const coverRes = await generateCoverLetter(sampleResume, {
    targetRole: 'Backend Engineer',
    companyName: 'Stripe',
    skillEvidence,
    chatRunner: makeChatRunner({
      subject: 'Application for Backend Engineer — Asha Dev',
      greeting: 'Dear Hiring Team,',
      body: 'As a Backend Engineer experienced in building resilient Python REST APIs serving 20k requests per minute at FinScale and creating the QueryPulse PostgreSQL analyzer, I am eager to contribute to Stripe engineering.',
      signOff: 'Sincerely,\nAsha Dev',
      highlightsUsed: ['Built REST APIs serving 20k requests per minute'],
    }),
  });
  assert.match(coverRes.subject, /Backend Engineer/);
});
