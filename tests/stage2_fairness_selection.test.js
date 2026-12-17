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
import {
  evaluateQuestionResponse,
  stripCodeComments,
  sanitizeQuestionForCandidate,
  scoreAssessmentAttempt,
  buildDetailedQuestionReview,
} from '../services/assessmentScoring.service.js';
import {
  selectQuestionsWithMetadata,
  selectQuestionsForAttempt,
  buildOptionOrderForQuestion,
  buildAttemptQuestionItem,
  computeDifficultyProgressForSkill,
  recommendNextDifficultyLevel,
} from '../services/assessment.service.js';
import { recommendDifficultyForExperience } from '../schemas/assessment.schema.js';
import { createAssessmentsRouter } from '../routes/assessments.js';
import errorHandler from '../middleware/errorHandler.js';

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function createStage2MemoryStore() {
  const careerProfiles = new Map();
  const requirements = new Map();
  const attempts = new Map();
  const attemptQuestions = new Map();
  const responses = new Map();
  const results = new Map();
  const diffProgress = new Map();
  const resumesList = [];

  const questionsById = new Map(ASSESSMENT_QUESTIONS.map((q) => [q.id, clone(q)]));
  const skillsById = new Map(SKILL_CATALOG.map((s) => [s.id, clone(s)]));
  const categoriesById = new Map(SKILL_CATEGORIES.map((c) => [c.id, clone(c)]));

  const mockAuth = (req, _res, next) => {
    req.user = { id: req.headers['x-test-user-id'] || 'user-s2-1', role: 'user' };
    next();
  };

  const passLimiter = (_req, _res, next) => next();

  const repos = {
    resumes: {
      async countByUserId(userId) {
        return resumesList.filter((r) => r.userId === userId).length;
      },
      async find({ userId }) {
        return resumesList.filter((r) => r.userId === userId);
      },
    },
    careerProfiles: {
      async findByUser(userId) {
        return clone(careerProfiles.get(userId) || null);
      },
      async upsertOnboarding(userId, fields) {
        const prev = careerProfiles.get(userId) || { id: uuidv4(), userId };
        const next = { ...prev, ...clone(fields), onboardingCompletedAt: new Date().toISOString() };
        careerProfiles.set(userId, next);
        return clone(next);
      },
      async upsert(userId, fields) {
        const prev = careerProfiles.get(userId) || { id: uuidv4(), userId };
        const next = { ...prev, ...clone(fields) };
        careerProfiles.set(userId, next);
        return clone(next);
      },
    },
    careerActivities: { async record() {} },
    skillCategories: {
      async listActive() {
        return Array.from(categoriesById.values());
      },
    },
    skillCatalog: {
      async listActive() {
        return Array.from(skillsById.values());
      },
      async findById(id) {
        return clone(skillsById.get(id) || null);
      },
      async findByIds(ids) {
        return ids.map((id) => clone(skillsById.get(id))).filter(Boolean);
      },
    },
    skillTopics: {
      async listBySkill(skillId) {
        return clone(SKILL_TOPICS.filter((t) => t.skillId === skillId));
      },
    },
    assessmentQuestions: {
      async listActiveReviewedBySkill(skillId) {
        return Array.from(questionsById.values()).filter((q) => q.skillId === skillId);
      },
      async findByIds(ids) {
        return ids.map((id) => clone(questionsById.get(id))).filter(Boolean);
      },
    },
    userSkillRequirements: {
      async listByUser(userId) {
        return Array.from(requirements.values())
          .filter((r) => r.userId === userId)
          .map(clone);
      },
      async findByUserAndSkill(userId, skillId) {
        return clone(requirements.get(`${userId}:${skillId}`) || null);
      },
      async ensureSkillsForUser(userId, skills, opts = {}) {
        for (const s of skills) {
          const k = `${userId}:${s.id}`;
          const existing = requirements.get(k);
          if (!existing) {
            requirements.set(k, {
              id: uuidv4(),
              userId,
              skillId: s.id,
              source: opts.source || 'onboarding',
              isRequired: opts.isRequired !== false,
              targetDifficulty: opts.targetDifficulty || 'beginner',
              status: 'pending',
              requiredVersion: s.assessmentVersion || 1,
              attemptsCount: 0,
              bestScorePercent: null,
              latestScorePercent: null,
              bestProficiencyLevel: null,
              latestProficiencyLevel: null,
              isArchived: false,
            });
          } else if (opts.updateExistingDifficulty && opts.targetDifficulty) {
            existing.targetDifficulty = opts.targetDifficulty;
          }
        }
        return this.listByUser(userId);
      },
      async updateTargetDifficulty(userId, skillId, targetDifficulty) {
        const k = `${userId}:${skillId}`;
        const existing = requirements.get(k);
        if (!existing) return null;
        existing.targetDifficulty = targetDifficulty;
        return clone(existing);
      },
    },
    assessmentAttempts: {
      async startAtomic({ userId, requirementId, skillId, difficultyMode, assessmentVersion, timeLimitSeconds, questionIds, questionItems, metadata }) {
        const active = Array.from(attempts.values()).find(
          (a) => a.userId === userId && a.skillId === skillId && a.status === 'in_progress'
        );
        if (active) {
          return { attemptId: active.id, resumed: true, conflictCode: null, retryAfterSeconds: 0 };
        }
        const items = questionItems?.length ? questionItems : questionIds.map((qid) => ({ questionId: qid, optionOrder: [], questionSnapshot: null }));
        const prev = Array.from(attempts.values()).filter((a) => a.userId === userId && a.skillId === skillId);
        const id = uuidv4();
        const now = new Date();
        const attempt = {
          id,
          userId,
          requirementId,
          skillId,
          attemptNumber: prev.length + 1,
          difficultyMode,
          assessmentVersion,
          status: 'in_progress',
          questionCount: items.length,
          currentQuestionIndex: 0,
          timeLimitSeconds,
          startedAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + 900_000).toISOString(),
          metadata: clone(metadata || {}),
        };
        attempts.set(id, attempt);
        attemptQuestions.set(
          id,
          items.map((item, idx) => {
            const q = questionsById.get(item.questionId);
            return {
              id: uuidv4(),
              attemptId: id,
              questionId: item.questionId,
              userId,
              questionOrder: idx,
              questionVersion: q?.questionVersion || 1,
              scoringWeight: q?.scoringWeight || 1,
              topicSlug: q?.topicSlug,
              difficulty: q?.difficulty,
              questionType: q?.questionType,
              optionOrder: clone(item.optionOrder || []),
              questionSnapshot: clone(item.questionSnapshot || null),
            };
          })
        );
        return { attemptId: id, resumed: false, conflictCode: null, retryAfterSeconds: 0 };
      },
      async abandonAttempt(attemptId, userId) {
        const att = attempts.get(attemptId);
        if (!att || att.userId !== userId || att.status !== 'in_progress') return null;
        att.status = 'abandoned';
        const req = requirements.get(`${userId}:${att.skillId}`);
        if (req && req.attemptsCount === 0 && req.status === 'in_progress') {
          req.status = 'pending';
        }
        return clone(att);
      },
      async findByIdAndUser(attemptId, userId) {
        const att = attempts.get(attemptId);
        return att && att.userId === userId ? clone(att) : null;
      },
      async listByUser(userId, { skillId = null } = {}) {
        return Array.from(attempts.values())
          .filter((a) => a.userId === userId && (!skillId || a.skillId === skillId))
          .sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt))
          .map(clone);
      },
      async listRecentlySeenQuestionIds() {
        return new Set();
      },
      async listUserQuestionHistory(userId, skillId) {
        const list = Array.from(attempts.values())
          .filter((a) => a.userId === userId && a.skillId === skillId && a.status !== 'abandoned')
          .sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt));
        const hist = new Map();
        list.forEach((att, attIdx) => {
          for (const aq of attemptQuestions.get(att.id) || []) {
            const resp = responses.get(`${att.id}:${aq.questionId}`);
            const prev = hist.get(aq.questionId) || {
              seenCount: 0,
              attemptsSinceLastSeen: Infinity,
              lastSeenAt: null,
              lastIsCorrect: null,
              incorrectCount: 0,
            };
            prev.seenCount += 1;
            if (resp && resp.isCorrect === false) prev.incorrectCount += 1;
            if (attIdx < prev.attemptsSinceLastSeen) {
              prev.attemptsSinceLastSeen = attIdx;
              prev.lastSeenAt = att.startedAt;
              prev.lastIsCorrect = resp?.isCorrect ?? null;
            }
            hist.set(aq.questionId, prev);
          }
        });
        return hist;
      },
    },
    assessmentAttemptQuestions: {
      async listByAttempt(attemptId, userId) {
        return (attemptQuestions.get(attemptId) || [])
          .filter((aq) => aq.userId === userId)
          .map(clone);
      },
    },
    assessmentResponses: {
      async listByAttempt(attemptId, userId) {
        return Array.from(responses.values())
          .filter((r) => r.attemptId === attemptId && r.userId === userId)
          .map(clone);
      },
    },
    assessmentResults: {
      async submitAtomic({ attemptId, userId, evaluatedResponses, result }) {
        const att = attempts.get(attemptId);
        if (!att || att.userId !== userId) return { statusCode: 'NOT_FOUND' };
        if (att.status === 'submitted') return { statusCode: 'ALREADY_SUBMITTED', resultId: results.get(attemptId)?.id };
        for (const er of evaluatedResponses) {
          responses.set(`${attemptId}:${er.questionId}`, {
            id: uuidv4(),
            attemptId,
            userId,
            questionId: er.questionId,
            answerPayload: clone(er.answerPayload),
            isFlagged: Boolean(er.isFlagged),
            timeSpentSeconds: Number(er.timeSpentSeconds || 0),
            isCorrect: er.isCorrect,
            scoreRatio: er.scoreRatio,
            pointsEarned: er.pointsEarned,
            pointsPossible: er.pointsPossible,
            evaluationDetails: clone(er.evaluationDetails),
          });
        }
        att.status = 'submitted';
        att.submittedAt = new Date().toISOString();
        const stored = { id: uuidv4(), attemptId, userId, skillId: att.skillId, assessmentVersion: att.assessmentVersion, ...clone(result), createdAt: att.submittedAt };
        results.set(attemptId, stored);

        const req = requirements.get(`${userId}:${att.skillId}`);
        if (req) {
          req.attemptsCount += 1;
          req.latestAttemptId = attemptId;
          req.latestScorePercent = result.scorePercent;
          req.latestProficiencyLevel = result.proficiencyLevel;
          if (req.bestScorePercent === null || result.scorePercent >= req.bestScorePercent) {
            req.bestAttemptId = attemptId;
            req.bestScorePercent = result.scorePercent;
            req.bestProficiencyLevel = result.proficiencyLevel;
          }
          req.status = req.status === 'completed' || result.passed ? 'completed' : 'failed';
        }

        const dpKey = `${userId}:${att.skillId}:${att.difficultyMode}`;
        const prevDp = diffProgress.get(dpKey) || {
          userId,
          skillId: att.skillId,
          difficultyMode: att.difficultyMode,
          attemptsCount: 0,
          bestAttemptId: null,
          latestAttemptId: null,
          bestScorePercent: null,
          latestScorePercent: null,
          bestProficiencyLevel: null,
          latestProficiencyLevel: null,
          passed: false,
          passedAt: null,
        };
        prevDp.attemptsCount += 1;
        prevDp.latestAttemptId = attemptId;
        prevDp.latestScorePercent = result.scorePercent;
        prevDp.latestProficiencyLevel = result.proficiencyLevel;
        if (prevDp.bestScorePercent === null || result.scorePercent >= prevDp.bestScorePercent) {
          prevDp.bestAttemptId = attemptId;
          prevDp.bestScorePercent = result.scorePercent;
          prevDp.bestProficiencyLevel = result.proficiencyLevel;
        }
        if (result.passed) {
          prevDp.passed = true;
          prevDp.passedAt = prevDp.passedAt || att.submittedAt;
        }
        diffProgress.set(dpKey, prevDp);

        return { statusCode: 'SUBMITTED', resultId: stored.id, gateUnlocked: true };
      },
      async findByAttemptAndUser(attemptId, userId) {
        const r = results.get(attemptId);
        return r && r.userId === userId ? clone(r) : null;
      },
      async listByUser(userId, { skillId = null } = {}) {
        return Array.from(results.values())
          .filter((r) => r.userId === userId && (!skillId || r.skillId === skillId))
          .map(clone);
      },
    },
    userSkillDifficultyProgress: {
      async listByUser(userId, { skillId = null } = {}) {
        return Array.from(diffProgress.values())
          .filter((d) => d.userId === userId && (!skillId || d.skillId === skillId))
          .map(clone);
      },
    },
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/assessments',
    createAssessmentsRouter({
      ...repos,
      authMiddleware: mockAuth,
      assessmentReadLimiter: passLimiter,
      assessmentStartLimiter: passLimiter,
      assessmentAnswerLimiter: passLimiter,
      assessmentSubmitLimiter: passLimiter,
    })
  );
  app.use(errorHandler);

  async function request(method, path, { headers = {}, body } = {}) {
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
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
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
  }

  return { request, questionsById, repos };
}

test('Stage 2.1: Difficulty resolution uses experience recommendation, explicit override, and never forces Comprehensive', async () => {
  assert.equal(recommendDifficultyForExperience('student'), 'beginner');
  assert.equal(recommendDifficultyForExperience('mid'), 'intermediate');
  assert.equal(recommendDifficultyForExperience('senior'), 'advanced');
  assert.equal(recommendDifficultyForExperience(''), 'beginner');

  const { request } = createStage2MemoryStore();
  const py = SKILL_CATALOG.find((s) => s.slug === 'python');
  const js = SKILL_CATALOG.find((s) => s.slug === 'javascript');
  const headers = { 'x-test-user-id': 'u-diff-1' };

  // Profile with mid experience -> should default new skills to 'intermediate', never 'comprehensive'
  const onb = await request('PUT', '/api/assessments/onboarding', {
    headers,
    body: {
      experienceLevel: 'mid',
      selectedSkillIds: [py.id],
    },
  });
  assert.equal(onb.status, 200);
  const pyReq = onb.body.requirements.find((r) => r.skillId === py.id);
  assert.equal(pyReq.targetDifficulty, 'intermediate');

  // Explicit user difficulty via POST /skills overrides profile recommendation
  const addJs = await request('POST', '/api/assessments/skills', {
    headers,
    body: { skillIds: [js.id], targetDifficulty: 'beginner' },
  });
  assert.equal(addJs.status, 201);
  assert.equal(addJs.body.requirements.find((r) => r.skillId === js.id).targetDifficulty, 'beginner');

  // Updating pending skill difficulty via PATCH persists and is used on start
  const patchDiff = await request('PATCH', `/api/assessments/skills/${js.id}/difficulty`, {
    headers,
    body: { targetDifficulty: 'advanced' },
  });
  assert.equal(patchDiff.status, 200);
  assert.equal(patchDiff.body.requirement.targetDifficulty, 'advanced');

  // Starting without body picks saved 'advanced' difficulty
  const startJs = await request('POST', `/api/assessments/skills/${js.id}/start`, { headers, body: {} });
  assert.equal(startJs.status, 201);
  assert.equal(startJs.body.attempt.difficultyMode, 'advanced');

  // Starting a DIFFERENT difficulty while active returns 409 conflict (never overwrites answers silently)
  const conflict = await request('POST', `/api/assessments/skills/${js.id}/start`, {
    headers,
    body: { difficultyMode: 'beginner' },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'ACTIVE_ATTEMPT_DIFFERENT_DIFFICULTY');

  // With forceNew: true it abandons cleanly and starts Beginner
  const switchStart = await request('POST', `/api/assessments/skills/${js.id}/start`, {
    headers,
    body: { difficultyMode: 'beginner', forceNew: true },
  });
  assert.equal(switchStart.status, 201);
  assert.equal(switchStart.body.attempt.difficultyMode, 'beginner');
});

test('Stage 2.2: Independent per-difficulty progress — Beginner pass never implies Intermediate/Advanced pass', async () => {
  const { request } = createStage2MemoryStore();
  const py = SKILL_CATALOG.find((s) => s.slug === 'python');
  const headers = { 'x-test-user-id': 'u-perdiff-1' };

  await request('POST', '/api/assessments/skills', {
    headers,
    body: { skillIds: [py.id], targetDifficulty: 'beginner' },
  });

  // Start and PASS Beginner (100%)
  const begStart = await request('POST', `/api/assessments/skills/${py.id}/start`, {
    headers,
    body: { difficultyMode: 'beginner' },
  });
  assert.equal(begStart.status, 201);
  const begAnswers = begStart.body.questions.map((q) => {
    const master = ASSESSMENT_QUESTIONS.find((m) => m.id === q.questionId);
    const ans = master.answerKey;
    return {
      questionId: q.questionId,
      answerPayload: ans.correctOptionId
        ? { selectedOptionId: ans.correctOptionId }
        : ans.correctOptionIds
          ? { selectedOptionIds: ans.correctOptionIds }
          : ans.referenceSolution
            ? { code: ans.referenceSolution }
            : { text: ans.referenceAnswer },
    };
  });
  const begSub = await request('POST', `/api/assessments/attempts/${begStart.body.attempt.id}/submit`, {
    headers,
    body: { answers: begAnswers },
  });
  assert.equal(begSub.status, 200);
  assert.equal(begSub.body.result.passed, true);

  // Check dashboard: Beginner passed, Intermediate/Advanced/Comprehensive remain untouched!
  const dash1 = await request('GET', '/api/assessments/dashboard', { headers });
  const pyReq = dash1.body.requirements.find((r) => r.skillId === py.id);
  assert.equal(pyReq.difficultyProgress.beginner.attemptsCount, 1);
  assert.equal(pyReq.difficultyProgress.beginner.passed, true);
  assert.ok(pyReq.difficultyProgress.beginner.bestScorePercent >= 90);
  assert.equal(pyReq.difficultyProgress.intermediate.attemptsCount, 0);
  assert.equal(pyReq.difficultyProgress.intermediate.passed, false);
  assert.equal(pyReq.difficultyProgress.intermediate.bestScorePercent, null);
  assert.equal(pyReq.difficultyProgress.advanced.attemptsCount, 0);
  assert.equal(pyReq.difficultyProgress.advanced.passed, false);
  assert.equal(pyReq.recommendedNextLevel, 'intermediate');

  // Now fail Intermediate attempt (empty answers -> 0%)
  const intStart = await request('POST', `/api/assessments/skills/${py.id}/retake`, {
    headers,
    body: { difficultyMode: 'intermediate' },
  });
  assert.equal(intStart.status, 201);
  const intSub = await request('POST', `/api/assessments/attempts/${intStart.body.attempt.id}/submit`, {
    headers,
    body: { answers: [] },
  });
  assert.equal(intSub.status, 200);
  assert.equal(intSub.body.result.passed, false);

  const reportRes = await request('GET', `/api/assessments/attempts/${intStart.body.attempt.id}/result`, { headers });
  assert.equal(reportRes.status, 200);
  assert.equal(reportRes.body.difficultyProgress.beginner.passed, true);
  assert.equal(reportRes.body.difficultyProgress.intermediate.passed, false);
  assert.equal(reportRes.body.difficultyProgress.intermediate.latestScorePercent, 0);
  assert.equal(reportRes.body.difficultyProgress.intermediate.attemptsCount, 1);
  assert.equal(reportRes.body.recommendedNextLevel, 'intermediate');
});

test('Stage 2.4: Hardened practical grading blocks comment bypasses, starter-code token leakage, and weak rubrics', () => {
  for (const q of ASSESSMENT_QUESTIONS) {
    if (!['coding', 'debugging', 'conceptual'].includes(q.questionType)) continue;

    // Every practical question has >= 2 rubric checks
    assert.ok(
      Array.isArray(q.evaluationConfig?.rubricChecks) && q.evaluationConfig.rubricChecks.length >= 2,
      `${q.key} has fewer than 2 rubric checks`
    );

    if (q.questionType === 'coding' || q.evaluationConfig?.responseFormat === 'code') {
      const starter = q.evaluationConfig?.starterCode ?? q.codeSnippet ?? '';
      const lang = String(q.language || q.evaluationConfig?.language || '').toLowerCase();
      const commentPrefix =
        lang.includes('python') || lang.includes('yaml') || lang.includes('bash') || lang.includes('sh')
          ? '\n# '
          : lang.includes('sql')
            ? '\n-- '
            : '\n// ';
      const solText = q.answerKey?.referenceSolution || '';

      // Comment-only bypass pasting reference solution inside comments must score 0
      const bypassEval = evaluateQuestionResponse(q, { code: `${starter}${commentPrefix}${solText.replace(/\n/g, ' ')}` });
      assert.equal(bypassEval.scoreRatio, 0, `${q.key} allowed comment-based scoring bypass!`);

      // Trivial non-fix code edit must NOT inherit partial credit from starter boilerplate
      const noopEval = evaluateQuestionResponse(q, { code: `${starter}\nconst _unusedDummyVar = 42;` });
      assert.equal(noopEval.scoreRatio, 0, `${q.key} leaked partial credit from starter tokens!`);

      // Reference solution MUST pass cleanly (>= 0.7)
      const refEval = evaluateQuestionResponse(q, { code: solText });
      assert.ok(refEval.scoreRatio >= 0.7 && refEval.isCorrect, `${q.key} reference solution failed: ${refEval.scoreRatio}`);
    }
  }

  // Verify stripCodeComments preserves string literals like URLs
  const stripped = stripCodeComments('const url = "https://example.com"; // secret return foo()', 'javascript');
  assert.ok(stripped.includes('https://example.com'));
  assert.equal(stripped.includes('secret'), false);
});

test('Stage 2.3: Per-attempt option shuffling preserves canonical answer keys & historical snapshots', async () => {
  const py = SKILL_CATALOG.find((s) => s.slug === 'python');
  const mcq = ASSESSMENT_QUESTIONS.find((q) => q.skillId === py.id && q.questionType === 'mcq');

  const item1 = buildAttemptQuestionItem(mcq, 'seed-user1-attempt1');
  const item2 = buildAttemptQuestionItem(mcq, 'seed-user2-attempt99');
  assert.equal(item1.optionOrder.length, mcq.options.length);
  assert.deepEqual([...item1.optionOrder].sort(), mcq.options.map((o) => o.id).sort());
  assert.equal(item1.questionSnapshot.options.length, mcq.options.length);

  // Shuffling never alters canonical grading
  const correctOptId = mcq.answerKey.correctOptionId;
  const aqMock = {
    id: 'aq-1',
    questionId: mcq.id,
    questionOrder: 0,
    scoringWeight: mcq.scoringWeight,
    optionOrder: item1.optionOrder,
    questionSnapshot: item1.questionSnapshot,
  };
  const sanitized = sanitizeQuestionForCandidate(aqMock, mcq, new Map());
  assert.deepEqual(sanitized.options.map((o) => o.id), item1.optionOrder);
  assert.equal(sanitized.answerKey, undefined);

  const scored = scoreAssessmentAttempt({
    skill: py,
    orderedItems: [{ attemptQuestion: aqMock, question: mcq }],
    submittedAnswers: [{ questionId: mcq.id, answerPayload: { selectedOptionId: correctOptId } }],
  });
  assert.equal(scored.evaluatedResponses[0].isCorrect, true);

  // Even if catalog question text changes later, snapshot preserves original historical wording!
  const mutatedQuestion = { ...clone(mcq), prompt: 'MUTATED FUTURE PROMPT', options: [{ id: 'a', text: 'NEW A' }, { id: 'b', text: 'NEW B' }] };
  const review = buildDetailedQuestionReview(
    [{ attemptQuestion: aqMock, question: mutatedQuestion }],
    new Map([[mcq.id, scored.evaluatedResponses[0]]]),
    new Map()
  );
  assert.equal(review[0].prompt, mcq.prompt);
  assert.deepEqual(review[0].options, item1.questionSnapshot.options);
  assert.notEqual(item2.optionOrder.join(','), '');
});

test('Stage 2.5: 4-tier anti-repetition selection prioritizes unseen -> missed after interval -> older seen -> repeat with notice', () => {
  const skill = { id: 'skill-ar-1', name: 'TestSkill', defaultQuestionCount: 2 };
  const mkQ = (id, topicSlug) => ({
    id,
    skillId: skill.id,
    topicSlug,
    difficulty: 'beginner',
    questionType: 'mcq',
    prompt: `Question ${id}`,
    options: [{ id: 'a', text: 'Opt A' }, { id: 'b', text: 'Opt B' }],
    answerKey: { correctOptionId: 'a' },
    isActive: true,
    reviewStatus: 'reviewed',
  });

  const qUnseen = mkQ('q-unseen', 't1');
  const qMissedOld = mkQ('q-missed-old', 't2');
  const qPassedOld = mkQ('q-passed-old', 't3');
  const qRecent = mkQ('q-recent', 't4');
  const qExpired = { ...mkQ('q-expired', 't1'), isTimeSensitive: true, verifiedAt: '2025-01-01T00:00:00Z', sourceUrl: 'https://example.com', expiresAt: '2025-06-01T00:00:00Z' };

  const history = new Map([
    ['q-missed-old', { seenCount: 1, attemptsSinceLastSeen: 2, lastSeenAt: '2026-01-02T00:00:00Z', lastIsCorrect: false }],
    ['q-passed-old', { seenCount: 1, attemptsSinceLastSeen: 2, lastSeenAt: '2026-01-01T00:00:00Z', lastIsCorrect: true }],
    ['q-recent', { seenCount: 1, attemptsSinceLastSeen: 0, lastSeenAt: '2026-01-05T00:00:00Z', lastIsCorrect: false }],
  ]);

  const pick2 = selectQuestionsWithMetadata({
    skill,
    questionPool: [qExpired, qRecent, qPassedOld, qMissedOld, qUnseen],
    difficultyMode: 'beginner',
    requestedCount: 2,
    userQuestionHistory: history,
    selectionSeed: 'det-seed-1',
    now: new Date('2026-05-01T00:00:00Z'),
  });

  // Expired excluded; bucket 0 (unseen) and bucket 1 (missed after interval) picked before passed-old & recent!
  assert.deepEqual(pick2.questions.map((q) => q.id), ['q-unseen', 'q-missed-old']);
  assert.equal(pick2.selectionMeta.repeatWarning, false);

  // Pick 3: adds bucket 2 (older passed) before bucket 3 (immediate repeat)
  const pick3 = selectQuestionsWithMetadata({
    skill,
    questionPool: [qExpired, qRecent, qPassedOld, qMissedOld, qUnseen],
    difficultyMode: 'beginner',
    requestedCount: 3,
    userQuestionHistory: history,
    selectionSeed: 'det-seed-1',
    now: new Date('2026-05-01T00:00:00Z'),
  });
  assert.deepEqual(pick3.questions.map((q) => q.id), ['q-unseen', 'q-missed-old', 'q-passed-old']);
  assert.equal(pick3.selectionMeta.repeatWarning, false);

  // Pick 4: exhausts buckets 0-2 and falls back to bucket 3 (q-recent) with explicit poolNotice!
  const pick4 = selectQuestionsWithMetadata({
    skill,
    questionPool: [qExpired, qRecent, qPassedOld, qMissedOld, qUnseen],
    difficultyMode: 'beginner',
    requestedCount: 4,
    userQuestionHistory: history,
    selectionSeed: 'det-seed-1',
    now: new Date('2026-05-01T00:00:00Z'),
  });
  assert.equal(pick4.questions.length, 4);
  assert.equal(pick4.questions[3].id, 'q-recent');
  assert.equal(pick4.selectionMeta.repeatWarning, true);
  assert.equal(pick4.selectionMeta.poolExhausted, true);
  assert.ok(pick4.selectionMeta.poolNotice.includes('exhausted'));

  // Same seed produces identical deterministic ordering
  const pick4Replay = selectQuestionsForAttempt({
    skill,
    questionPool: [qExpired, qRecent, qPassedOld, qMissedOld, qUnseen],
    difficultyMode: 'beginner',
    requestedCount: 4,
    userQuestionHistory: history,
    selectionSeed: 'det-seed-1',
    now: new Date('2026-05-01T00:00:00Z'),
  });
  assert.deepEqual(pick4Replay.map((q) => q.id), pick4.questions.map((q) => q.id));
});
