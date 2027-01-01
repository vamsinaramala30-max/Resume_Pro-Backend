import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { v4 as uuidv4 } from 'uuid';

import errorHandler from '../middleware/errorHandler.js';
import AppError from '../shared/errors/AppError.js';
import {
  SKILL_CATEGORIES,
  SKILL_CATALOG,
  SKILL_TOPICS,
  ASSESSMENT_QUESTIONS,
} from '../data/assessmentCatalog/index.js';
import {
  resolveProficiencyLevel,
  evaluateQuestionResponse,
  sanitizeQuestionForCandidate,
  scoreAssessmentAttempt,
} from '../services/assessmentScoring.service.js';
import { evaluateFirstResumeGate } from '../services/assessmentGate.service.js';
import {
  selectQuestionsForAttempt,
  mergeSelectedSkillsIntoCareerProfile,
} from '../services/assessment.service.js';
import { createAssessmentsRouter } from '../routes/assessments.js';
import { createResumeRouter } from '../routes/resume.js';

function createRequestClient(app) {
  return async function request(method, path, { body = undefined, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const socket = new PassThrough();
      const req = new http.IncomingMessage(socket);
      req.method = method;
      req.url = path;
      req.headers = {
        'content-type': 'application/json',
        ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
      };

      const res = new http.ServerResponse(req);
      const chunks = [];
      res.write = (chunk, encoding, callback) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
        if (typeof callback === 'function') callback();
        return true;
      };
      res.end = (chunk, encoding, callback) => {
        if (chunk) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
        }
        if (typeof callback === 'function') callback();
        res.finished = true;
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          parsed = raw;
        }
        resolve({ status: res.statusCode, body: parsed, raw });
      };
      res.on('error', reject);

      if (body !== undefined) {
        const serialized = typeof body === 'string' ? body : JSON.stringify(body);
        req.headers['content-length'] = String(Buffer.byteLength(serialized));
        process.nextTick(() => {
          req.push(serialized);
          req.push(null);
        });
      } else {
        process.nextTick(() => {
          req.push(null);
        });
      }

      app.handle(req, res, (err) => {
        if (err) reject(err);
      });
    });
  };
}

function clone(val) {
  return JSON.parse(JSON.stringify(val));
}

function createInMemoryAssessmentStore() {
  const categories = clone(SKILL_CATEGORIES);
  const skills = clone(SKILL_CATALOG).map((s) => ({
    ...s,
    topics: clone(SKILL_TOPICS.filter((t) => t.skillId === s.id)),
  }));
  const topics = clone(SKILL_TOPICS);
  const questions = clone(ASSESSMENT_QUESTIONS);

  const users = new Map([
    ['user-new-1', { id: 'user-new-1', email: 'newuser@example.com', name: 'New Candidate', role: 'user', plan: 'free', isPremium: false }],
    ['user-new-pro', { id: 'user-new-pro', email: 'newpro@example.com', name: 'New Pro Candidate', role: 'user', plan: 'pro', isPremium: true }],
    ['user-other-2', { id: 'user-other-2', email: 'other@example.com', name: 'Other User', role: 'user', plan: 'free', isPremium: false }],
    ['user-legacy-3', { id: 'user-legacy-3', email: 'legacy@example.com', name: 'Legacy User', role: 'user', plan: 'free', isPremium: false }],
    ['user-admin-9', { id: 'user-admin-9', email: 'admin@example.com', name: 'Platform Admin', role: 'admin', plan: 'pro', isPremium: true }],
  ]);

  const careerProfiles = new Map();
  const requirements = new Map();
  const attempts = new Map();
  const attemptQuestions = new Map();
  const responses = new Map();
  const results = new Map();
  const activities = [];

  const legacyResumeId = '11111111-1111-4111-8111-111111111111';
  const resumes = new Map([
    [
      legacyResumeId,
      {
        id: legacyResumeId,
        userId: 'user-legacy-3',
        title: 'Existing Production Resume',
        templateId: 'classic',
        payload: { personal: { fullName: 'Legacy User', email: 'legacy@example.com' } },
        isPremium: false,
        isMaster: false,
        atsScore: 80,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
  ]);

  const noopLimiter = (_req, _res, next) => next();

  const authMiddleware = (req, _res, next) => {
    const uid = req.headers['x-test-user-id'];
    const u = uid ? users.get(uid) : null;
    if (!u) {
      return next(new AppError({ statusCode: 401, code: 'UNAUTHORIZED', message: 'Missing test user header', expose: true }));
    }
    req.user = u;
    return next();
  };

  const adminMiddleware = (req, _res, next) => {
    if (req.user?.role !== 'admin') {
      return next(new AppError({ statusCode: 403, code: 'FORBIDDEN', message: 'Admin privileges required', expose: true }));
    }
    return next();
  };

  const repos = {
    users: {
      async findById(id) {
        return users.get(id) || null;
      },
    },
    resumes: {
      async countByUserId(userId) {
        return Array.from(resumes.values()).filter((r) => r.userId === userId).length;
      },
      async countTotalHistoryByUserId(userId) {
        return Array.from(resumes.values()).filter((r) => r.userId === userId).length;
      },
      async find({ userId } = {}) {
        return Array.from(resumes.values()).filter((r) => !userId || r.userId === userId);
      },
      async findOne({ id, userId } = {}) {
        const found = resumes.get(id);
        return found && (!userId || found.userId === userId) ? found : null;
      },
      async findAllByUserId(userId) {
        return Array.from(resumes.values()).filter((r) => r.userId === userId);
      },
      async findByIdAndUserId(id, userId) {
        const found = resumes.get(id);
        return found && found.userId === userId ? found : null;
      },
      async create(input) {
        const now = new Date().toISOString();
        const row = {
          id: uuidv4(),
          userId: input.userId,
          title: input.title || 'Untitled Resume',
          templateId: input.templateId || 'classic',
          payload: clone(input.payload || {}),
          isPremium: Boolean(input.premium ?? input.isPremium),
          isMaster: Boolean(input.isMaster),
          atsScore: input.atsScore || 75,
          createdAt: now,
          updatedAt: now,
        };
        resumes.set(row.id, row);
        return row;
      },
    },
    resumeVersions: {
      async create() {
        return { id: uuidv4() };
      },
    },
    careerProfiles: {
      async findByUser(userId) {
        return careerProfiles.get(userId) || null;
      },
      async upsert(userId, data) {
        const prev = careerProfiles.get(userId) || { userId };
        const next = { ...prev, ...clone(data), userId, updatedAt: new Date().toISOString() };
        careerProfiles.set(userId, next);
        return next;
      },
      async upsertOnboarding(userId, payload) {
        const prev = careerProfiles.get(userId) || { userId };
        const now = new Date().toISOString();
        const next = {
          ...prev,
          userId,
          careerObjective: payload.careerObjective,
          summary: prev.summary || payload.careerObjective,
          primaryTargetRole: payload.primaryTargetRole,
          headline: prev.headline || payload.primaryTargetRole,
          targetRoles: payload.targetRoles,
          educationLevel: payload.educationLevel,
          experienceLevel: payload.experienceLevel,
          yearsExperience: payload.yearsExperience,
          skills: payload.skills ?? prev.skills ?? [],
          onboardingCompletedAt: prev.onboardingCompletedAt || now,
          updatedAt: now,
        };
        careerProfiles.set(userId, next);
        return next;
      },
    },
    careerActivities: {
      async record(payload) {
        activities.push(payload);
      },
    },
    skillCategories: {
      async listActive() {
        return categories.filter((c) => c.isActive !== false);
      },
      async findById(id) {
        return categories.find((c) => c.id === id) || null;
      },
    },
    skillCatalog: {
      async listActive() {
        return skills.filter((s) => s.isActive !== false);
      },
      async findById(id) {
        return skills.find((s) => s.id === id && s.isActive !== false) || null;
      },
      async findByIds(ids = []) {
        const set = new Set(ids);
        return skills.filter((s) => set.has(s.id) && s.isActive !== false);
      },
      async upsertSkill(skillInput) {
        const newSkill = {
          id: uuidv4(),
          categoryId: skillInput.categoryId,
          slug: skillInput.slug,
          name: skillInput.name,
          description: skillInput.description,
          skillKind: skillInput.skillKind || 'technical',
          assessmentVersion: 1,
          questionCountPerAttempt: skillInput.questionCountPerAttempt || 8,
          defaultTimeLimitSeconds: skillInput.defaultTimeLimitSeconds || 900,
          passingScorePercent: skillInput.passingScorePercent || 50,
          proficiencyThresholds: skillInput.proficiencyThresholds || { foundation: 0, developing: 40, proficient: 65, advanced: 85 },
          retakeCooldownMinutes: skillInput.retakeCooldownMinutes || 0,
          isActive: true,
          topics: (skillInput.topics || []).map((t) => ({
            id: uuidv4(),
            skillId: null,
            slug: t.slug,
            name: t.name,
            description: t.description || '',
          })),
        };
        for (const t of newSkill.topics) {
          t.skillId = newSkill.id;
          topics.push(t);
        }
        skills.push(newSkill);
        return newSkill;
      },
    },
    skillTopics: {
      async listBySkill(skillId) {
        return topics.filter((t) => t.skillId === skillId);
      },
    },
    assessmentQuestions: {
      async listActiveReviewedBySkill(skillId) {
        return questions.filter((q) => q.skillId === skillId && q.isActive !== false && q.reviewStatus === 'reviewed');
      },
      async findByIds(ids = []) {
        const set = new Set(ids);
        return questions.filter((q) => set.has(q.id));
      },
      async createQuestion(q) {
        const created = {
          id: uuidv4(),
          skillId: q.skillId,
          topicId: q.topicId,
          topicSlug: q.topicSlug,
          difficulty: q.difficulty,
          questionType: q.questionType,
          questionVersion: 1,
          title: q.title || '',
          prompt: q.prompt,
          codeSnippet: q.codeSnippet || '',
          options: q.options || [],
          answerKey: q.answerKey,
          evaluationConfig: q.evaluationConfig || {},
          explanation: q.explanation,
          scoringWeight: q.scoringWeight || 1,
          estimatedSeconds: q.estimatedSeconds || 90,
          reviewStatus: q.reviewStatus || 'reviewed',
          isActive: true,
        };
        questions.push(created);
        return created;
      },
    },
    userSkillRequirements: {
      async listByUser(userId) {
        return Array.from(requirements.values()).filter((r) => r.userId === userId);
      },
      async findByUserAndSkill(userId, skillId) {
        return requirements.get(`${userId}:${skillId}`) || null;
      },
      async ensureSkillsForUser(userId, selected = [], opts = {}) {
        for (const s of selected) {
          const key = `${userId}:${s.id}`;
          if (!requirements.has(key)) {
            requirements.set(key, {
              id: uuidv4(),
              userId,
              skillId: s.id,
              source: opts.source || 'onboarding',
              isRequired: opts.isRequired !== false,
              targetDifficulty: opts.targetDifficulty || 'comprehensive',
              status: 'pending',
              requiredVersion: s.assessmentVersion || 1,
              latestAttemptId: null,
              latestResultId: null,
              latestScorePercent: null,
              latestProficiencyLevel: null,
              bestScorePercent: null,
              bestProficiencyLevel: null,
              attemptsCount: 0,
              completedAt: null,
              nextRetakeEligibleAt: null,
            });
          }
        }
        return this.listByUser(userId);
      },
      async removePendingByUserAndSkill(userId, skillId) {
        const key = `${userId}:${skillId}`;
        const existing = requirements.get(key);
        if (!existing || existing.attemptsCount > 0) return null;
        requirements.delete(key);
        return existing;
      },
    },
    assessmentAttempts: {
      async startAtomic({
        userId,
        requirementId,
        skillId,
        difficultyMode,
        assessmentVersion,
        timeLimitSeconds,
        cooldownMinutes,
        questionIds,
      }) {
        const existingActive = Array.from(attempts.values()).find(
          (a) => a.userId === userId && a.skillId === skillId && a.status === 'in_progress'
        );
        if (existingActive) {
          return { attemptId: existingActive.id, resumed: true, conflictCode: null, retryAfterSeconds: 0 };
        }

        const reqRow = requirements.get(`${userId}:${skillId}`);
        if (reqRow?.nextRetakeEligibleAt && cooldownMinutes > 0) {
          const remainMs = new Date(reqRow.nextRetakeEligibleAt).getTime() - Date.now();
          if (remainMs > 0) {
            return {
              attemptId: null,
              resumed: false,
              conflictCode: 'RETAKE_COOLDOWN',
              retryAfterSeconds: Math.ceil(remainMs / 1000),
            };
          }
        }

        const prevAttempts = Array.from(attempts.values()).filter(
          (a) => a.userId === userId && a.skillId === skillId
        );
        const now = new Date();
        const expiresAt = new Date(now.getTime() + Number(timeLimitSeconds || 900) * 1000);
        const attemptId = uuidv4();
        const attempt = {
          id: attemptId,
          userId,
          requirementId,
          skillId,
          attemptNumber: prevAttempts.length + 1,
          difficultyMode,
          assessmentVersion,
          status: 'in_progress',
          questionCount: questionIds.length,
          currentQuestionIndex: 0,
          timeLimitSeconds,
          startedAt: now.toISOString(),
          expiresAt: expiresAt.toISOString(),
          lastSavedAt: now.toISOString(),
          submittedAt: null,
          durationSeconds: null,
        };
        attempts.set(attemptId, attempt);

        attemptQuestions.set(
          attemptId,
          questionIds.map((qid, idx) => ({
            id: uuidv4(),
            attemptId,
            userId,
            questionId: qid,
            questionOrder: idx + 1,
            questionVersion: 1,
          }))
        );

        if (reqRow && reqRow.status === 'pending') {
          reqRow.status = 'in_progress';
        }
        return { attemptId, resumed: false, conflictCode: null, retryAfterSeconds: 0 };
      },
      async findByIdAndUser(attemptId, userId) {
        const a = attempts.get(attemptId);
        return a && a.userId === userId ? a : null;
      },
      async listRecentlySeenQuestionIds(userId, skillId) {
        const userAtts = Array.from(attempts.values()).filter(
          (a) => a.userId === userId && a.skillId === skillId
        );
        const seen = [];
        for (const a of userAtts) {
          for (const aq of attemptQuestions.get(a.id) || []) {
            seen.push(aq.questionId);
          }
        }
        return seen;
      },
      async listByUser(userId, { skillId = null, limit = 50 } = {}) {
        return Array.from(attempts.values())
          .filter((a) => a.userId === userId && (!skillId || a.skillId === skillId))
          .slice(-limit)
          .reverse();
      },
    },
    assessmentAttemptQuestions: {
      async listByAttempt(attemptId, userId) {
        return (attemptQuestions.get(attemptId) || []).filter((aq) => aq.userId === userId);
      },
    },
    assessmentResponses: {
      async listByAttempt(attemptId, userId) {
        return Array.from(responses.values()).filter((r) => r.attemptId === attemptId && r.userId === userId);
      },
      async saveAnswersAtomic({ attemptId, userId, currentQuestionIndex, answers = [] }) {
        const attempt = attempts.get(attemptId);
        if (!attempt || attempt.userId !== userId) return { statusCode: 'NOT_FOUND', savedCount: 0 };
        if (attempt.status !== 'in_progress') return { statusCode: 'ATTEMPT_NOT_IN_PROGRESS', savedCount: 0 };
        if (new Date(attempt.expiresAt).getTime() + 15_000 < Date.now()) {
          return { statusCode: 'ATTEMPT_EXPIRED', savedCount: 0 };
        }
        if (currentQuestionIndex !== undefined && currentQuestionIndex !== null) {
          attempt.currentQuestionIndex = currentQuestionIndex;
        }
        attempt.lastSavedAt = new Date().toISOString();

        for (const a of answers) {
          const key = `${attemptId}:${a.questionId}`;
          const prev = responses.get(key);
          responses.set(key, {
            id: prev?.id || uuidv4(),
            attemptId,
            userId,
            questionId: a.questionId,
            answerPayload: clone(a.answerPayload || {}),
            isFlagged: Boolean(a.isFlagged),
            timeSpentSeconds: Number(a.timeSpentSeconds || 0),
            savedAt: new Date().toISOString(),
          });
        }
        return { statusCode: 'SAVED', savedCount: answers.length };
      },
    },
    assessmentResults: {
      async submitAtomic({ attemptId, userId, evaluatedResponses, result, cooldownMinutes = 0 }) {
        const attempt = attempts.get(attemptId);
        if (!attempt || attempt.userId !== userId) return { statusCode: 'NOT_FOUND', resultId: null, gateUnlocked: false };
        if (attempt.status === 'submitted') {
          const existing = results.get(attemptId);
          return { statusCode: 'ALREADY_SUBMITTED', resultId: existing?.id || null, gateUnlocked: false };
        }

        for (const er of evaluatedResponses) {
          const key = `${attemptId}:${er.questionId}`;
          responses.set(key, {
            id: responses.get(key)?.id || uuidv4(),
            attemptId,
            userId,
            questionId: er.questionId,
            answerPayload: clone(er.answerPayload || {}),
            isFlagged: Boolean(er.isFlagged),
            timeSpentSeconds: Number(er.timeSpentSeconds || 0),
            isCorrect: er.isCorrect,
            scoreRatio: er.scoreRatio,
            pointsEarned: er.pointsEarned,
            pointsPossible: er.pointsPossible,
            evaluationDetails: clone(er.evaluationDetails || {}),
            savedAt: new Date().toISOString(),
          });
        }

        const nowIso = new Date().toISOString();
        const durationSeconds = Math.max(
          1,
          Math.floor((Date.now() - new Date(attempt.startedAt).getTime()) / 1000)
        );
        attempt.status = 'submitted';
        attempt.submittedAt = nowIso;
        attempt.durationSeconds = durationSeconds;

        const stored = {
          id: uuidv4(),
          attemptId,
          userId,
          requirementId: attempt.requirementId,
          skillId: attempt.skillId,
          assessmentVersion: attempt.assessmentVersion,
          ...clone(result),
          durationSeconds,
          createdAt: nowIso,
        };
        results.set(attemptId, stored);

        const reqRow = requirements.get(`${userId}:${attempt.skillId}`);
        if (reqRow) {
          reqRow.attemptsCount += 1;
          reqRow.latestAttemptId = attemptId;
          reqRow.latestResultId = stored.id;
          reqRow.latestScorePercent = result.scorePercent;
          reqRow.latestProficiencyLevel = result.proficiencyLevel;

          if (reqRow.bestScorePercent === null || result.scorePercent >= reqRow.bestScorePercent) {
            reqRow.bestScorePercent = result.scorePercent;
            reqRow.bestProficiencyLevel = result.proficiencyLevel;
          }

          if (result.passed) {
            reqRow.status = 'completed';
            reqRow.completedAt = reqRow.completedAt || nowIso;
          } else if (reqRow.status !== 'completed') {
            reqRow.status = 'failed';
          }

          if (cooldownMinutes > 0) {
            reqRow.nextRetakeEligibleAt = new Date(Date.now() + cooldownMinutes * 60 * 1000).toISOString();
          }
        }

        const userReqs = Array.from(requirements.values()).filter(
          (r) => r.userId === userId && r.isRequired !== false
        );
        const allCleared = userReqs.length > 0 && userReqs.every((r) => r.status === 'completed');
        const cp = careerProfiles.get(userId);
        let gateUnlocked = false;
        if (allCleared && cp?.onboardingCompletedAt) {
          cp.firstResumeUnlockedAt = cp.firstResumeUnlockedAt || nowIso;
          gateUnlocked = true;
        }

        return { statusCode: 'SUBMITTED', resultId: stored.id, gateUnlocked };
      },
      async findByAttemptAndUser(attemptId, userId) {
        const r = results.get(attemptId);
        return r && r.userId === userId ? r : null;
      },
      async listByUser(userId, { skillId = null, limit = 100 } = {}) {
        return Array.from(results.values())
          .filter((r) => r.userId === userId && (!skillId || r.skillId === skillId))
          .slice(-limit)
          .reverse();
      },
    },
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/assessments',
    createAssessmentsRouter({
      ...repos,
      authMiddleware,
      adminMiddleware,
      assessmentReadLimiter: noopLimiter,
      assessmentStartLimiter: noopLimiter,
      assessmentAnswerLimiter: noopLimiter,
      assessmentSubmitLimiter: noopLimiter,
    })
  );
  app.use(
    '/api/resume',
    createResumeRouter({
      authMiddleware,
      isPremium: (req, _res, next) => {
        if (!req.user?.isPremium) {
          return next(new AppError({ statusCode: 403, code: 'PREMIUM_REQUIRED', message: 'Pro plan required', expose: true }));
        }
        return next();
      },
      users: repos.users,
      resumes: repos.resumes,
      resumeVersions: repos.resumeVersions,
      careerProfiles: repos.careerProfiles,
      userSkillRequirements: repos.userSkillRequirements,
      skillCatalog: repos.skillCatalog,
      aiRateLimiter: noopLimiter,
      saveRateLimiter: noopLimiter,
    })
  );
  app.use(errorHandler);

  return {
    app,
    request: createRequestClient(app),
    store: {
      categories,
      skills,
      topics,
      questions,
      careerProfiles,
      requirements,
      attempts,
      responses,
      results,
      resumes,
      activities,
    },
  };
}

function buildValidAnswerPayloadForQuestion(q) {
  if (q.questionType === 'mcq' || q.questionType === 'scenario' || (q.questionType === 'debugging' && q.evaluationConfig?.responseFormat === 'single_choice')) {
    return { selectedOptionId: q.answerKey.correctOptionId };
  }
  if (q.questionType === 'multi_select') {
    return { selectedOptionIds: [...q.answerKey.correctOptionIds] };
  }
  if (q.evaluationConfig?.responseFormat === 'code' || q.questionType === 'coding' || q.questionType === 'debugging') {
    return { code: q.answerKey.referenceSolution };
  }
  return { text: q.answerKey.referenceAnswer };
}

test('Catalog & Question Bank Integrity: all questions score accurately on reference solutions and reject empty/starter inputs', () => {
  assert.ok(SKILL_CATEGORIES.length >= 18, `Expected >= 18 categories, got ${SKILL_CATEGORIES.length}`);
  assert.ok(SKILL_CATALOG.length >= 70, `Expected >= 70 skills, got ${SKILL_CATALOG.length}`);
  assert.ok(SKILL_TOPICS.length >= 140, `Expected >= 140 topics, got ${SKILL_TOPICS.length}`);
  assert.ok(ASSESSMENT_QUESTIONS.length >= 265, `Expected >= 265 questions, got ${ASSESSMENT_QUESTIONS.length}`);

  const seenQuestionIds = new Set();
  for (const q of ASSESSMENT_QUESTIONS) {
    assert.ok(!seenQuestionIds.has(q.id), `Duplicate question id ${q.id}`);
    seenQuestionIds.add(q.id);
    assert.equal(q.reviewStatus, 'reviewed');
    assert.equal(q.isActive, true);
    assert.ok(q.scoringWeight > 0);
    assert.ok(q.explanation && q.explanation.length > 20, `Missing explanation for ${q.id}`);

    // Reference answer must earn >= 0.7 (and 1.0 for exact objective matches)
    const correctPayload = buildValidAnswerPayloadForQuestion(q);
    const evalCorrect = evaluateQuestionResponse(q, correctPayload);
    assert.ok(
      evalCorrect.scoreRatio >= 0.7,
      `Question ${q.id} (${q.questionType}) reference solution scored ${evalCorrect.scoreRatio} < 0.7`
    );

    // Empty payload must earn 0
    const evalEmpty = evaluateQuestionResponse(q, {});
    assert.equal(evalEmpty.scoreRatio, 0, `Question ${q.id} gave credit for empty input`);

    // Unchanged buggy/starter code snippet must earn 0
    if (q.evaluationConfig?.starterCode || q.codeSnippet) {
      const untouchedCode = q.evaluationConfig?.starterCode || q.codeSnippet;
      const evalStarter = evaluateQuestionResponse(q, { code: untouchedCode });
      assert.equal(evalStarter.scoreRatio, 0, `Question ${q.id} gave credit for untouched starter code`);
    }
  }
});

test('Scoring Engine: proficiency levels, multi-select partial penalty, sanitizer strips secrets, zero fabrication', () => {
  assert.equal(resolveProficiencyLevel(92), 'Advanced');
  assert.equal(resolveProficiencyLevel(85), 'Advanced');
  assert.equal(resolveProficiencyLevel(72), 'Proficient');
  assert.equal(resolveProficiencyLevel(50), 'Developing');
  assert.equal(resolveProficiencyLevel(39.9), 'Foundation');
  assert.equal(resolveProficiencyLevel(0), 'Foundation');

  const multiQ = ASSESSMENT_QUESTIONS.find((q) => q.questionType === 'multi_select');
  assert.ok(multiQ);
  const partialRes = evaluateQuestionResponse(multiQ, {
    selectedOptionIds: [multiQ.answerKey.correctOptionIds[0]],
  });
  assert.ok(partialRes.scoreRatio > 0 && partialRes.scoreRatio < 1);

  const wrongId = multiQ.options.find((o) => !multiQ.answerKey.correctOptionIds.includes(o.id)).id;
  const zeroRes = evaluateQuestionResponse(multiQ, { selectedOptionIds: [wrongId] });
  assert.equal(zeroRes.scoreRatio, 0);

  // Sanitization must never leak answerKey, evaluationConfig rubricChecks, or explanation before submission
  const practicalQ = ASSESSMENT_QUESTIONS.find((q) => q.questionType === 'coding');
  const sanitized = sanitizeQuestionForCandidate(
    { questionOrder: 1 },
    practicalQ,
    new Map()
  );
  assert.equal('answerKey' in sanitized, false);
  assert.equal('explanation' in sanitized, false);
  assert.equal(Boolean(sanitized.evaluationConfig?.rubricChecks), false);

  // Score calculation with empty answers produces deterministic 0% Foundation (never fabricated)
  const sampleSkill = SKILL_CATALOG[0];
  const samplePool = ASSESSMENT_QUESTIONS.filter((q) => q.skillId === sampleSkill.id).slice(0, 8);
  const sampleTopics = SKILL_TOPICS.filter((t) => t.skillId === sampleSkill.id);
  const emptyScored = scoreAssessmentAttempt({
    skill: sampleSkill,
    topics: sampleTopics,
    orderedItems: samplePool.map((q, idx) => ({
      attemptQuestion: { id: `aq-${idx}`, questionOrder: idx + 1 },
      question: q,
    })),
    savedResponsesMap: new Map(),
  });
  assert.equal(emptyScored.result.scorePercent, 0);
  assert.equal(emptyScored.result.passed, false);
  assert.equal(emptyScored.result.proficiencyLevel, 'Foundation');
  assert.equal(emptyScored.result.answeredQuestions, 0);
  assert.ok(emptyScored.result.topicBreakdown.length > 0);
  assert.ok(emptyScored.result.difficultyBreakdown.length > 0);
});

test('Question Selection: selects unique non-repeating questions and covers multiple difficulties in comprehensive mode', () => {
  const pythonSkill = SKILL_CATALOG.find((s) => s.slug === 'python');
  const pythonPool = ASSESSMENT_QUESTIONS.filter((q) => q.skillId === pythonSkill.id);
  const compRun = selectQuestionsForAttempt({
    skill: pythonSkill,
    questionPool: pythonPool,
    difficultyMode: 'comprehensive',
    requestedCount: 8,
    recentlySeenQuestionIds: [],
  });
  assert.equal(compRun.length, 8);
  assert.equal(new Set(compRun.map((q) => q.id)).size, 8);
  assert.ok(new Set(compRun.map((q) => q.difficulty)).size >= 2);

  // Within a tier (4 beginner questions total), picking 2 then 2 avoids repetition completely
  const begRun1 = selectQuestionsForAttempt({
    skill: pythonSkill,
    questionPool: pythonPool,
    difficultyMode: 'beginner',
    requestedCount: 2,
    recentlySeenQuestionIds: [],
  });
  const begRun2 = selectQuestionsForAttempt({
    skill: pythonSkill,
    questionPool: pythonPool,
    difficultyMode: 'beginner',
    requestedCount: 2,
    recentlySeenQuestionIds: begRun1.map((q) => q.id),
  });
  assert.equal(begRun1.length, 2);
  assert.equal(begRun2.length, 2);
  const begIds1 = new Set(begRun1.map((q) => q.id));
  for (const q of begRun2) {
    assert.equal(begIds1.has(q.id), false);
  }
});

test('End-to-End Flow: New User Gate -> Onboarding -> Failed Attempt -> Retake Pass -> Unlock Resume Creation -> Multi-Skill Non-Invalidation', async () => {
  const { request, store } = createInMemoryAssessmentStore();
  const hNew = { 'x-test-user-id': 'user-new-1' };

  // 1. Catalog discovery & filters
  const catRes = await request('GET', '/api/assessments/catalog?kind=non_technical', { headers: hNew });
  assert.equal(catRes.status, 200);
  assert.ok(catRes.body.skills.length >= 3);
  assert.ok(catRes.body.skills.every((s) => s.skillKind === 'non_technical'));

  // 2. New user gate initially blocks resume creation on backend
  const initialGate = await request('GET', '/api/assessments/gate', { headers: hNew });
  assert.equal(initialGate.status, 200);
  assert.equal(initialGate.body.gate.unlocked, false);
  assert.equal(initialGate.body.gate.reason, 'ONBOARDING_REQUIRED');

  const blockedCreate = await request('POST', '/api/resume', {
    headers: hNew,
    body: {
      title: 'Blocked Early Resume Root',
      templateId: 'classic',
      payload: { personal: { fullName: 'New Candidate', email: 'newuser@example.com' } },
      premium: false,
    },
  });
  assert.equal(blockedCreate.status, 403);
  assert.equal(blockedCreate.body.error.code, 'SKILL_ASSESSMENT_REQUIRED');

  const blockedSave = await request('POST', '/api/resume/save', {
    headers: hNew,
    body: {
      title: 'Blocked Early Resume',
      templateId: 'classic',
      payload: { personal: { fullName: 'New Candidate', email: 'newuser@example.com' } },
      premium: false,
    },
  });
  assert.equal(blockedSave.status, 403);
  assert.equal(blockedSave.body.error.code, 'SKILL_ASSESSMENT_REQUIRED');

  const blockedProSave = await request('POST', '/api/resume/save-premium', {
    headers: { 'x-test-user-id': 'user-new-pro' },
    body: {
      title: 'Blocked Pro Resume',
      templateId: 'classic',
      payload: { personal: { fullName: 'New Pro Candidate', email: 'newpro@example.com' } },
      premium: true,
    },
  });
  assert.equal(blockedProSave.status, 403);
  assert.equal(blockedProSave.body.error.code, 'SKILL_ASSESSMENT_REQUIRED');

  // 3. Complete Career Onboarding with Python (technical) and Communication (non-technical)
  const pythonSkill = SKILL_CATALOG.find((s) => s.slug === 'python');
  const commSkill = SKILL_CATALOG.find((s) => s.slug === 'communication');
  const reactSkill = SKILL_CATALOG.find((s) => s.slug === 'react');

  const onboardRes = await request('PUT', '/api/assessments/onboarding', {
    headers: hNew,
    body: {
      careerObjective: 'Build resilient distributed Python APIs and mentor engineering teams.',
      primaryTargetRole: 'Backend Software Engineer',
      educationLevel: 'bachelor',
      experienceLevel: 'mid',
      selectedSkillIds: [pythonSkill.id, commSkill.id],
      syncToCareerProfile: true,
    },
  });
  assert.equal(onboardRes.status, 200);
  assert.equal(onboardRes.body.onboarding.completed, true);
  assert.equal(onboardRes.body.requirements.length, 2);
  assert.equal(onboardRes.body.gate.unlocked, false);
  assert.equal(onboardRes.body.gate.reason, 'ASSESSMENT_PENDING');

  // Career profile synced as structured skill groups without overwriting existing user entries
  const cp = store.careerProfiles.get('user-new-1');
  assert.ok(Array.isArray(cp.skills));
  const allSavedSkillNames = cp.skills.flatMap((g) => g.items || []);
  assert.ok(allSavedSkillNames.includes('Python'));
  assert.ok(allSavedSkillNames.includes('Communication'));

  // 4. Start Python assessment -> verify zero answer key leakage & auto-save/resume
  const startPy1 = await request('POST', `/api/assessments/skills/${pythonSkill.id}/start`, {
    headers: hNew,
    body: { difficultyMode: 'comprehensive' },
  });
  assert.equal(startPy1.status, 201);
  assert.equal(startPy1.body.questions.length, 8);
  const rawJson = JSON.stringify(startPy1.body);
  assert.equal(rawJson.includes('correctOptionId'), false);
  assert.equal(rawJson.includes('referenceSolution'), false);
  assert.equal(rawJson.includes('rubricChecks'), false);
  assert.equal(rawJson.includes('"explanation"'), false);

  const attempt1Id = startPy1.body.attempt.id;
  const q1 = startPy1.body.questions[0];

  // Auto-save 1 answer and resume attempt -> verifies saved draft preserved
  const saveDraft = await request('PUT', `/api/assessments/attempts/${attempt1Id}/answers`, {
    headers: hNew,
    body: {
      currentQuestionIndex: 1,
      answers: [{ questionId: q1.questionId, answerPayload: { text: 'short' }, isFlagged: true, timeSpentSeconds: 12 }],
    },
  });
  assert.equal(saveDraft.status, 200);
  assert.equal(saveDraft.body.savedCount, 1);

  const resumedSession = await request('GET', `/api/assessments/attempts/${attempt1Id}`, { headers: hNew });
  assert.equal(resumedSession.status, 200);
  assert.equal(resumedSession.body.resumed, true);
  assert.equal(resumedSession.body.attempt.currentQuestionIndex, 1);
  assert.equal(resumedSession.body.savedAnswers[q1.questionId].isFlagged, true);

  // 5. Submit with forged client score (100 / passed: true) and empty/wrong answers -> server MUST fail it (0%)
  const forgedFailSubmit = await request('POST', `/api/assessments/attempts/${attempt1Id}/submit`, {
    headers: hNew,
    body: {
      score: 100,
      scorePercent: 100,
      passed: true,
      userId: 'user-admin-9',
      answers: [],
    },
  });
  assert.equal(forgedFailSubmit.status, 200);
  assert.equal(forgedFailSubmit.body.result.passed, false);
  assert.ok(forgedFailSubmit.body.result.scorePercent < 50);
  assert.equal(forgedFailSubmit.body.result.proficiencyLevel, 'Foundation');
  assert.equal(forgedFailSubmit.body.gate.unlocked, false);

  // Double submit is strictly idempotent
  const doubleSubmit = await request('POST', `/api/assessments/attempts/${attempt1Id}/submit`, {
    headers: hNew,
    body: { answers: [] },
  });
  assert.equal(doubleSubmit.status, 200);
  assert.equal(doubleSubmit.body.idempotent, true);

  // 6. Retake Python assessment & Pass with real answers; also Pass Communication assessment
  const retakePy = await request('POST', `/api/assessments/skills/${pythonSkill.id}/retake`, {
    headers: hNew,
    body: { difficultyMode: 'comprehensive' },
  });
  assert.equal(retakePy.status, 201);
  const attempt2Id = retakePy.body.attempt.id;
  const pyAnswers = retakePy.body.questions.map((q) => {
    const fullQ = store.questions.find((item) => item.id === q.questionId);
    return { questionId: q.questionId, answerPayload: buildValidAnswerPayloadForQuestion(fullQ), timeSpentSeconds: 30 };
  });

  const submitPyPass = await request('POST', `/api/assessments/attempts/${attempt2Id}/submit`, {
    headers: hNew,
    body: { answers: pyAnswers },
  });
  assert.equal(submitPyPass.status, 200);
  assert.equal(submitPyPass.body.result.passed, true);
  assert.ok(submitPyPass.body.result.scorePercent >= 85);
  assert.equal(submitPyPass.body.result.proficiencyLevel, 'Advanced');
  // Still 1 pending required skill (Communication) -> gate remains locked until all required onboarding assessments pass
  assert.equal(submitPyPass.body.gate.unlocked, false);

  // Pass Communication skill
  const startComm = await request('POST', `/api/assessments/skills/${commSkill.id}/start`, {
    headers: hNew,
    body: { difficultyMode: 'comprehensive' },
  });
  assert.equal(startComm.status, 201);
  const commAnswers = startComm.body.questions.map((q) => {
    const fullQ = store.questions.find((item) => item.id === q.questionId);
    return { questionId: q.questionId, answerPayload: buildValidAnswerPayloadForQuestion(fullQ), timeSpentSeconds: 20 };
  });
  const submitCommPass = await request('POST', `/api/assessments/attempts/${startComm.body.attempt.id}/submit`, {
    headers: hNew,
    body: { answers: commAnswers },
  });
  assert.equal(submitCommPass.status, 200);
  assert.equal(submitCommPass.body.result.passed, true);
  assert.equal(submitCommPass.body.gate.unlocked, true);

  // 7. Adding a new skill creates new pending requirement WITHOUT invalidating Python/Communication passes or resume unlock
  const addReact = await request('POST', '/api/assessments/skills', {
    headers: hNew,
    body: { skillIds: [reactSkill.id], targetDifficulty: 'intermediate', syncToCareerProfile: true },
  });
  assert.equal(addReact.status, 201);
  assert.equal(addReact.body.gate.unlocked, true);
  const pyReq = addReact.body.requirements.find((r) => r.skillId === pythonSkill.id);
  const reactReq = addReact.body.requirements.find((r) => r.skillId === reactSkill.id);
  assert.equal(pyReq.status, 'completed');
  assert.equal(reactReq.status, 'pending');

  // Cannot delete Python (has history) -> 409; CAN delete unstarted React -> 200
  const delPy = await request('DELETE', `/api/assessments/skills/${pythonSkill.id}`, { headers: hNew });
  assert.equal(delPy.status, 409);
  const delReact = await request('DELETE', `/api/assessments/skills/${reactSkill.id}`, { headers: hNew });
  assert.equal(delReact.status, 200);

  // 8. Retake completed Python skill with a failing score -> bestScorePercent & completed status stay intact; history logs all 3 attempts
  const retakeLow = await request('POST', `/api/assessments/skills/${pythonSkill.id}/retake`, {
    headers: hNew,
    body: { difficultyMode: 'beginner' },
  });
  assert.equal(retakeLow.status, 201);
  const lowSubmit = await request('POST', `/api/assessments/attempts/${retakeLow.body.attempt.id}/submit`, {
    headers: hNew,
    body: { answers: [] },
  });
  assert.equal(lowSubmit.status, 200);
  assert.equal(lowSubmit.body.result.scorePercent, 0);

  const dashRes = await request('GET', '/api/assessments/dashboard', { headers: hNew });
  assert.equal(dashRes.status, 200);
  const pyDashItem = dashRes.body.requirements.find((s) => s.skillId === pythonSkill.id);
  assert.equal(pyDashItem.status, 'completed');
  assert.ok(pyDashItem.bestScorePercent >= 85);
  assert.equal(pyDashItem.latestScorePercent, 0);
  assert.ok(dashRes.body.summary.completedCount >= 2);
  assert.ok(Array.isArray(dashRes.body.charts.skillScores));

  const histRes = await request('GET', `/api/assessments/history?skillId=${pythonSkill.id}`, { headers: hNew });
  assert.equal(histRes.status, 200);
  assert.equal(histRes.body.history.length, 3);

  // 9. Resume creation & duplication now succeed on backend!
  const createOk = await request('POST', '/api/resume/save', {
    headers: hNew,
    body: {
      title: 'Verified Backend Engineer Resume',
      templateId: 'classic',
      payload: { personal: { fullName: 'New Candidate', email: 'newuser@example.com' } },
      premium: false,
    },
  });
  assert.equal(createOk.status, 201);
  const dupOk = await request('POST', `/api/resume/${createOk.body.resume.id}/duplicate`, { headers: hNew });
  assert.equal(dupOk.status, 201);
});

test('Security, Legacy Protection, Expiry, Cooldown & Admin Extensibility', async () => {
  const { request, store } = createInMemoryAssessmentStore();
  const hNew = { 'x-test-user-id': 'user-new-1' };
  const hOther = { 'x-test-user-id': 'user-other-2' };
  const hLegacy = { 'x-test-user-id': 'user-legacy-3' };
  const hAdmin = { 'x-test-user-id': 'user-admin-9' };

  // 1. Legacy existing production user with 1+ resumes stays unlocked without onboarding
  const legacyGate = await request('GET', '/api/assessments/gate', { headers: hLegacy });
  assert.equal(legacyGate.status, 200);
  assert.equal(legacyGate.body.gate.unlocked, true);
  assert.equal(legacyGate.body.gate.reason, 'EXISTING_RESUME_OWNER');

  const legacyDup = await request('POST', '/api/resume/11111111-1111-4111-8111-111111111111/duplicate', { headers: hLegacy });
  assert.equal(legacyDup.status, 201);

  // 2. User-level isolation (IDOR prevention)
  const sqlSkill = SKILL_CATALOG.find((s) => s.slug === 'sql');
  await request('PUT', '/api/assessments/onboarding', {
    headers: hNew,
    body: {
      careerObjective: 'Data engineering and PostgreSQL query performance tuning.',
      primaryTargetRole: 'Data Engineer',
      educationLevel: 'master',
      experienceLevel: 'senior',
      selectedSkillIds: [sqlSkill.id],
    },
  });

  const startSql = await request('POST', `/api/assessments/skills/${sqlSkill.id}/start`, {
    headers: hNew,
    body: { difficultyMode: 'intermediate' },
  });
  const sqlAttemptId = startSql.body.attempt.id;

  const idorGet = await request('GET', `/api/assessments/attempts/${sqlAttemptId}`, { headers: hOther });
  assert.equal(idorGet.status, 404);
  const idorPut = await request('PUT', `/api/assessments/attempts/${sqlAttemptId}/answers`, {
    headers: hOther,
    body: { answers: [] },
  });
  assert.equal(idorPut.status, 404);
  const idorSubmit = await request('POST', `/api/assessments/attempts/${sqlAttemptId}/submit`, {
    headers: hOther,
    body: { answers: [] },
  });
  assert.equal(idorSubmit.status, 404);

  // Result endpoint rejects before submission (409)
  const preResult = await request('GET', `/api/assessments/attempts/${sqlAttemptId}/result`, { headers: hNew });
  assert.equal(preResult.status, 409);

  // 3. Expired attempt rejects late answer writes & ignores late incoming answers on submit
  const firstQ = startSql.body.questions[0];
  const fullFirstQ = store.questions.find((q) => q.id === firstQ.questionId);
  await request('PUT', `/api/assessments/attempts/${sqlAttemptId}/answers`, {
    headers: hNew,
    body: {
      answers: [{ questionId: firstQ.questionId, answerPayload: buildValidAnswerPayloadForQuestion(fullFirstQ) }],
    },
  });

  // Backdate expiry beyond grace period
  const attRecord = store.attempts.get(sqlAttemptId);
  attRecord.expiresAt = new Date(Date.now() - 120_000).toISOString();

  const lateSave = await request('PUT', `/api/assessments/attempts/${sqlAttemptId}/answers`, {
    headers: hNew,
    body: { answers: [] },
  });
  assert.equal(lateSave.status, 409);
  assert.equal(lateSave.body.error.code, 'ATTEMPT_EXPIRED');

  const secondQ = startSql.body.questions[1];
  const fullSecondQ = store.questions.find((q) => q.id === secondQ.questionId);
  const expiredSubmit = await request('POST', `/api/assessments/attempts/${sqlAttemptId}/submit`, {
    headers: hNew,
    body: {
      // Should be ignored because attempt is past grace period
      answers: [{ questionId: secondQ.questionId, answerPayload: buildValidAnswerPayloadForQuestion(fullSecondQ) }],
    },
  });
  assert.equal(expiredSubmit.status, 200);
  assert.equal(expiredSubmit.body.expiredAutoSubmitted, true);
  assert.equal(expiredSubmit.body.result.answeredQuestions, 1);

  // Cross-user result read blocked
  const idorResult = await request('GET', `/api/assessments/attempts/${sqlAttemptId}/result`, { headers: hOther });
  assert.equal(idorResult.status, 404);

  // 4. Cooldown enforcement
  const skillObj = store.skills.find((s) => s.id === sqlSkill.id);
  skillObj.retakeCooldownMinutes = 10;
  const reqObj = store.requirements.get(`user-new-1:${sqlSkill.id}`);
  reqObj.nextRetakeEligibleAt = new Date(Date.now() + 300_000).toISOString();
  const cooldownRes = await request('POST', `/api/assessments/skills/${sqlSkill.id}/retake`, {
    headers: hNew,
    body: { difficultyMode: 'comprehensive' },
  });
  assert.equal(cooldownRes.status, 429);
  assert.equal(cooldownRes.body.error.code, 'RETAKE_COOLDOWN');

  // 5. Admin-only dynamic catalog & question bank expansion
  const nonAdminCreate = await request('POST', '/api/assessments/admin/skills', {
    headers: hNew,
    body: {
      categoryId: SKILL_CATEGORIES[0].id,
      slug: 'rust',
      name: 'Rust Systems Programming',
      description: 'Memory safety, ownership, borrowing, and async Tokio runtimes.',
      skillKind: 'technical',
      topics: [{ slug: 'ownership', name: 'Ownership & Borrowing', description: 'Lifetimes and move semantics' }],
    },
  });
  assert.equal(nonAdminCreate.status, 403);

  const adminSkillRes = await request('POST', '/api/assessments/admin/skills', {
    headers: hAdmin,
    body: {
      categoryId: SKILL_CATEGORIES[0].id,
      slug: 'rust',
      name: 'Rust Systems Programming',
      description: 'Memory safety, ownership, borrowing, and async Tokio runtimes.',
      skillKind: 'technical',
      topics: [{ slug: 'ownership', name: 'Ownership & Borrowing', description: 'Lifetimes and move semantics' }],
    },
  });
  assert.equal(adminSkillRes.status, 201);
  assert.equal(adminSkillRes.body.skill.slug, 'rust');

  const adminQRes = await request('POST', '/api/assessments/admin/questions', {
    headers: hAdmin,
    body: {
      skillId: adminSkillRes.body.skill.id,
      topicSlug: 'ownership',
      difficulty: 'beginner',
      questionType: 'mcq',
      title: 'Borrow Checker Shared References',
      prompt: 'How many immutable references (&T) to the same value can exist simultaneously in one scope in safe Rust?',
      options: [
        { id: 'a', text: 'Any number, provided no mutable reference (&mut T) is active at the same time' },
        { id: 'b', text: 'At most one immutable reference per thread' },
        { id: 'c', text: 'Only two unless marked Copy' },
        { id: 'd', text: 'Zero inside async blocks' },
      ],
      answerKey: { correctOptionId: 'a' },
      evaluationConfig: { responseFormat: 'single_choice' },
      explanation: 'Safe Rust allows unlimited concurrent immutable borrows (&T) as long as no exclusive mutable borrow (&mut T) aliases them.',
      scoringWeight: 1,
      estimatedSeconds: 60,
      reviewStatus: 'reviewed',
    },
  });
  assert.equal(adminQRes.status, 201);

  // Cleanly ensure mergeSelectedSkillsIntoCareerProfile preserves existing user skill groups
  const pythonSkill = SKILL_CATALOG.find((s) => s.slug === 'python');
  const merged = mergeSelectedSkillsIntoCareerProfile(
    { skills: [{ category: 'Custom Stack', items: ['GraphQL'] }] },
    [pythonSkill],
    new Map(SKILL_CATEGORIES.map((c) => [c.id, c]))
  );
  const allNames = merged.flatMap((g) => g.items || []);
  assert.ok(allNames.includes('GraphQL'));
  assert.ok(allNames.includes('Python'));
});

test('Skill Taxonomy, Role-Based Skill Mapping, Search & Filtering across 16+ Domains', async () => {
  const { request } = createInMemoryAssessmentStore();
  const h = { 'x-test-user-id': 'user-new-1' };

  // 1) Full catalog returns domains, roles, categories, skills, and mappings
  const catRes = await request('GET', '/api/assessments/catalog', { headers: h });
  assert.equal(catRes.status, 200);
  assert.ok(catRes.body.domains.length >= 16, 'Expected at least 16 professional domains');
  assert.ok(catRes.body.roles.length >= 25, 'Expected at least 25 professional roles');
  assert.ok(catRes.body.skills.length >= 70, 'Expected at least 70 skills');

  // 2) Role-based skill mapping for key roles
  const expectedRoles = [
    {
      slug: 'data-analyst',
      tech: ['SQL', 'Excel', 'Python', 'Statistics', 'Power BI', 'Tableau', 'Data Cleaning', 'Data Visualization'],
      nonTech: ['Communication', 'Critical Thinking', 'Analytical Thinking', 'Problem Solving', 'Presentation Skills'],
    },
    {
      slug: 'software-developer',
      tech: ['Python', 'Java', 'JavaScript', 'TypeScript', 'SQL'],
      nonTech: ['Problem Solving', 'Communication', 'Critical Thinking'],
    },
    {
      slug: 'cybersecurity-analyst',
      tech: ['Cybersecurity', 'Network Security & Firewalls', 'SIEM & SOC Operations'],
      nonTech: ['Critical Thinking', 'Analytical Thinking', 'Problem Solving'],
    },
    {
      slug: 'ui-ux-designer',
      tech: ['UI/UX', 'Figma', 'Wireframing & Prototyping', 'User Research & Usability Testing'],
      nonTech: ['Empathy & Active Listening', 'Communication', 'Presentation Skills'],
    },
    {
      slug: 'digital-marketing-specialist',
      tech: ['SEO (Search Engine Optimization)', 'Google Analytics & Attribution', 'Social Media Marketing', 'Content Marketing'],
      nonTech: ['Analytical Thinking', 'Communication', 'Presentation Skills'],
    },
  ];

  for (const spec of expectedRoles) {
    const roleRes = await request('GET', `/api/assessments/roles/${spec.slug}/skills`, { headers: h });
    assert.equal(roleRes.status, 200, `Role ${spec.slug} should return 200`);
    const techNames = roleRes.body.technicalSkills.map((s) => s.name);
    const nonTechNames = roleRes.body.nonTechnicalSkills.map((s) => s.name);
    for (const expectedTech of spec.tech) {
      assert.ok(techNames.includes(expectedTech), `Role ${spec.slug} missing technical skill ${expectedTech}`);
    }
    for (const expectedNonTech of spec.nonTech) {
      assert.ok(nonTechNames.includes(expectedNonTech), `Role ${spec.slug} missing non-technical skill ${expectedNonTech}`);
    }
  }

  // 3) Technical vs Non-Technical filtering
  const techOnly = await request('GET', '/api/assessments/catalog?kind=technical', { headers: h });
  assert.equal(techOnly.status, 200);
  assert.ok(techOnly.body.skills.length > 0);
  assert.ok(techOnly.body.skills.every((s) => s.skillKind === 'technical'));

  const nonTechOnly = await request('GET', '/api/assessments/catalog?kind=non_technical', { headers: h });
  assert.equal(nonTechOnly.status, 200);
  assert.ok(nonTechOnly.body.skills.length >= 10);
  assert.ok(nonTechOnly.body.skills.every((s) => s.skillKind === 'non_technical'));

  // 4) Case-insensitive partial search & domain/category combination
  const powerSearch = await request('GET', '/api/assessments/catalog?domain=data-analytics&search=power', { headers: h });
  assert.equal(powerSearch.status, 200);
  assert.ok(powerSearch.body.skills.some((s) => s.slug === 'power-bi'));

  // Search does not confuse target roles with individual skills
  const roleNameSearch = await request('GET', '/api/assessments/catalog?search=Data%20Analyst', { headers: h });
  assert.equal(roleNameSearch.status, 200);
  assert.ok(!roleNameSearch.body.skills.some((s) => s.name === 'Data Analyst'));

  // Empty search returns 0 skills cleanly
  const emptySearch = await request('GET', '/api/assessments/catalog?search=zzz_nonexistent_skill_999', { headers: h });
  assert.equal(emptySearch.status, 200);
  assert.equal(emptySearch.body.skills.length, 0);

  // 5) Onboarding saves professionalField, role, and selected skills; adding more preserves existing results
  const excelSkill = catRes.body.skills.find((s) => s.slug === 'excel');
  const critSkill = catRes.body.skills.find((s) => s.slug === 'critical-thinking');
  assert.ok(excelSkill && excelSkill.assessmentEligible);
  assert.ok(critSkill && critSkill.assessmentEligible);

  const obRes = await request('PUT', '/api/assessments/onboarding', {
    headers: h,
    body: {
      careerObjective: 'Transitioning into Data Analytics to build executive BI dashboards and clean SQL pipelines.',
      professionalField: 'data-analytics',
      primaryTargetRole: 'Data Analyst',
      educationLevel: 'bachelor',
      experienceLevel: 'entry',
      selectedSkillIds: [excelSkill.id],
      syncToCareerProfile: true,
    },
  });
  assert.equal(obRes.status, 200);
  assert.equal(obRes.body.onboarding.professionalField, 'data-analytics');
  assert.equal(obRes.body.onboarding.primaryTargetRole, 'Data Analyst');

  // Complete Excel assessment
  const startRes = await request('POST', `/api/assessments/skills/${excelSkill.id}/start`, { headers: h, body: {} });
  assert.equal(startRes.status, 201);
  const answers = startRes.body.questions.map((q) => {
    const qId = q.questionId || q.id;
    const fullQ = ASSESSMENT_QUESTIONS.find((item) => item.id === qId);
    return { questionId: qId, answerPayload: buildValidAnswerPayloadForQuestion(fullQ) };
  });
  const submitRes = await request('POST', `/api/assessments/attempts/${startRes.body.attempt.id}/submit`, {
    headers: h,
    body: { answers },
  });
  assert.equal(submitRes.status, 200);
  assert.equal(submitRes.body.result.passed, true);

  // Add Critical Thinking later and verify Excel completed result is preserved
  const addRes = await request('POST', '/api/assessments/skills', {
    headers: h,
    body: { skillIds: [critSkill.id], syncToCareerProfile: true },
  });
  assert.equal(addRes.status, 201);

  const dashRes = await request('GET', '/api/assessments/dashboard', { headers: h });
  assert.equal(dashRes.status, 200);
  const excelReq = dashRes.body.requirements.find((r) => r.skillId === excelSkill.id);
  const critReq = dashRes.body.requirements.find((r) => r.skillId === critSkill.id);
  assert.equal(excelReq.status, 'completed');
  assert.equal(critReq.status, 'pending');
});
