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
  sanitizeQuestionForCandidate,
  evaluateQuestionResponse,
  buildDetailedQuestionReview,
} from '../services/assessmentScoring.service.js';
import {
  generateDeterministicLearningRoadmap,
  buildAttemptComparisons,
} from '../services/learningRoadmap.service.js';
import { createAssessmentsRouter } from '../routes/assessments.js';
import errorHandler from '../middleware/errorHandler.js';

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function createStage3App() {
  const careerProfiles = new Map();
  const requirements = new Map();
  const attempts = new Map();
  const attemptQuestions = new Map();
  const responses = new Map();
  const results = new Map();
  const learningActivities = new Map();

  const skillsById = new Map(SKILL_CATALOG.map((s) => [s.id, clone(s)]));
  const categoriesById = new Map(SKILL_CATEGORIES.map((c) => [c.id, clone(c)]));
  const questionsById = new Map(ASSESSMENT_QUESTIONS.map((q) => [q.id, clone(q)]));

  const authMw = (req, _res, next) => {
    req.user = { id: req.headers['x-test-user-id'] || 'u-s3-1', role: 'user' };
    next();
  };
  const pass = (_req, _res, next) => next();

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
      resumes: { async countByUserId() { return 0; }, async find() { return []; } },
      careerProfiles: {
        async findByUser(uid) { return clone(careerProfiles.get(uid) || null); },
        async upsertOnboarding(uid, fields) {
          const next = { ...(careerProfiles.get(uid) || { id: uuidv4(), userId: uid }), ...clone(fields), onboardingCompletedAt: new Date().toISOString() };
          careerProfiles.set(uid, next);
          return clone(next);
        },
        async upsert(uid, fields) {
          const next = { ...(careerProfiles.get(uid) || { id: uuidv4(), userId: uid }), ...clone(fields) };
          careerProfiles.set(uid, next);
          return clone(next);
        },
      },
      careerActivities: { async record() {} },
      skillCategories: { async listActive() { return Array.from(categoriesById.values()); } },
      skillCatalog: {
        async listActive() { return Array.from(skillsById.values()); },
        async findById(id) { return clone(skillsById.get(id) || null); },
        async findByIds(ids) { return ids.map((id) => clone(skillsById.get(id))).filter(Boolean); },
      },
      skillTopics: { async listBySkill(id) { return clone(SKILL_TOPICS.filter((t) => t.skillId === id)); } },
      assessmentQuestions: {
        async listActiveReviewedBySkill(id) { return Array.from(questionsById.values()).filter((q) => q.skillId === id); },
        async findByIds(ids) { return ids.map((id) => clone(questionsById.get(id))).filter(Boolean); },
      },
      userSkillRequirements: {
        async listByUser(uid) { return Array.from(requirements.values()).filter((r) => r.userId === uid).map(clone); },
        async findByUserAndSkill(uid, sid) { return clone(requirements.get(`${uid}:${sid}`) || null); },
        async ensureSkillsForUser(uid, skills, opts = {}) {
          for (const s of skills) {
            if (!requirements.has(`${uid}:${s.id}`)) {
              requirements.set(`${uid}:${s.id}`, {
                id: uuidv4(), userId: uid, skillId: s.id, source: opts.source || 'onboarding', isRequired: true,
                targetDifficulty: opts.targetDifficulty || 'beginner', status: 'pending', requiredVersion: 1, attemptsCount: 0,
                bestScorePercent: null, latestScorePercent: null, isArchived: false,
              });
            }
          }
          return this.listByUser(uid);
        },
        async updateTargetDifficulty(uid, sid, diff) {
          const r = requirements.get(`${uid}:${sid}`);
          if (r) r.targetDifficulty = diff;
          return clone(r || null);
        },
      },
      assessmentAttempts: {
        async startAtomic({ userId, requirementId, skillId, difficultyMode, assessmentVersion, timeLimitSeconds, questionIds, questionItems, metadata }) {
          const items = questionItems?.length ? questionItems : questionIds.map((qid) => ({ questionId: qid, optionOrder: [], questionSnapshot: null }));
          const prev = Array.from(attempts.values()).filter((a) => a.userId === userId && a.skillId === skillId);
          const id = uuidv4();
          const now = new Date(Date.now() + prev.length * 1000).toISOString();
          attempts.set(id, { id, userId, requirementId, skillId, attemptNumber: prev.length + 1, difficultyMode, assessmentVersion, status: 'in_progress', questionCount: items.length, currentQuestionIndex: 0, timeLimitSeconds, startedAt: now, expiresAt: new Date(Date.now() + 900_000).toISOString(), metadata: clone(metadata || {}) });
          attemptQuestions.set(id, items.map((it, idx) => ({ id: uuidv4(), attemptId: id, questionId: it.questionId, userId, questionOrder: idx, scoringWeight: questionsById.get(it.questionId)?.scoringWeight || 1, optionOrder: clone(it.optionOrder || []), questionSnapshot: clone(it.questionSnapshot || null) })));
          return { attemptId: id, resumed: false, conflictCode: null };
        },
        async findByIdAndUser(id, uid) { const a = attempts.get(id); return a && a.userId === uid ? clone(a) : null; },
        async listByUser(uid, { skillId = null } = {}) { return Array.from(attempts.values()).filter((a) => a.userId === uid && (!skillId || a.skillId === skillId)).map(clone); },
        async listUserQuestionHistory() { return new Map(); },
        async listRecentlySeenQuestionIds() { return new Set(); },
      },
      assessmentAttemptQuestions: {
        async listByAttempt(id, uid) { return (attemptQuestions.get(id) || []).filter((aq) => aq.userId === uid).map(clone); },
      },
      assessmentResponses: {
        async listByAttempt(id, uid) { return Array.from(responses.values()).filter((r) => r.attemptId === id && r.userId === uid).map(clone); },
      },
      assessmentResults: {
        async submitAtomic({ attemptId, userId, evaluatedResponses, result }) {
          const att = attempts.get(attemptId);
          for (const er of evaluatedResponses) {
            responses.set(`${attemptId}:${er.questionId}`, { id: uuidv4(), attemptId, userId, ...clone(er) });
          }
          att.status = 'submitted';
          att.submittedAt = new Date(Date.now() + att.attemptNumber * 2000).toISOString();
          const stored = { id: uuidv4(), attemptId, userId, skillId: att.skillId, assessmentVersion: att.assessmentVersion, ...clone(result), createdAt: att.submittedAt };
          results.set(attemptId, stored);
          const req = requirements.get(`${userId}:${att.skillId}`);
          if (req) {
            req.attemptsCount += 1;
            req.latestScorePercent = result.scorePercent;
            if (req.bestScorePercent === null || result.scorePercent >= req.bestScorePercent) req.bestScorePercent = result.scorePercent;
            req.status = req.status === 'completed' || result.passed ? 'completed' : 'failed';
          }
          return { statusCode: 'SUBMITTED', resultId: stored.id, gateUnlocked: true };
        },
        async findByAttemptAndUser(id, uid) { const r = results.get(id); return r && r.userId === uid ? clone(r) : null; },
        async listByUser(uid, { skillId = null } = {}) { return Array.from(results.values()).filter((r) => r.userId === uid && (!skillId || r.skillId === skillId)).map(clone); },
      },
      userSkillDifficultyProgress: { async listByUser() { return []; } },
      userLearningActivities: {
        async listByUser(uid) {
          return Array.from(learningActivities.values()).filter((a) => a.userId === uid).map(clone);
        },
        async upsertActivity(uid, activityKey, payload) {
          const key = `${uid}:${activityKey}`;
          const nowIso = new Date().toISOString();
          const row = {
            id: learningActivities.get(key)?.id || uuidv4(),
            userId: uid,
            activityKey,
            skillId: payload.skillId || null,
            topicSlug: payload.topicSlug || '',
            activityType: payload.activityType || 'topic_review',
            title: payload.title || activityKey,
            status: payload.status || 'completed',
            notes: payload.notes || '',
            completedAt: payload.status === 'completed' ? nowIso : null,
            updatedAt: nowIso,
          };
          learningActivities.set(key, row);
          return clone(row);
        },
      },
    })
  );
  app.use(errorHandler);

  const request = (method, path, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const socket = new PassThrough();
      const req = new http.IncomingMessage(socket);
      req.method = method;
      req.url = path;
      req.headers = { 'content-type': 'application/json', ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) };
      const res = new http.ServerResponse(req);
      const chunks = [];
      res.write = (c, e, cb) => { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, e)); cb?.(); return true; };
      res.end = (c, e, cb) => {
        if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, e));
        cb?.();
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null });
      };
      const serialized = body !== undefined ? JSON.stringify(body) : null;
      if (serialized !== null) {
        req.headers['content-length'] = String(Buffer.byteLength(serialized));
      }
      process.nextTick(() => {
        if (serialized !== null) req.push(serialized);
        req.push(null);
      });
      app.handle(req, res, (err) => { if (err) reject(err); });
    });

  return { request };
}

test('Stage 3.1 & 3.2: Pre-submit strips secrets; post-submit review returns complete learning packets', () => {
  const py = SKILL_CATALOG.find((s) => s.slug === 'python');
  const topicLookup = new Map(SKILL_TOPICS.filter((t) => t.skillId === py.id).map((t) => [t.slug, t]));

  const mcq = ASSESSMENT_QUESTIONS.find((q) => q.skillId === py.id && q.questionType === 'mcq');
  const multi = ASSESSMENT_QUESTIONS.find((q) => q.skillId === py.id && q.questionType === 'multi_select');
  const coding = ASSESSMENT_QUESTIONS.find((q) => q.skillId === py.id && q.questionType === 'coding');

  // Pre-submit sanitizer MUST NEVER expose explanations, distractorRationales, or practiceQuestion answers
  for (const q of [mcq, multi, coding]) {
    const cand = sanitizeQuestionForCandidate({ id: 'aq', questionOrder: 0, scoringWeight: q.scoringWeight }, q, topicLookup);
    assert.equal(cand.explanation, undefined);
    assert.equal(cand.distractorRationales, undefined);
    assert.equal(cand.practiceQuestion, undefined);
    assert.equal(cand.answerKey, undefined);
  }

  // Simulate incorrect MCQ choice, incomplete Multi-Select choice, and wrong Coding submission
  const wrongMcqId = mcq.options.find((o) => o.id !== mcq.answerKey.correctOptionId).id;
  const wrongMultiId = multi.options.find((o) => !multi.answerKey.correctOptionIds.includes(o.id)).id;

  const responsesMap = new Map([
    [mcq.id, { questionId: mcq.id, answerPayload: { selectedOptionId: wrongMcqId }, ...evaluateQuestionResponse(mcq, { selectedOptionId: wrongMcqId }) }],
    [multi.id, { questionId: multi.id, answerPayload: { selectedOptionIds: [wrongMultiId] }, ...evaluateQuestionResponse(multi, { selectedOptionIds: [wrongMultiId] }) }],
    [coding.id, { questionId: coding.id, answerPayload: { code: 'def solve():\n    return 999' }, ...evaluateQuestionResponse(coding, { code: 'def solve():\n    return 999' }) }],
  ]);

  const review = buildDetailedQuestionReview(
    [mcq, multi, coding].map((q, idx) => ({
      attemptQuestion: { id: `aq-${idx}`, questionOrder: idx, scoringWeight: q.scoringWeight },
      question: q,
    })),
    responsesMap,
    topicLookup,
    py
  );

  for (const item of review) {
    assert.ok(item.explanation && item.explanation.length > 10);
    assert.ok(item.conceptSummary && item.conceptSummary.length > 10);
    assert.ok(Array.isArray(item.commonMistakes) && item.commonMistakes.length >= 1);
    assert.ok(item.practicalExample && item.practicalExample.length > 5);
    assert.ok(item.practiceQuestion && item.practiceQuestion.prompt);
    assert.ok(Array.isArray(item.learningResources) && item.learningResources.length >= 1);
    assert.equal(item.isCorrect, false);
    assert.ok(item.chosenWrongReason && item.chosenWrongReason.length > 5);
  }
  assert.ok(review[1].wrongSelectedOptionIds.includes(wrongMultiId));
  assert.ok(review[1].missedOptionIds.length >= 1);
  assert.ok(review[2].failedCriteria.length >= 1);
});

test('Stage 3.3 & 3.4: Deterministic 10-section roadmap uses real data, tracks activities, updates goals, and compares attempts', async () => {
  const { request } = createStage3App();
  const py = SKILL_CATALOG.find((s) => s.slug === 'python');
  const headers = { 'x-test-user-id': 'u-roadmap-1' };

  // Unassessed user gets honest "Not Yet Assessed" and ZERO fake strengths
  const emptyRoadmap = generateDeterministicLearningRoadmap({
    careerProfile: { primaryTargetRole: 'Backend Engineer' },
    requirements: [],
    attempts: [],
    results: [],
    skillsById: new Map(SKILL_CATALOG.map((s) => [s.id, s])),
  });
  assert.equal(emptyRoadmap.currentKnowledgeLevel.label, 'Not Yet Assessed');
  assert.equal(emptyRoadmap.currentKnowledgeLevel.averageScorePercent, null);
  assert.equal(emptyRoadmap.strongAreas.length, 0);
  assert.equal(emptyRoadmap.weakAreas.length, 0);

  // Attempt 1 (failed: 0%) then Attempt 2 (passed: 100%)
  await request('POST', '/api/assessments/skills', { headers, body: { skillIds: [py.id], targetDifficulty: 'beginner' } });
  const a1 = await request('POST', `/api/assessments/skills/${py.id}/start`, { headers, body: { difficultyMode: 'beginner' } });
  const a1Sub = await request('POST', `/api/assessments/attempts/${a1.body.attempt.id}/submit`, { headers, body: { answers: [] } });
  assert.equal(a1Sub.status, 200);

  const a2 = await request('POST', `/api/assessments/skills/${py.id}/retake`, { headers, body: { difficultyMode: 'beginner' } });
  assert.equal(a2.status, 201);
  const correctAnswers = a2.body.questions.map((q) => {
    const master = ASSESSMENT_QUESTIONS.find((m) => m.id === q.questionId);
    const k = master.answerKey;
    return {
      questionId: q.questionId,
      answerPayload: k.correctOptionId
        ? { selectedOptionId: k.correctOptionId }
        : k.correctOptionIds
          ? { selectedOptionIds: k.correctOptionIds }
          : k.referenceSolution
            ? { code: k.referenceSolution }
            : { text: k.referenceAnswer },
    };
  });
  const a2Sub = await request('POST', `/api/assessments/attempts/${a2.body.attempt.id}/submit`, { headers, body: { answers: correctAnswers } });
  assert.equal(a2Sub.status, 200);
  assert.ok(a2Sub.body.result.scorePercent >= 70, `Expected pass score, got ${a2Sub.body.result.scorePercent}`);

  const roadmapRes = await request('GET', '/api/assessments/roadmap', { headers });
  assert.equal(roadmapRes.status, 200);
  const rm = roadmapRes.body.roadmap;

  // Verify all 10 sections are populated and project suggestions carry non-fabrication disclaimers
  assert.ok(rm.currentKnowledgeLevel);
  assert.ok(Array.isArray(rm.strongAreas) && rm.strongAreas.length >= 1);
  assert.ok(Array.isArray(rm.weakAreas));
  assert.ok(Array.isArray(rm.topicsRequiringImprovement));
  assert.ok(Array.isArray(rm.recommendedLearningSequence));
  assert.ok(Array.isArray(rm.practicalExercises) && rm.practicalExercises.length >= 1);
  assert.ok(Array.isArray(rm.projectSuggestions) && rm.projectSuggestions.every((p) => p.isSuggestedProject === true));
  assert.ok(Array.isArray(rm.interviewPreparationTasks) && rm.interviewPreparationTasks.length >= 1);
  assert.ok(Array.isArray(rm.recommendedFreeResources) && rm.recommendedFreeResources.every((r) => r.free === true));
  assert.ok(Array.isArray(rm.suggestedReassessmentMilestones) && rm.suggestedReassessmentMilestones.length >= 1);

  // Verify previous vs latest comparison shows positive improvement!
  assert.equal(roadmapRes.body.comparisons.length, 1);
  assert.equal(roadmapRes.body.comparisons[0].trend, 'improved');
  assert.ok(roadmapRes.body.comparisons[0].scoreDelta > 50);

  // Mark a learning activity complete & verify progress increments
  const firstActivity = rm.practicalExercises[0];
  const actRes = await request('PUT', `/api/assessments/roadmap/activities/${encodeURIComponent(firstActivity.activityKey)}`, {
    headers,
    body: {
      skillId: firstActivity.skillId,
      topicSlug: firstActivity.topicSlug,
      activityType: firstActivity.activityType,
      title: firstActivity.title,
      status: 'completed',
      notes: 'Practiced with unit tests cleanly.',
    },
  });
  assert.equal(actRes.status, 200);
  assert.equal(actRes.body.activity.status, 'completed');

  const goalRes = await request('PUT', '/api/assessments/roadmap/goals', {
    headers,
    body: { primaryTargetRole: 'Staff Python Platform Engineer', preferredDifficulty: 'intermediate' },
  });
  assert.equal(goalRes.status, 200);
  assert.equal(goalRes.body.goals.primaryTargetRole, 'Staff Python Platform Engineer');
  assert.ok(goalRes.body.roadmap.progressSummary.completedCount >= 1);
});
