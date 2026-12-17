import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { v4 as uuidv4 } from 'uuid';

import {
  SKILL_CATEGORIES,
  SKILL_CATALOG,
  SKILL_TOPICS,
  ASSESSMENT_QUESTIONS,
} from '../data/assessmentCatalog/index.js';
import { validateQuestionBank } from '../services/questionBankValidator.service.js';
import {
  evaluateQuestionResponse,
  stripCodeComments,
} from '../services/assessmentScoring.service.js';
import { recommendDifficultyForSkill } from '../services/assessment.service.js';
import { isQuestionEligibleNow } from '../lib/assessmentDb.js';
import { createAssessmentsRouter } from '../routes/assessments.js';
import { createResumeRouter } from '../routes/resume.js';
import errorHandler from '../middleware/errorHandler.js';

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function buildCorrectAnswer(q) {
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
}

function createPhase4Harness() {
  const careerProfiles = new Map();
  const requirements = new Map();
  const attempts = new Map();
  const attemptQuestions = new Map();
  const responses = new Map();
  const results = new Map();
  const customSkills = new Map();
  const resumesList = [];
  const usersList = new Map();

  const categoriesById = new Map(SKILL_CATEGORIES.map((c) => [c.id, clone(c)]));
  const skillsById = new Map(SKILL_CATALOG.map((s) => [s.id, clone(s)]));
  const questionsById = new Map(ASSESSMENT_QUESTIONS.map((q) => [q.id, clone(q)]));

  const authMw = (req, _res, next) => {
    const uid = req.headers['x-test-user-id'] || 'user-p4-1';
    if (!usersList.has(uid)) {
      usersList.set(uid, { id: uid, role: 'user', plan: 'PRO', entitlementTier: 'PRO', subscriptionStatus: 'active' });
    }
    req.user = { id: uid, role: 'user' };
    next();
  };
  const pass = (_req, _res, next) => next();

  const usersRepo = {
    async findById(id) {
      return clone(usersList.get(id) || { id, role: 'user', plan: 'FREE' });
    },
  };

  const resumesRepo = {
    async find({ userId }) {
      return clone(resumesList.filter((r) => r.userId === userId));
    },
    async findOne({ id, userId }) {
      return clone(resumesList.find((r) => r.id === id && r.userId === userId) || null);
    },
    async countByUserId(userId) {
      return resumesList.filter((r) => r.userId === userId).length;
    },
    async countTotalHistoryByUserId(userId) {
      return resumesList.filter((r) => r.userId === userId).length;
    },
    async create(data) {
      const row = {
        id: uuidv4(),
        userId: data.userId,
        title: data.title || 'Untitled Resume',
        templateId: data.templateId || 'ats',
        payload: clone(data.payload || {}),
        atsScore: data.atsScore || null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      resumesList.push(row);
      return clone(row);
    },
    async update(id, userId, updates) {
      const idx = resumesList.findIndex((r) => r.id === id && r.userId === userId);
      if (idx === -1) return null;
      resumesList[idx] = {
        ...resumesList[idx],
        ...clone(updates),
        updatedAt: new Date().toISOString(),
      };
      return clone(resumesList[idx]);
    },
  };

  const careerProfilesRepo = {
    async findByUser(uid) {
      return clone(careerProfiles.get(uid) || null);
    },
    async upsert(uid, fields) {
      const prev = careerProfiles.get(uid) || { id: uuidv4(), userId: uid };
      const next = { ...prev, ...clone(fields) };
      careerProfiles.set(uid, next);
      return clone(next);
    },
    async upsertOnboarding(uid, fields) {
      const prev = careerProfiles.get(uid) || { id: uuidv4(), userId: uid };
      const next = {
        ...prev,
        ...clone(fields),
        discoveryStatus: 'completed',
        onboardingCompletedAt: prev.onboardingCompletedAt || new Date().toISOString(),
      };
      careerProfiles.set(uid, next);
      return clone(next);
    },
    async skipOnboarding(uid) {
      const prev = careerProfiles.get(uid) || { id: uuidv4(), userId: uid };
      const next = {
        ...prev,
        discoveryStatus: prev.onboardingCompletedAt ? 'completed' : 'skipped',
        onboardingSkippedAt: prev.onboardingSkippedAt || new Date().toISOString(),
      };
      careerProfiles.set(uid, next);
      return clone(next);
    },
  };

  const userCustomSkillsRepo = {
    async listByUser(uid, { includeArchived = true } = {}) {
      return Array.from(customSkills.values())
        .filter((c) => c.userId === uid && (includeArchived || !c.isArchived))
        .map(clone);
    },
    async upsertCustomSkill(uid, payload) {
      const existing = Array.from(customSkills.values()).find(
        (c) => c.userId === uid && c.name.toLowerCase() === payload.name.trim().toLowerCase()
      );
      if (existing) {
        existing.category = payload.category || existing.category;
        existing.selfRating = payload.selfRating || existing.selfRating;
        existing.notes = payload.notes ?? existing.notes;
        existing.isArchived = false;
        existing.archivedAt = null;
        return clone(existing);
      }
      const row = {
        id: uuidv4(),
        userId: uid,
        name: payload.name.trim(),
        category: payload.category || 'Custom Skill',
        selfRating: payload.selfRating || 'intermediate',
        notes: payload.notes || '',
        isArchived: false,
        archivedAt: null,
        createdAt: new Date().toISOString(),
      };
      customSkills.set(row.id, row);
      return clone(row);
    },
    async setArchivedState(id, uid, isArchived = true) {
      const row = customSkills.get(id);
      if (!row || row.userId !== uid) return null;
      row.isArchived = Boolean(isArchived);
      row.archivedAt = isArchived ? new Date().toISOString() : null;
      return clone(row);
    },
    async removeByIdAndUser(id, uid) {
      const row = customSkills.get(id);
      if (!row || row.userId !== uid) return null;
      customSkills.delete(id);
      return clone(row);
    },
  };

  const userSkillRequirementsRepo = {
    async listByUser(uid) {
      return Array.from(requirements.values())
        .filter((r) => r.userId === uid)
        .map(clone);
    },
    async findByUserAndSkill(uid, sid) {
      return clone(requirements.get(`${uid}:${sid}`) || null);
    },
    async ensureSkillsForUser(uid, skills, opts = {}) {
      for (const s of skills) {
        const key = `${uid}:${s.id}`;
        if (!requirements.has(key)) {
          requirements.set(key, {
            id: uuidv4(),
            userId: uid,
            skillId: s.id,
            status: 'pending',
            targetDifficulty: opts.targetDifficulty || 'beginner',
            attemptsCount: 0,
            bestScorePercent: null,
            latestScorePercent: null,
            bestProficiencyLevel: null,
            isRequired: opts.isRequired !== false,
            isArchived: false,
            archivedAt: null,
            requiredVersion: s.assessmentVersion || 1,
          });
        } else if (opts.updateExistingDifficulty && opts.targetDifficulty) {
          requirements.get(key).targetDifficulty = opts.targetDifficulty;
        }
      }
      return this.listByUser(uid);
    },
    async updateTargetDifficulty(uid, sid, targetDifficulty) {
      const row = requirements.get(`${uid}:${sid}`);
      if (!row) return null;
      row.targetDifficulty = targetDifficulty;
      return clone(row);
    },
    async setArchivedState(uid, sid, isArchived = true) {
      const row = requirements.get(`${uid}:${sid}`);
      if (!row) return null;
      row.isArchived = Boolean(isArchived);
      row.archivedAt = isArchived ? new Date().toISOString() : null;
      return clone(row);
    },
    async removePendingByUserAndSkill(uid, sid) {
      const row = requirements.get(`${uid}:${sid}`);
      if (!row || row.status !== 'pending' || row.attemptsCount > 0) return null;
      requirements.delete(`${uid}:${sid}`);
      return clone(row);
    },
  };

  const assessmentResultsRepo = {
    async listByUser(uid, { skillId = null } = {}) {
      return Array.from(results.values())
        .filter((r) => r.userId === uid && (!skillId || r.skillId === skillId))
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .map(clone);
    },
    async findByAttemptAndUser(aid, uid) {
      const r = Array.from(results.values()).find((x) => x.attemptId === aid && x.userId === uid);
      return clone(r || null);
    },
    async submitAtomic({ attemptId, userId, evaluatedResponses, result }) {
      const att = attempts.get(attemptId);
      if (!att || att.userId !== userId) return { statusCode: 'NOT_FOUND' };
      if (att.status === 'submitted') {
        const existing = Array.from(results.values()).find((x) => x.attemptId === attemptId);
        return { statusCode: 'ALREADY_SUBMITTED', resultId: existing?.id };
      }
      att.status = 'submitted';
      att.submittedAt = new Date().toISOString();
      responses.set(attemptId, clone(evaluatedResponses));
      const resultId = uuidv4();
      results.set(resultId, {
        id: resultId,
        attemptId,
        userId,
        skillId: att.skillId,
        createdAt: new Date().toISOString(),
        ...clone(result),
      });
      const reqRow = requirements.get(`${userId}:${att.skillId}`);
      if (reqRow) {
        reqRow.attemptsCount += 1;
        reqRow.latestScorePercent = result.scorePercent;
        if (reqRow.bestScorePercent === null || result.scorePercent > reqRow.bestScorePercent) {
          reqRow.bestScorePercent = result.scorePercent;
          reqRow.bestProficiencyLevel = result.proficiencyLevel;
        }
        if (reqRow.status !== 'completed') {
          reqRow.status = result.passed ? 'completed' : 'failed';
        }
        if (result.passed && !reqRow.completedAt) {
          reqRow.completedAt = new Date().toISOString();
        }
      }
      return { statusCode: 'SUBMITTED', resultId };
    },
  };

  const assessmentAttemptsRepo = {
    async listByUser(uid, { skillId = null } = {}) {
      return Array.from(attempts.values())
        .filter((a) => a.userId === uid && (!skillId || a.skillId === skillId))
        .sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt))
        .map(clone);
    },
    async findByIdAndUser(id, uid) {
      const a = attempts.get(id);
      return a && a.userId === uid ? clone(a) : null;
    },
    async abandonAttempt(id, uid) {
      const a = attempts.get(id);
      if (!a || a.userId !== uid || a.status !== 'in_progress') return null;
      a.status = 'abandoned';
      return clone(a);
    },
    async listUserQuestionHistory(uid, sid) {
      const userSkillAttempts = Array.from(attempts.values())
        .filter((x) => x.userId === uid && x.skillId === sid)
        .sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt));
      const map = new Map();
      userSkillAttempts.forEach((a, attemptIndexFromLatest) => {
        const qItems = attemptQuestions.get(a.id) || [];
        for (const item of qItems) {
          const existing = map.get(item.questionId);
          if (!existing) {
            map.set(item.questionId, {
              seenCount: 1,
              attemptsSinceLastSeen: attemptIndexFromLatest,
              lastAttemptId: a.id,
              lastSeenAt: a.startedAt,
              lastIsCorrect: true,
              incorrectCount: 0,
            });
          } else {
            existing.seenCount += 1;
          }
        }
      });
      return map;
    },
    async startAtomic({ userId, requirementId, skillId, difficultyMode, assessmentVersion, timeLimitSeconds, questionIds, questionItems, metadata }) {
      const active = Array.from(attempts.values()).find(
        (a) => a.userId === userId && a.skillId === skillId && a.status === 'in_progress'
      );
      if (active) return { attemptId: active.id, resumed: true };
      const id = uuidv4();
      const attNum = Array.from(attempts.values()).filter((a) => a.userId === userId && a.skillId === skillId).length + 1;
      const now = new Date();
      attempts.set(id, {
        id,
        userId,
        requirementId,
        skillId,
        attemptNumber: attNum,
        difficultyMode,
        assessmentVersion,
        status: 'in_progress',
        questionCount: questionIds.length,
        currentQuestionIndex: 0,
        timeLimitSeconds,
        startedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + timeLimitSeconds * 1000).toISOString(),
        metadata: clone(metadata || {}),
      });
      attemptQuestions.set(
        id,
        (questionItems || []).map((item, idx) => ({
          id: uuidv4(),
          attemptId: id,
          questionId: item.questionId,
          displayOrder: idx,
          optionOrder: item.optionOrder,
          questionSnapshot: item.questionSnapshot,
        }))
      );
      return { attemptId: id, resumed: false };
    },
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/assessments',
    createAssessmentsRouter({
      authMiddleware: authMw,
      assessmentReadLimiter: pass,
      assessmentStartLimiter: pass,
      assessmentAnswerLimiter: pass,
      assessmentSubmitLimiter: pass,
      resumes: resumesRepo,
      careerProfiles: careerProfilesRepo,
      careerActivities: { async record() {} },
      userCustomSkills: userCustomSkillsRepo,
      skillCategories: { async listActive() { return Array.from(categoriesById.values()); }, async findById(id) { return clone(categoriesById.get(id) || null); } },
      skillCatalog: {
        async listActive() { return Array.from(skillsById.values()); },
        async findById(id) { return clone(skillsById.get(id) || null); },
        async findByIds(ids) { return ids.map((id) => clone(skillsById.get(id))).filter(Boolean); },
      },
      skillTopics: { async listBySkill(id) { return clone(SKILL_TOPICS.filter((t) => t.skillId === id)); } },
      assessmentQuestions: {
        async listActiveReviewedBySkill(id) {
          return Array.from(questionsById.values())
            .filter((q) => q.skillId === id && isQuestionEligibleNow(q))
            .map(clone);
        },
        async findByIds(ids) { return ids.map((id) => clone(questionsById.get(id))).filter(Boolean); },
      },
      userSkillRequirements: userSkillRequirementsRepo,
      assessmentAttempts: assessmentAttemptsRepo,
      assessmentAttemptQuestions: {
        async listByAttempt(aid) { return clone(attemptQuestions.get(aid) || []); },
      },
      assessmentResponses: {
        async listByAttempt(aid) { return clone(responses.get(aid) || []); },
        async saveAnswersAtomic({ attemptId, answers }) {
          const prev = responses.get(attemptId) || [];
          const map = new Map(prev.map((x) => [x.questionId, x]));
          for (const a of answers) map.set(a.questionId, { ...a, savedAt: new Date().toISOString() });
          responses.set(attemptId, Array.from(map.values()));
          return { statusCode: 'SAVED', savedCount: answers.length };
        },
      },
      assessmentResults: assessmentResultsRepo,
    })
  );
  app.use(
    '/api/resume',
    createResumeRouter({
      authMiddleware: authMw,
      isPremium: pass,
      users: usersRepo,
      resumes: resumesRepo,
      careerProfiles: careerProfilesRepo,
      userSkillRequirements: userSkillRequirementsRepo,
      assessmentResults: assessmentResultsRepo,
      skillCategories: { async listActive() { return Array.from(categoriesById.values()); } },
      skillCatalog: { async listActive() { return Array.from(skillsById.values()); } },
    })
  );
  app.use(errorHandler);

  async function request(method, url, { headers = {}, body } = {}) {
    const req = new http.IncomingMessage(null);
    req.method = method;
    req.url = url;
    const rawBody = body !== undefined ? JSON.stringify(body) : null;
    req.headers = {
      ...(rawBody !== null ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(rawBody)) } : {}),
      ...headers,
    };
    if (rawBody !== null) {
      req.push(rawBody);
    }
    req.push(null);

    const res = new http.ServerResponse(req);
    const chunks = [];
    const socket = new PassThrough();
    socket.on('data', (chunk) => chunks.push(chunk));
    res.assignSocket(socket);

    await new Promise((resolve, reject) => {
      res.on('finish', resolve);
      res.on('error', reject);
      app.handle(req, res, reject);
    });

    const raw = Buffer.concat(chunks).toString('utf8');
    const bodyStart = raw.indexOf('\r\n\r\n');
    const text = bodyStart >= 0 ? raw.slice(bodyStart + 4) : raw;
    let parsed = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // keep raw
    }
    return { status: res.statusCode, body: parsed };
  }

  return { request, resumesList, questionsById };
}

test('Phase 4 Question Bank Validator passes 100% with balanced positions, non-biased lengths, and valid rubrics across all 759 questions', () => {
  const report = validateQuestionBank({
    categories: SKILL_CATEGORIES,
    skills: SKILL_CATALOG,
    topics: SKILL_TOPICS,
    questions: ASSESSMENT_QUESTIONS,
  });
  assert.equal(report.ok, true, `Validator errors: ${report.errors.join('; ')}`);
  assert.equal(report.totalQuestions, 759);
  assert.equal(report.singleChoiceCount, 418);
  assert.equal(report.errors.length, 0);
  // Position bias guard: none of a/b/c/d exceeds 28%
  for (const pos of ['0', '1', '2', '3']) {
    const pct = report.positionCounts[pos] / report.singleChoiceCount;
    assert.ok(pct >= 0.22 && pct <= 0.28, `Position ${pos} ratio out of balance: ${pct}`);
  }
  // Verify current-affairs questions carry source + publishedAt + non-expired
  const caSkill = SKILL_CATALOG.find((s) => s.slug === 'current-affairs');
  const caQuestions = ASSESSMENT_QUESTIONS.filter((q) => q.skillId === caSkill.id);
  assert.equal(caQuestions.length, 21);
  for (const q of caQuestions) {
    assert.equal(q.isTimeSensitive, true);
    assert.ok(q.sourceTitle && q.sourceUrl.startsWith('https://'));
    assert.ok(q.publishedAt && q.expiresAt);
    assert.equal(isQuestionEligibleNow(q, new Date('2026-12-17T12:00:00Z')), true);
    assert.equal(isQuestionEligibleNow(q, new Date('2029-01-01T00:00:00Z')), false);
  }
});

test('Phase 4 Rubric Anti-Cheat: strips JS/Python comments, gives 0 for starter/comment-only code, awards transparent partial credit', () => {
  const strippedPy = stripCodeComments('def f(x):\n  # solve cache\n  return x', 'python');
  assert.equal(strippedPy.includes('#'), false);

  const codingQ = ASSESSMENT_QUESTIONS.find((q) => q.questionType === 'coding' && q.evaluationConfig?.responseFormat === 'code');
  assert.ok(codingQ);
  const starterOnly = codingQ.evaluationConfig?.starterCode || codingQ.codeSnippet || '';
  assert.equal(evaluateQuestionResponse(codingQ, { code: `${starterOnly}\n// TODO implement solution` }).scoreRatio, 0);

  const multiQ = ASSESSMENT_QUESTIONS.find((q) => q.questionType === 'multi_select' && q.answerKey.correctOptionIds.length >= 2);
  const partialRes = evaluateQuestionResponse(multiQ, { selectedOptionIds: [multiQ.answerKey.correctOptionIds[0]] });
  assert.ok(partialRes.scoreRatio > 0 && partialRes.scoreRatio < 1);
});

test('Phase 4 Full E2E: Skip Onboarding -> Resume Unblocked -> Difficulty Modes & Switch -> Shuffle & Anti-Repetition -> Archive/Restore -> Custom Skills -> Approved Resume Merge', async () => {
  const ctx = createPhase4Harness();
  const hUser = { 'x-test-user-id': 'user-p4-1' };
  const hOther = { 'x-test-user-id': 'user-p4-2' };

  // 1. Optional Onboarding Skip -> creates resume immediately without assessment block
  const skipRes = await ctx.request('POST', '/api/assessments/onboarding/skip', { headers: hUser });
  assert.equal(skipRes.status, 200);
  assert.equal(skipRes.body.skipped, true);
  assert.equal(skipRes.body.gate.unlocked, true);

  const draftResume = await ctx.request('POST', '/api/resume', {
    headers: hUser,
    body: {
      title: 'My Phase 4 Resume',
      templateId: 'ats',
      payload: {
        basics: { fullName: 'Karthik Tester', email: 'k@example.com' },
        skills: [{ category: 'User Added', items: ['GraphQL'] }],
        certifications: [{ name: 'AWS SAA', issuer: 'AWS' }],
        experience: [{ role: 'Engineer', company: 'Acme', startDate: '2024', current: true }],
      },
    },
  });
  assert.equal(draftResume.status, 201);
  const resumeId = draftResume.body.resume.id;

  // 2. General Readiness Catalog filter
  const genCat = await ctx.request('GET', '/api/assessments/catalog?track=general', { headers: hUser });
  assert.equal(genCat.status, 200);
  assert.equal(genCat.body.skills.length, 9);
  assert.ok(genCat.body.skills.some((s) => s.slug === 'current-affairs'));
  assert.ok(genCat.body.skills.some((s) => s.slug === 'data-interpretation'));

  // 3. Difficulty recommendation helper adapts across experience & results
  const recBeginner = recommendDifficultyForSkill({ experienceLevel: 'entry', difficultyProgress: {}, skillResults: [] });
  assert.equal(recBeginner.recommendedDifficulty, 'beginner');
  const recAdvance = recommendDifficultyForSkill({
    experienceLevel: 'entry',
    difficultyProgress: { intermediate: { attemptsCount: 1, passed: true, bestScorePercent: 88 } },
    skillResults: [{ scorePercent: 88, passed: true }],
  });
  assert.equal(recAdvance.recommendedDifficulty, 'advanced');

  // 4. Start Python in beginner, switch to intermediate with abandonActive=true
  const pythonSkill = SKILL_CATALOG.find((s) => s.slug === 'python');
  const caSkill = SKILL_CATALOG.find((s) => s.slug === 'current-affairs');

  const startBeg = await ctx.request('POST', `/api/assessments/skills/${pythonSkill.id}/start`, {
    headers: hUser,
    body: { difficultyMode: 'beginner' },
  });
  assert.equal(startBeg.status, 201);
  assert.equal(startBeg.body.attempt.difficultyMode, 'beginner');

  // Starting different difficulty without abandonActive -> 409; with abandonActive -> 201
  const conflictDiff = await ctx.request('POST', `/api/assessments/skills/${pythonSkill.id}/start`, {
    headers: hUser,
    body: { difficultyMode: 'intermediate' },
  });
  assert.equal(conflictDiff.status, 409);
  assert.equal(conflictDiff.body.error.code, 'ACTIVE_ATTEMPT_DIFFERENT_DIFFICULTY');

  const switchDiff = await ctx.request('POST', `/api/assessments/skills/${pythonSkill.id}/start`, {
    headers: hUser,
    body: { difficultyMode: 'intermediate', abandonActive: true },
  });
  assert.equal(switchDiff.status, 201);
  assert.equal(switchDiff.body.attempt.difficultyMode, 'intermediate');

  // Verify option shuffling preserved option IDs & secret keys stripped
  const rawSessionStr = JSON.stringify(switchDiff.body);
  assert.equal(rawSessionStr.includes('correctOptionId'), false);
  assert.equal(rawSessionStr.includes('distractorRationales'), false);

  // Submit all correct answers using canonical questionIds and shuffled option ids
  const pyAnswers = switchDiff.body.questions.map((q) => ({
    questionId: q.questionId,
    answerPayload: buildCorrectAnswer(ctx.questionsById.get(q.questionId)),
  }));
  const submitPy = await ctx.request('POST', `/api/assessments/attempts/${switchDiff.body.attempt.id}/submit`, {
    headers: hUser,
    body: { answers: pyAnswers },
  });
  assert.equal(submitPy.status, 200);
  assert.equal(submitPy.body.result.passed, true);
  assert.ok(submitPy.body.result.scorePercent >= 85);
  assert.equal(submitPy.body.nextRecommendedDifficulty, 'advanced');
  assert.ok(submitPy.body.detailedReview.every((r) => typeof r.explanation === 'string' && r.explanation.length > 10));

  // 5. Anti-repetition: retake intermediate Python should select previously unseen questions first (10 in pool, 8 asked -> 2 unseen + 6 spaced)
  const retakePy = await ctx.request('POST', `/api/assessments/skills/${pythonSkill.id}/retake`, {
    headers: hUser,
    body: { difficultyMode: 'intermediate' },
  });
  assert.equal(retakePy.status, 201);
  assert.equal(retakePy.body.selectionMeta.tierCounts.neverSeen >= 2, true);

  // 6. Start & submit General Readiness Current Affairs module -> includes sourceUrl metadata on review
  const startCA = await ctx.request('POST', `/api/assessments/skills/${caSkill.id}/start`, {
    headers: hUser,
    body: { difficultyMode: 'beginner' },
  });
  assert.equal(startCA.status, 201);
  const caAnswers = startCA.body.questions.map((q) => ({
    questionId: q.questionId,
    answerPayload: buildCorrectAnswer(ctx.questionsById.get(q.questionId)),
  }));
  const submitCA = await ctx.request('POST', `/api/assessments/attempts/${startCA.body.attempt.id}/submit`, {
    headers: hUser,
    body: { answers: caAnswers },
  });
  assert.equal(submitCA.status, 200);
  assert.equal(submitCA.body.result.passed, true);
  assert.ok(submitCA.body.detailedReview.some((r) => r.sourceUrl && r.sourceUrl.startsWith('https://')));

  // 7. Archive & Restore skill without losing history
  const archiveRes = await ctx.request('POST', `/api/assessments/skills/${pythonSkill.id}/archive`, {
    headers: hUser,
    body: { isArchived: true },
  });
  assert.equal(archiveRes.status, 200);
  assert.equal(archiveRes.body.archivedRequirements.some((r) => r.skillId === pythonSkill.id), true);

  const histStillThere = await ctx.request('GET', `/api/assessments/history?skillId=${pythonSkill.id}`, { headers: hUser });
  assert.equal(histStillThere.status, 200);
  assert.ok(histStillThere.body.history.length >= 2);

  const restoreRes = await ctx.request('POST', `/api/assessments/skills/${pythonSkill.id}/restore`, { headers: hUser });
  assert.equal(restoreRes.status, 200);
  assert.equal(restoreRes.body.requirements.some((r) => r.skillId === pythonSkill.id), true);

  // 8. Custom Self-Reported Skills stay strictly self-reported
  const addCustom = await ctx.request('POST', '/api/assessments/custom-skills', {
    headers: hUser,
    body: { name: 'Terraform', category: 'DevOps', selfRating: 'advanced' },
  });
  assert.equal(addCustom.status, 201);

  const dash = await ctx.request('GET', '/api/assessments/dashboard', { headers: hUser });
  assert.equal(dash.status, 200);
  assert.equal(dash.body.customSkills.some((c) => c.name === 'Terraform'), true);
  assert.equal(dash.body.skillEvidence.selfReported.some((s) => s.name === 'Terraform'), true);
  assert.equal(dash.body.skillEvidence.assessed.some((s) => s.name === 'Terraform'), false);
  // Resume suggestions include verified Python, NEVER general module Current Affairs, NEVER unassessed Terraform
  assert.equal(dash.body.resumeSuggestions.some((s) => s.skillId === pythonSkill.id), true);
  assert.equal(dash.body.resumeSuggestions.some((s) => s.skillId === caSkill.id), false);

  // 9. User-Approved Resume Integration & Ownership/Authorization
  // Reject general readiness module -> 400
  const badGenApply = await ctx.request('POST', `/api/resume/${resumeId}/apply-verified-skills`, {
    headers: hUser,
    body: { skillIds: [caSkill.id] },
  });
  assert.equal(badGenApply.status, 400);

  // Reject unverified skill (SQL) -> 403
  const sqlSkill = SKILL_CATALOG.find((s) => s.slug === 'sql');
  const badUnverifiedApply = await ctx.request('POST', `/api/resume/${resumeId}/apply-verified-skills`, {
    headers: hUser,
    body: { skillIds: [sqlSkill.id] },
  });
  assert.equal(badUnverifiedApply.status, 403);
  assert.equal(badUnverifiedApply.body.error.code, 'SKILL_NOT_VERIFIED');

  // Cross-user IDOR attempt -> 404
  const idorApply = await ctx.request('POST', `/api/resume/${resumeId}/apply-verified-skills`, {
    headers: hOther,
    body: { skillIds: [pythonSkill.id] },
  });
  assert.equal(idorApply.status, 404);

  // Valid user-approved merge adds Python into skills ONLY, keeping GraphQL + certifications + experience untouched
  const okApply = await ctx.request('POST', `/api/resume/${resumeId}/apply-verified-skills`, {
    headers: hUser,
    body: { skillIds: [pythonSkill.id] },
  });
  assert.equal(okApply.status, 200);
  const allResumeSkillNames = okApply.body.resume.payload.skills.flatMap((g) => g.items || []);
  assert.ok(allResumeSkillNames.includes('Python'));
  assert.ok(allResumeSkillNames.includes('GraphQL'));
  assert.equal(okApply.body.resume.payload.certifications.length, 1);
  assert.equal(okApply.body.resume.payload.certifications[0].name, 'AWS SAA');
  assert.equal(okApply.body.resume.payload.experience.length, 1);
});
