import express from 'express';
import authMiddleware from '../middleware/auth.js';
import { recordSecurityAudit } from '../services/auditLog.service.js';
import adminMiddleware from '../middleware/admin.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { validateBody, validateParams } from '../middleware/validate.js';
import {
  assessmentReadLimiter,
  assessmentStartLimiter,
  assessmentAnswerLimiter,
  assessmentSubmitLimiter,
} from '../middleware/rateLimiters.js';
import AppError from '../shared/errors/AppError.js';
import {
  resumes,
  careerProfiles,
  careerActivities,
  userCustomSkills,
} from '../lib/db.js';
import {
  skillCategories,
  skillCatalog,
  skillTopics,
  assessmentQuestions,
  userSkillRequirements,
  assessmentAttempts,
  assessmentAttemptQuestions,
  assessmentResponses,
  assessmentResults,
  userSkillDifficultyProgress,
  userLearningActivities,
} from '../lib/assessmentDb.js';
import {
  skillIdParamSchema,
  attemptIdParamSchema,
  activityKeyParamSchema,
  customSkillIdParamSchema,
  onboardingSchema,
  addSkillsSchema,
  archiveSkillSchema,
  updateSkillDifficultySchema,
  customSkillSchema,
  upsertLearningActivitySchema,
  updateCareerGoalsSchema,
  startAssessmentSchema,
  saveAnswersSchema,
  submitAssessmentSchema,
  adminSkillCreateSchema,
  adminQuestionCreateSchema,
  recommendDifficultyForExperience,
  defaultYearsForExperienceLevel,
} from '../schemas/assessment.schema.js';
import {
  sanitizeQuestionForCandidate,
  scoreAssessmentAttempt,
  buildDetailedQuestionReview,
} from '../services/assessmentScoring.service.js';
import {
  selectQuestionsWithMetadata,
  buildAttemptQuestionItem,
  computeDifficultyProgressForSkill,
  recommendNextDifficultyLevel,
  recommendDifficultyForSkill,
  mergeSelectedSkillsIntoCareerProfile,
  computeOverallAnalytics,
} from '../services/assessment.service.js';
import {
  generateDeterministicLearningRoadmap,
  buildAttemptComparisons,
} from '../services/learningRoadmap.service.js';
import { evaluateFirstResumeGate } from '../services/assessmentGate.service.js';
import {
  collectSkillEvidence,
  isMissingAssessmentSchemaError,
} from '../services/skillEvidence.service.js';
import {
  SKILL_CATEGORIES,
  SKILL_CATALOG,
} from '../data/assessmentCatalog/categories.js';
import { generateCareerRecommendations } from '../services/careerAssistant.service.js';

const EXPIRY_GRACE_MS = 15_000;

function computeRemainingSeconds(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return null;
  const endMs = new Date(expiresAt).getTime();
  if (Number.isNaN(endMs)) return null;
  return Math.max(0, Math.ceil((endMs - nowMs) / 1000));
}

function isAttemptPastGrace(attempt, nowMs = Date.now()) {
  if (!attempt?.expiresAt) return false;
  const endMs = new Date(attempt.expiresAt).getTime();
  if (Number.isNaN(endMs)) return false;
  return nowMs > endMs + EXPIRY_GRACE_MS;
}

async function safeRecordActivity(repo, payload) {
  try {
    if (repo?.record) await repo.record(payload);
  } catch {
    // Best-effort telemetry logging
  }
}

export function createAssessmentsRouter(deps = {}) {
  const hasCustomMockRepos = Boolean(
    deps.assessmentResults || deps.assessmentAttempts || deps.userSkillRequirements
  );
  const repos = {
    resumes: deps.resumes || resumes,
    careerProfiles: deps.careerProfiles || careerProfiles,
    careerActivities: deps.careerActivities || careerActivities,
    userCustomSkills: deps.userCustomSkills || (hasCustomMockRepos ? null : userCustomSkills),
    skillCategories: deps.skillCategories || skillCategories,
    skillCatalog: deps.skillCatalog || skillCatalog,
    skillTopics: deps.skillTopics || skillTopics,
    assessmentQuestions: deps.assessmentQuestions || assessmentQuestions,
    userSkillRequirements: deps.userSkillRequirements || userSkillRequirements,
    assessmentAttempts: deps.assessmentAttempts || assessmentAttempts,
    assessmentAttemptQuestions: deps.assessmentAttemptQuestions || assessmentAttemptQuestions,
    assessmentResponses: deps.assessmentResponses || assessmentResponses,
    assessmentResults: deps.assessmentResults || assessmentResults,
    userSkillDifficultyProgress:
      deps.userSkillDifficultyProgress || (hasCustomMockRepos ? null : userSkillDifficultyProgress),
    userLearningActivities:
      deps.userLearningActivities || (hasCustomMockRepos ? null : userLearningActivities),
  };
  const authMw = deps.authMiddleware || authMiddleware;
  const adminMw = deps.adminMiddleware || adminMiddleware;
  const readLimiter = deps.assessmentReadLimiter || assessmentReadLimiter;
  const startLimiter = deps.assessmentStartLimiter || assessmentStartLimiter;
  const answerLimiter = deps.assessmentAnswerLimiter || assessmentAnswerLimiter;
  const submitLimiter = deps.assessmentSubmitLimiter || assessmentSubmitLimiter;

  const router = express.Router();

  function buildStaticCatalogMaps() {
    const categories = SKILL_CATEGORIES.filter((c) => c.isActive !== false);
    const categoriesById = new Map(categories.map((c) => [c.id, c]));
    const skills = SKILL_CATALOG.map((s) => ({
      ...s,
      categoryId: categories.find((c) => c.slug === s.categorySlug)?.id || null,
      track: s.track || categories.find((c) => c.slug === s.categorySlug)?.track || 'skill',
      isActive: true,
    }));
    const skillsById = new Map(skills.map((s) => [s.id, s]));
    return { categories, skills, categoriesById, skillsById, migrationRequired: true };
  }

  async function safeAssessmentRead(fn, fallback, onMissingSchema) {
    try {
      return await fn();
    } catch (err) {
      if (isMissingAssessmentSchemaError(err)) {
        if (onMissingSchema) onMissingSchema();
        return fallback;
      }
      throw err;
    }
  }

  async function loadCatalogMaps({ allowStaticFallback = false } = {}) {
    try {
      const [categories, skills] = await Promise.all([
        repos.skillCategories.listActive(),
        repos.skillCatalog.listActive(),
      ]);
      const categoriesById = new Map(categories.map((c) => [c.id, c]));
      const normalizedSkills = skills.map((s) => {
        const cat = categoriesById.get(s.categoryId);
        return {
          ...s,
          track: s.track || cat?.track || 'skill',
        };
      });
      const skillsById = new Map(normalizedSkills.map((s) => [s.id, s]));
      return { categories, skills: normalizedSkills, categoriesById, skillsById, migrationRequired: false };
    } catch (err) {
      if (allowStaticFallback && isMissingAssessmentSchemaError(err)) {
        return buildStaticCatalogMaps();
      }
      throw err;
    }
  }

  async function loadUserGateContext(userId, { allowMissingAssessmentSchema = false } = {}) {
    const countFn = repos.resumes.countTotalHistoryByUserId || repos.resumes.countByUserId;
    let migrationRequired = false;

    const loadRequirements = () =>
      allowMissingAssessmentSchema
        ? safeAssessmentRead(() => repos.userSkillRequirements.listByUser(userId), [], () => {
            migrationRequired = true;
          })
        : repos.userSkillRequirements.listByUser(userId);

    const loadCatalogSafe = async () => {
      const res = await loadCatalogMaps({ allowStaticFallback: allowMissingAssessmentSchema });
      if (res.migrationRequired) migrationRequired = true;
      return res;
    };

    const [careerProfile, requirements, existingResumesCount, catalog] = await Promise.all([
      repos.careerProfiles.findByUser(userId),
      loadRequirements(),
      countFn(userId),
      loadCatalogSafe(),
    ]);
    const gate = evaluateFirstResumeGate({
      careerProfile,
      requirements,
      existingResumesCount,
      skillsById: catalog.skillsById,
    });
    if (migrationRequired) {
      gate.migrationRequired = true;
    }
    return { careerProfile, requirements, existingResumesCount, catalog, gate, migrationRequired };
  }

  function buildVerifiedSkillSuggestions({ requirements = [], results = [], skillsById = new Map(), categoriesById = new Map() } = {}) {
    const bestPassedBySkillId = new Map();
    for (const r of results || []) {
      if (!r?.skillId || !r?.passed) continue;
      const cur = bestPassedBySkillId.get(r.skillId);
      if (!cur || Number(r.scorePercent || 0) >= Number(cur.scorePercent || 0)) {
        bestPassedBySkillId.set(r.skillId, r);
      }
    }

    const suggestions = [];
    for (const req of requirements || []) {
      if (req.isArchived) continue;
      const skill = skillsById.get(req.skillId);
      if (!skill) continue;
      const cat = categoriesById.get(skill.categoryId);
      const track = skill.track || cat?.track || 'skill';
      // General readiness / current affairs assessments do not belong in resume skill tags
      if (track === 'general') continue;

      const passedRes = bestPassedBySkillId.get(req.skillId);
      const isVerified = req.status === 'completed' || Boolean(passedRes);
      if (!isVerified) continue;

      suggestions.push({
        skillId: skill.id,
        slug: skill.slug,
        name: skill.name,
        categoryName: cat?.name || 'Technical',
        skillKind: skill.skillKind || 'technical',
        bestScorePercent: req.bestScorePercent ?? passedRes?.scorePercent ?? null,
        proficiencyLevel: req.bestProficiencyLevel || passedRes?.proficiencyLevel || 'Proficient',
        completedAt: req.completedAt || passedRes?.evaluatedAt || passedRes?.createdAt || null,
      });
    }
    return suggestions;
  }

  async function buildAttemptSessionPayload({ attempt, skill, savedResponses = [], resumed = false }) {
    const [attemptQuestions, topics] = await Promise.all([
      repos.assessmentAttemptQuestions.listByAttempt(attempt.id, attempt.userId),
      repos.skillTopics.listBySkill(skill.id),
    ]);
    const questionIds = attemptQuestions.map((aq) => aq.questionId);
    const questionRows = await repos.assessmentQuestions.findByIds(questionIds);
    const questionById = new Map(questionRows.map((q) => [q.id, q]));
    const topicLookup = new Map(
      (topics.length ? topics : skill.topics || []).map((t) => [t.slug, t])
    );

    const questions = attemptQuestions
      .map((aq) => {
        const qRow = questionById.get(aq.questionId);
        return qRow ? sanitizeQuestionForCandidate(aq, qRow, topicLookup) : null;
      })
      .filter(Boolean);

    const savedAnswers = {};
    for (const r of savedResponses) {
      savedAnswers[r.questionId] = {
        answerPayload: r.answerPayload || {},
        isFlagged: Boolean(r.isFlagged),
        timeSpentSeconds: Number(r.timeSpentSeconds || 0),
        savedAt: r.savedAt,
      };
    }

    return {
      resumed,
      attempt: {
        id: attempt.id,
        skillId: attempt.skillId,
        requirementId: attempt.requirementId,
        attemptNumber: attempt.attemptNumber,
        difficultyMode: attempt.difficultyMode,
        assessmentVersion: attempt.assessmentVersion,
        status: attempt.status,
        questionCount: questions.length,
        currentQuestionIndex: attempt.currentQuestionIndex || 0,
        timeLimitSeconds: attempt.timeLimitSeconds,
        startedAt: attempt.startedAt,
        expiresAt: attempt.expiresAt,
        remainingSeconds: computeRemainingSeconds(attempt.expiresAt),
        poolExhausted: Boolean(attempt?.metadata?.poolExhausted),
        repeatWarning: Boolean(attempt?.metadata?.repeatWarning),
        poolNotice: attempt?.metadata?.poolNotice || null,
      },
      selectionMeta: attempt?.metadata || null,
      skill: {
        id: skill.id,
        slug: skill.slug,
        name: skill.name,
        track: skill.track || 'skill',
        skillKind: skill.skillKind,
        passingScorePercent: skill.passingScorePercent,
        proficiencyThresholds: skill.proficiencyThresholds,
        topics: topics.length ? topics : skill.topics || [],
      },
      instructions: {
        totalQuestions: questions.length,
        timeLimitSeconds: attempt.timeLimitSeconds,
        passingScorePercent: skill.passingScorePercent,
        proficiencyBands: skill.proficiencyThresholds,
        rules: [
          'Answers auto-save continuously; if interrupted, you can resume right where you left off.',
          'Question order and answer options are shuffled uniquely for each attempt.',
          'All scoring runs securely on the server after submission.',
        ],
      },
      questions,
      savedAnswers,
    };
  }

  async function gradeAndSubmitAttempt({ attempt, userId, incomingAnswers = [], acceptIncoming = true }) {
    const [skill, topics, attemptQuestions, existingResponses, careerProfile, skillAttempts, skillResults, diffRows] = await Promise.all([
      repos.skillCatalog.findById(attempt.skillId),
      repos.skillTopics.listBySkill(attempt.skillId),
      repos.assessmentAttemptQuestions.listByAttempt(attempt.id, userId),
      repos.assessmentResponses.listByAttempt(attempt.id, userId),
      repos.careerProfiles.findByUser(userId),
      repos.assessmentAttempts.listByUser(userId, { skillId: attempt.skillId, limit: 100 }),
      repos.assessmentResults.listByUser(userId, { skillId: attempt.skillId, limit: 100 }),
      repos.userSkillDifficultyProgress?.listByUser
        ? repos.userSkillDifficultyProgress.listByUser(userId, { skillId: attempt.skillId })
        : Promise.resolve([]),
    ]);

    if (!skill) {
      throw new AppError({ statusCode: 404, code: 'SKILL_NOT_FOUND', message: 'Skill not found', expose: true });
    }

    const questionRows = await repos.assessmentQuestions.findByIds(
      attemptQuestions.map((aq) => aq.questionId)
    );
    const questionById = new Map(questionRows.map((q) => [q.id, q]));
    const validAttemptQids = new Set(attemptQuestions.map((aq) => aq.questionId));

    const safeIncoming = acceptIncoming
      ? (incomingAnswers || []).filter((ans) => validAttemptQids.has(ans.questionId))
      : [];

    if (acceptIncoming && (incomingAnswers || []).length !== safeIncoming.length) {
      throw new AppError({
        statusCode: 400,
        code: 'INVALID_ATTEMPT_QUESTION',
        message: 'One or more submitted question IDs do not belong to this attempt.',
        expose: true,
      });
    }

    const savedResponsesMap = new Map(existingResponses.map((r) => [r.questionId, r]));
    const orderedItems = attemptQuestions
      .map((aq) => ({ attemptQuestion: aq, question: questionById.get(aq.questionId) }))
      .filter((item) => Boolean(item.question));

    const resolvedTopics = topics.length ? topics : skill.topics || [];
    const { evaluatedResponses, result } = scoreAssessmentAttempt({
      skill,
      topics: resolvedTopics,
      orderedItems,
      savedResponsesMap,
      submittedAnswers: safeIncoming,
      startedAt: attempt.startedAt,
      submittedAt: new Date(),
    });

    const submitOutcome = await repos.assessmentResults.submitAtomic({
      attemptId: attempt.id,
      userId,
      evaluatedResponses,
      result,
      cooldownMinutes: skill.retakeCooldownMinutes || 0,
    });

    const isIdempotent = submitOutcome.statusCode === 'ALREADY_SUBMITTED';
    const [storedResult, committedResponses] = await Promise.all([
      repos.assessmentResults.findByAttemptAndUser(attempt.id, userId),
      isIdempotent ? repos.assessmentResponses.listByAttempt(attempt.id, userId) : Promise.resolve(evaluatedResponses),
    ]);

    const finalResult = storedResult || { id: submitOutcome.resultId, attemptId: attempt.id, skillId: skill.id, ...result };

    if (submitOutcome.statusCode === 'SUBMITTED') {
      await safeRecordActivity(repos.careerActivities, {
        userId,
        activityType: result.passed ? 'skill_assessment_passed' : 'skill_assessment_completed',
        entityType: 'assessment_result',
        entityId: finalResult.id || attempt.id,
        title: `${result.passed ? 'Passed' : 'Completed'} ${skill.name} assessment (${result.scorePercent}% · ${result.proficiencyLevel})`,
        metadata: {
          skillId: skill.id,
          skillSlug: skill.slug,
          difficultyMode: attempt.difficultyMode,
          scorePercent: result.scorePercent,
          proficiencyLevel: result.proficiencyLevel,
          passed: result.passed,
        },
      });
    }

    const topicLookup = new Map(resolvedTopics.map((t) => [t.slug, t]));
    const reviewResponses =
      isIdempotent && Array.isArray(committedResponses) && committedResponses.length > 0
        ? committedResponses
        : evaluatedResponses;
    const finalResponsesMap = new Map(reviewResponses.map((r) => [r.questionId, r]));
    const detailedReview = buildDetailedQuestionReview(orderedItems, finalResponsesMap, topicLookup, skill);

    const updatedAttempts = [
      ...skillAttempts.map((a) => (a.id === attempt.id ? { ...a, status: 'submitted', submittedAt: finalResult.createdAt || new Date().toISOString() } : a)),
    ];
    const updatedResults = skillResults.some((r) => r.attemptId === attempt.id)
      ? skillResults
      : [finalResult, ...skillResults];
    const difficultyProgress = computeDifficultyProgressForSkill({
      skillId: skill.id,
      attempts: updatedAttempts,
      results: updatedResults,
      storedProgressRows: diffRows,
    });
    const nextRec = recommendDifficultyForSkill({
      experienceLevel: careerProfile?.experienceLevel || '',
      difficultyProgress,
      skillResults: updatedResults,
    });

    const { gate } = await loadUserGateContext(userId);

    return {
      idempotent: isIdempotent,
      result: finalResult,
      skill,
      detailedReview,
      difficultyProgress,
      recommendedNextLevel: nextRec.recommendedDifficulty,
      nextRecommendedDifficulty: nextRec.recommendedDifficulty,
      nextDifficultyReason: nextRec.reason,
      gate,
    };
  }

  // ==================== 1. SKILL & GENERAL READINESS CATALOG DISCOVERY ====================
  router.get(
    '/catalog',
    authMw,
    readLimiter,
    asyncHandler(async (req, res) => {
      const kind = String(req.query.kind || '').trim();
      const track = String(req.query.track || '').trim().toLowerCase();
      const categorySlug = String(req.query.category || '').trim().toLowerCase();
      const search = String(req.query.search || '').trim().toLowerCase();

      const { categories, skills, categoriesById, migrationRequired } = await loadCatalogMaps({
        allowStaticFallback: true,
      });
      const filteredCategories = categories.filter((c) => {
        if (track && ['skill', 'general'].includes(track)) {
          return (c.track || 'skill') === track;
        }
        return true;
      });
      const filtered = skills
        .map((s) => {
          const cat = categoriesById.get(s.categoryId);
          return {
            ...s,
            track: s.track || cat?.track || 'skill',
            categorySlug: cat?.slug || '',
            categoryName: cat?.name || '',
          };
        })
        .filter((s) => {
          if (track && ['skill', 'general'].includes(track) && s.track !== track) return false;
          if (kind && ['technical', 'non_technical'].includes(kind) && s.skillKind !== kind) return false;
          if (categorySlug && s.categorySlug.toLowerCase() !== categorySlug) return false;
          if (search) {
            const matchesName = s.name.toLowerCase().includes(search);
            const matchesDesc = s.description.toLowerCase().includes(search);
            const matchesTopic = (s.topics || []).some((t) => t.name.toLowerCase().includes(search));
            if (!matchesName && !matchesDesc && !matchesTopic) return false;
          }
          return true;
        });

      res.json({
        ok: true,
        migrationRequired: Boolean(migrationRequired),
        categories: filteredCategories,
        skills: filtered,
      });
    })
  );

  // ==================== 2. OPTIONAL ASSESSMENT STATUS ====================
  router.get(
    '/gate',
    authMw,
    readLimiter,
    asyncHandler(async (req, res) => {
      const { gate, migrationRequired } = await loadUserGateContext(req.user.id, {
        allowMissingAssessmentSchema: true,
      });
      res.json({ ok: true, migrationRequired: Boolean(migrationRequired), gate });
    })
  );

  // ==================== 3. CAREER ONBOARDING (OPTIONAL & SKIPPABLE) ====================
  router.get(
    '/onboarding',
    authMw,
    readLimiter,
    asyncHandler(async (req, res) => {
      const { careerProfile, requirements, catalog, gate, migrationRequired } = await loadUserGateContext(req.user.id, {
        allowMissingAssessmentSchema: true,
      });
      const recommendedDifficulty = recommendDifficultyForExperience(careerProfile?.experienceLevel || '');

      res.json({
        ok: true,
        migrationRequired: Boolean(migrationRequired),
        onboarding: {
          completed: Boolean(careerProfile?.onboardingCompletedAt),
          skipped: Boolean(careerProfile?.onboardingSkippedAt || careerProfile?.discoveryStatus === 'skipped'),
          discoveryStatus: gate.discoveryStatus,
          completedAt: careerProfile?.onboardingCompletedAt || null,
          skippedAt: careerProfile?.onboardingSkippedAt || null,
          careerObjective: careerProfile?.careerObjective || careerProfile?.summary || '',
          primaryTargetRole:
            careerProfile?.primaryTargetRole || careerProfile?.targetRoles?.[0] || careerProfile?.headline || '',
          targetRoles: careerProfile?.targetRoles || [],
          careerInterests: careerProfile?.careerInterests || [],
          educationLevel: careerProfile?.educationLevel || '',
          experienceLevel: careerProfile?.experienceLevel || '',
          yearsExperience: careerProfile?.yearsExperience ?? null,
          preferredDifficulty: careerProfile?.preferredDifficulty || recommendedDifficulty,
          selectedSkillIds: requirements.filter((r) => !r.isArchived).map((r) => r.skillId),
          recommendedDifficulty,
        },
        requirements: requirements.filter((r) => !r.isArchived),
        categories: catalog.categories,
        skills: catalog.skills,
        gate,
      });
    })
  );

  router.post(
    '/onboarding/skip',
    authMw,
    readLimiter,
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      let updatedProfile = null;
      if (typeof repos.careerProfiles.skipOnboarding === 'function') {
        updatedProfile = await repos.careerProfiles.skipOnboarding(userId);
      } else {
        const existing = await repos.careerProfiles.findByUser(userId);
        updatedProfile = await repos.careerProfiles.upsert(userId, {
          ...(existing || {}),
          discoveryStatus: existing?.onboardingCompletedAt ? 'completed' : 'skipped',
          onboardingSkippedAt: existing?.onboardingSkippedAt || new Date().toISOString(),
        });
      }

      await safeRecordActivity(repos.careerActivities, {
        userId,
        activityType: 'career_onboarding_skipped',
        entityType: 'career_profile',
        entityId: updatedProfile?.id || userId,
        title: 'Skipped career discovery to open Resume Builder',
      });

      const { gate } = await loadUserGateContext(userId);
      res.json({
        ok: true,
        skipped: true,
        onboarding: {
          completed: Boolean(updatedProfile?.onboardingCompletedAt),
          skipped: Boolean(updatedProfile?.onboardingSkippedAt || updatedProfile?.discoveryStatus === 'skipped'),
          discoveryStatus: gate.discoveryStatus,
          skippedAt: updatedProfile?.onboardingSkippedAt || null,
        },
        gate,
      });
    })
  );

  router.put(
    '/onboarding',
    authMw,
    readLimiter,
    validateBody(onboardingSchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const body = req.body;
      if (body.skip) {
        const existing = await repos.careerProfiles.findByUser(userId);
        const skippedProfile =
          typeof repos.careerProfiles.skipOnboarding === 'function'
            ? await repos.careerProfiles.skipOnboarding(userId)
            : await repos.careerProfiles.upsert(userId, {
                ...(existing || {}),
                discoveryStatus: existing?.onboardingCompletedAt ? 'completed' : 'skipped',
                onboardingSkippedAt: existing?.onboardingSkippedAt || new Date().toISOString(),
              });
        const { gate } = await loadUserGateContext(userId);
        return res.json({
          ok: true,
          skipped: true,
          onboarding: {
            completed: Boolean(skippedProfile?.onboardingCompletedAt),
            skipped: true,
            discoveryStatus: gate.discoveryStatus,
            skippedAt: skippedProfile?.onboardingSkippedAt || null,
          },
          requirements: await repos.userSkillRequirements.listByUser(userId),
          gate,
        });
      }

      const uniqueSkillIds = Array.from(new Set(body.selectedSkillIds || []));

      const [selectedSkills, catalog, existingProfile] = await Promise.all([
        uniqueSkillIds.length ? repos.skillCatalog.findByIds(uniqueSkillIds) : Promise.resolve([]),
        loadCatalogMaps(),
        repos.careerProfiles.findByUser(userId),
      ]);

      if (selectedSkills.length !== uniqueSkillIds.length) {
        const foundSet = new Set(selectedSkills.map((s) => s.id));
        const missingIds = uniqueSkillIds.filter((id) => !foundSet.has(id));
        throw new AppError({
          statusCode: 400,
          code: 'INVALID_SKILL_SELECTION',
          message: `One or more selected skills are invalid or inactive: ${missingIds.join(', ')}`,
          expose: true,
        });
      }

      const resolvedPrimaryRole = body.primaryTargetRole || existingProfile?.primaryTargetRole || '';
      const targetRoles = Array.from(
        new Set([resolvedPrimaryRole, ...(body.targetRoles || [])].filter(Boolean))
      ).slice(0, 12);

      const resolvedExperienceLevel = body.experienceLevel || existingProfile?.experienceLevel || '';
      const resolvedEducationLevel = body.educationLevel || existingProfile?.educationLevel || '';
      const resolvedObjective = body.careerObjective || existingProfile?.careerObjective || '';
      const resolvedInterests = Array.from(
        new Set([...(existingProfile?.careerInterests || []), ...(body.careerInterests || [])].filter(Boolean))
      ).slice(0, 20);
      const resolvedDifficulty =
        body.preferredDifficulty ||
        recommendDifficultyForExperience(resolvedExperienceLevel) ||
        existingProfile?.preferredDifficulty ||
        'beginner';

      const resolvedYears =
        body.yearsExperience !== undefined && body.yearsExperience !== null
          ? body.yearsExperience
          : existingProfile?.yearsExperience ?? defaultYearsForExperienceLevel(resolvedExperienceLevel);

      const skillTrackSelections = selectedSkills.filter((s) => {
        const cat = catalog.categoriesById.get(s.categoryId);
        return (s.track || cat?.track || 'skill') !== 'general';
      });
      const nextProfileSkills =
        body.syncToCareerProfile && skillTrackSelections.length > 0
          ? mergeSelectedSkillsIntoCareerProfile(existingProfile || {}, skillTrackSelections, catalog.categoriesById)
          : existingProfile?.skills;

      const updatedProfile = await repos.careerProfiles.upsertOnboarding(userId, {
        careerObjective: resolvedObjective,
        primaryTargetRole: resolvedPrimaryRole,
        targetRoles,
        careerInterests: resolvedInterests,
        educationLevel: resolvedEducationLevel,
        experienceLevel: resolvedExperienceLevel,
        preferredDifficulty: resolvedDifficulty,
        yearsExperience: resolvedYears,
        ...(nextProfileSkills !== undefined ? { skills: nextProfileSkills } : {}),
      });

      const requirements = selectedSkills.length > 0
        ? await repos.userSkillRequirements.ensureSkillsForUser(
            userId,
            selectedSkills,
            {
              source: 'onboarding',
              isRequired: true,
              targetDifficulty: resolvedDifficulty,
              updateExistingDifficulty: Boolean(body.preferredDifficulty),
            }
          )
        : await repos.userSkillRequirements.listByUser(userId);

      await safeRecordActivity(repos.careerActivities, {
        userId,
        activityType: 'career_onboarding_completed',
        entityType: 'career_profile',
        entityId: updatedProfile.id,
        title: resolvedPrimaryRole
          ? `Saved career discovery for ${resolvedPrimaryRole} (${selectedSkills.length} skill${selectedSkills.length === 1 ? '' : 's'})`
          : `Saved career discovery (${selectedSkills.length} skill${selectedSkills.length === 1 ? '' : 's'})`,
        metadata: {
          experienceLevel: resolvedExperienceLevel,
          educationLevel: resolvedEducationLevel,
          preferredDifficulty: resolvedDifficulty,
          skills: selectedSkills.map((s) => s.slug),
        },
      });

      const { gate } = await loadUserGateContext(userId);

      res.json({
        ok: true,
        onboarding: {
          completed: Boolean(updatedProfile.onboardingCompletedAt),
          skipped: Boolean(updatedProfile.onboardingSkippedAt),
          discoveryStatus: gate.discoveryStatus,
          completedAt: updatedProfile.onboardingCompletedAt,
          careerObjective: updatedProfile.careerObjective,
          primaryTargetRole: updatedProfile.primaryTargetRole,
          targetRoles: updatedProfile.targetRoles,
          careerInterests: updatedProfile.careerInterests || resolvedInterests,
          educationLevel: updatedProfile.educationLevel,
          experienceLevel: updatedProfile.experienceLevel,
          preferredDifficulty: updatedProfile.preferredDifficulty || resolvedDifficulty,
          yearsExperience: updatedProfile.yearsExperience,
          selectedSkillIds: requirements.filter((r) => !r.isArchived).map((r) => r.skillId),
          recommendedDifficulty: recommendDifficultyForExperience(resolvedExperienceLevel),
        },
        requirements: requirements.filter((r) => !r.isArchived),
        gate,
      });
    })
  );

  // ==================== 4. SKILL MANAGEMENT, DIFFICULTY, ARCHIVE/RESTORE & CUSTOM SKILLS ====================
  router.post(
    '/skills',
    authMw,
    readLimiter,
    validateBody(addSkillsSchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const uniqueIds = Array.from(new Set(req.body.skillIds));
      const [selectedSkills, catalog, existingProfile] = await Promise.all([
        repos.skillCatalog.findByIds(uniqueIds),
        loadCatalogMaps(),
        repos.careerProfiles.findByUser(userId),
      ]);

      if (selectedSkills.length !== uniqueIds.length) {
        throw new AppError({
          statusCode: 400,
          code: 'INVALID_SKILL_SELECTION',
          message: 'One or more selected skills are invalid or inactive.',
          expose: true,
        });
      }

      const resolvedTargetDifficulty =
        req.body.targetDifficulty ||
        existingProfile?.preferredDifficulty ||
        recommendDifficultyForExperience(existingProfile?.experienceLevel || '') ||
        'beginner';

      const requirements = await repos.userSkillRequirements.ensureSkillsForUser(
        userId,
        selectedSkills,
        {
          source: 'catalog',
          isRequired: true,
          targetDifficulty: resolvedTargetDifficulty,
          updateExistingDifficulty: Boolean(req.body.targetDifficulty),
        }
      );

      const skillTrackSelections = selectedSkills.filter((s) => {
        const cat = catalog.categoriesById.get(s.categoryId);
        return (s.track || cat?.track || 'skill') !== 'general';
      });
      if (req.body.syncToCareerProfile && existingProfile && skillTrackSelections.length > 0) {
        const mergedSkills = mergeSelectedSkillsIntoCareerProfile(
          existingProfile,
          skillTrackSelections,
          catalog.categoriesById
        );
        await repos.careerProfiles.upsert(userId, {
          ...existingProfile,
          skills: mergedSkills,
        });
      }

      await safeRecordActivity(repos.careerActivities, {
        userId,
        activityType: 'assessment_skills_added',
        entityType: 'skill_requirement',
        title: `Added ${selectedSkills.map((s) => s.name).join(', ')} to skill assessments`,
      });

      const { gate } = await loadUserGateContext(userId);
      res.status(201).json({ ok: true, requirements: requirements.filter((r) => !r.isArchived), gate });
    })
  );

  router.delete(
    '/skills/:skillId',
    authMw,
    readLimiter,
    validateParams(skillIdParamSchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const { skillId } = req.params;
      const { requirements } = await loadUserGateContext(userId);

      const target = requirements.find((r) => r.skillId === skillId);
      if (!target) {
        throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Skill requirement not found', expose: true });
      }

      if (target.status !== 'pending' || target.attemptsCount > 0) {
        throw new AppError({
          statusCode: 409,
          code: 'ASSESSMENT_HISTORY_LOCKED',
          message:
            target.attemptsCount > 0
              ? 'Skills with submitted assessment history cannot be deleted. You can archive this skill without losing history.'
              : 'Skills with an active or completed assessment cannot be deleted. You can archive this skill instead.',
          expose: true,
        });
      }

      if (typeof repos.assessmentAttempts?.listByUser === 'function') {
        const userAttempts = await repos.assessmentAttempts.listByUser(userId, { skillId, limit: 50 });
        if (Array.isArray(userAttempts) && userAttempts.some((a) => a.skillId === skillId)) {
          throw new AppError({
            statusCode: 409,
            code: 'ASSESSMENT_HISTORY_LOCKED',
            message: 'Skills with started or submitted assessment attempts cannot be deleted. Use archive instead.',
            expose: true,
          });
        }
      }

      const removed = await repos.userSkillRequirements.removePendingByUserAndSkill(userId, skillId);
      if (!removed) {
        throw new AppError({
          statusCode: 409,
          code: 'SKILL_CANNOT_BE_REMOVED',
          message: 'Only unstarted pending skills can be removed.',
          expose: true,
        });
      }

      const next = await loadUserGateContext(userId);
      res.json({
        ok: true,
        removed,
        requirements: next.requirements.filter((r) => !r.isArchived),
        archivedRequirements: next.requirements.filter((r) => r.isArchived),
        gate: next.gate,
      });
    })
  );

  router.post(
    '/skills/:skillId/archive',
    authMw,
    readLimiter,
    validateParams(skillIdParamSchema),
    validateBody(archiveSkillSchema.optional()),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const { skillId } = req.params;
      const isArchived = req.body?.isArchived !== undefined ? Boolean(req.body.isArchived) : true;
      const existing = await repos.userSkillRequirements.findByUserAndSkill(userId, skillId);
      if (!existing) {
        throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Skill requirement not found', expose: true });
      }
      if (!repos.userSkillRequirements.setArchivedState) {
        throw new AppError({
          statusCode: 503,
          code: 'ASSESSMENT_MIGRATION_REQUIRED',
          message: 'Skill archive state requires migration 014.',
          expose: true,
        });
      }
      const updated = await repos.userSkillRequirements.setArchivedState(userId, skillId, isArchived);
      await safeRecordActivity(repos.careerActivities, {
        userId,
        activityType: isArchived ? 'assessment_skill_archived' : 'assessment_skill_restored',
        entityType: 'skill_requirement',
        entityId: updated?.id || skillId,
        title: `${isArchived ? 'Archived' : 'Restored'} skill in Career Intelligence (assessment history preserved)`,
        metadata: { skillId, isArchived },
      });
      const next = await loadUserGateContext(userId);
      res.json({
        ok: true,
        requirement: updated,
        requirements: next.requirements.filter((r) => !r.isArchived),
        archivedRequirements: next.requirements.filter((r) => r.isArchived),
        gate: next.gate,
      });
    })
  );

  router.post(
    '/skills/:skillId/restore',
    authMw,
    readLimiter,
    validateParams(skillIdParamSchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const { skillId } = req.params;
      const existing = await repos.userSkillRequirements.findByUserAndSkill(userId, skillId);
      if (!existing) {
        throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Skill requirement not found', expose: true });
      }
      const updated = repos.userSkillRequirements.setArchivedState
        ? await repos.userSkillRequirements.setArchivedState(userId, skillId, false)
        : existing;
      const next = await loadUserGateContext(userId);
      res.json({
        ok: true,
        requirement: updated,
        requirements: next.requirements.filter((r) => !r.isArchived),
        archivedRequirements: next.requirements.filter((r) => r.isArchived),
        gate: next.gate,
      });
    })
  );

  router.patch(
    '/skills/:skillId/difficulty',
    authMw,
    readLimiter,
    validateParams(skillIdParamSchema),
    validateBody(updateSkillDifficultySchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const { skillId } = req.params;
      const { targetDifficulty } = req.body;

      const existing = await repos.userSkillRequirements.findByUserAndSkill(userId, skillId);
      if (!existing) {
        throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Skill requirement not found', expose: true });
      }

      const updated = repos.userSkillRequirements.updateTargetDifficulty
        ? await repos.userSkillRequirements.updateTargetDifficulty(userId, skillId, targetDifficulty)
        : (await repos.userSkillRequirements.ensureSkillsForUser(
            userId,
            [{ id: skillId }],
            { targetDifficulty, updateExistingDifficulty: true }
          )).find((r) => r.skillId === skillId);

      const { requirements, gate } = await loadUserGateContext(userId);
      res.json({
        ok: true,
        requirement: updated,
        requirements: requirements.filter((r) => !r.isArchived),
        gate,
      });
    })
  );

  // ---- Custom Self-Reported Skills (strictly distinct from verified assessments) ----
  router.get(
    '/custom-skills',
    authMw,
    readLimiter,
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const items = repos.userCustomSkills?.listByUser
        ? await safeAssessmentRead(() => repos.userCustomSkills.listByUser(userId, { includeArchived: true }), [])
        : [];
      res.json({ ok: true, customSkills: items });
    })
  );

  router.post(
    '/custom-skills',
    authMw,
    readLimiter,
    validateBody(customSkillSchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      if (!repos.userCustomSkills?.upsertCustomSkill) {
        throw new AppError({ statusCode: 503, code: 'ASSESSMENT_MIGRATION_REQUIRED', message: 'Custom skills require migration 014.', expose: true });
      }
      const created = await repos.userCustomSkills.upsertCustomSkill(userId, req.body);
      const customSkillsList = await repos.userCustomSkills.listByUser(userId, { includeArchived: true });
      res.status(201).json({ ok: true, customSkill: created, customSkills: customSkillsList });
    })
  );

  router.post(
    '/custom-skills/:id/archive',
    authMw,
    readLimiter,
    validateParams(customSkillIdParamSchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      if (!repos.userCustomSkills?.setArchivedState) {
        throw new AppError({ statusCode: 503, code: 'ASSESSMENT_MIGRATION_REQUIRED', message: 'Custom skills require migration 014.', expose: true });
      }
      const updated = await repos.userCustomSkills.setArchivedState(req.params.id, userId, true);
      if (!updated) throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Custom skill not found', expose: true });
      res.json({ ok: true, customSkill: updated });
    })
  );

  router.post(
    '/custom-skills/:id/restore',
    authMw,
    readLimiter,
    validateParams(customSkillIdParamSchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      if (!repos.userCustomSkills?.setArchivedState) {
        throw new AppError({ statusCode: 503, code: 'ASSESSMENT_MIGRATION_REQUIRED', message: 'Custom skills require migration 014.', expose: true });
      }
      const updated = await repos.userCustomSkills.setArchivedState(req.params.id, userId, false);
      if (!updated) throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Custom skill not found', expose: true });
      res.json({ ok: true, customSkill: updated });
    })
  );

  router.delete(
    '/custom-skills/:id',
    authMw,
    readLimiter,
    validateParams(customSkillIdParamSchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      if (!repos.userCustomSkills?.removeByIdAndUser) {
        throw new AppError({ statusCode: 503, code: 'ASSESSMENT_MIGRATION_REQUIRED', message: 'Custom skills require migration 014.', expose: true });
      }
      const deleted = await repos.userCustomSkills.removeByIdAndUser(req.params.id, userId);
      if (!deleted) throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Custom skill not found', expose: true });
      res.json({ ok: true, deleted });
    })
  );

  // ==================== 5. CAREER INTELLIGENCE DASHBOARD & RESUME SUGGESTIONS ====================
  router.get(
    '/dashboard',
    authMw,
    readLimiter,
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      let migrationRequired = false;
      const onMigration = () => { migrationRequired = true; };
      const [
        { careerProfile, requirements, catalog, gate, migrationRequired: gateMigration },
        results,
        attempts,
        difficultyProgressRows,
        userResumes,
        customSkillsList,
        learningActivities,
      ] = await Promise.all([
        loadUserGateContext(userId, { allowMissingAssessmentSchema: true }),
        safeAssessmentRead(() => repos.assessmentResults.listByUser(userId), [], onMigration),
        safeAssessmentRead(() => repos.assessmentAttempts.listByUser(userId, { limit: 100 }), [], onMigration),
        repos.userSkillDifficultyProgress?.listByUser
          ? safeAssessmentRead(() => repos.userSkillDifficultyProgress.listByUser(userId), [], onMigration)
          : Promise.resolve([]),
        repos.resumes?.find
          ? Promise.resolve(repos.resumes.find({ userId }, { limit: 50 })).catch(() => [])
          : Promise.resolve([]),
        repos.userCustomSkills?.listByUser
          ? safeAssessmentRead(() => repos.userCustomSkills.listByUser(userId, { includeArchived: true }), [], onMigration)
          : Promise.resolve([]),
        repos.userLearningActivities?.listByUser
          ? safeAssessmentRead(() => repos.userLearningActivities.listByUser(userId), [], onMigration)
          : Promise.resolve([]),
      ]);
      if (gateMigration) migrationRequired = true;

      const activeReqs = (requirements || []).filter((r) => !r.isArchived);
      const archivedReqs = (requirements || []).filter((r) => r.isArchived);

      const analytics = computeOverallAnalytics({
        requirements: activeReqs,
        results,
        attempts,
        difficultyProgressRows,
        skillsById: catalog.skillsById,
        categoriesById: catalog.categoriesById,
        experienceLevel: careerProfile?.experienceLevel || '',
      });
      const archivedAnalytics = archivedReqs.length
        ? computeOverallAnalytics({
            requirements: archivedReqs,
            results,
            attempts,
            difficultyProgressRows,
            skillsById: catalog.skillsById,
            categoriesById: catalog.categoriesById,
            experienceLevel: careerProfile?.experienceLevel || '',
          })
        : { requirements: [] };

      const resumesList = Array.isArray(userResumes) ? userResumes : [];
      const primaryResume = resumesList[0] || null;

      // Combine profile self-reported skills + custom skills solely for unverified/self-reported display
      const combinedProfileForEvidence = {
        ...(careerProfile || {}),
        skills: [
          ...(Array.isArray(careerProfile?.skills) ? careerProfile.skills : []),
          ...customSkillsList
            .filter((c) => !c.isArchived)
            .map((c) => ({ category: c.category || 'Custom', items: [c.name] })),
        ],
      };

      const skillEvidence = collectSkillEvidence({
        profile: combinedProfileForEvidence,
        resume: primaryResume,
        requirements: activeReqs,
        results,
        catalog: Array.from(catalog.skillsById?.values?.() || []),
        categories: Array.from(catalog.categoriesById?.values?.() || []),
      });
      const recommendations = generateCareerRecommendations({
        profile: careerProfile || {},
        resumes: resumesList,
        skillEvidence,
        assessmentResults: results,
      });
      const roadmap = generateDeterministicLearningRoadmap({
        careerProfile: careerProfile || {},
        requirements: activeReqs,
        attempts,
        results,
        difficultyProgressRows,
        skillsById: catalog.skillsById,
        learningActivities,
      });
      const resumeSuggestions = buildVerifiedSkillSuggestions({
        requirements,
        results,
        skillsById: catalog.skillsById,
        categoriesById: catalog.categoriesById,
      });

      const activeAttemptsBySkill = {};
      for (const att of attempts) {
        if (att.status === 'in_progress' && !isAttemptPastGrace(att)) {
          activeAttemptsBySkill[att.skillId] = {
            id: att.id,
            difficultyMode: att.difficultyMode,
            startedAt: att.startedAt,
            expiresAt: att.expiresAt,
            remainingSeconds: computeRemainingSeconds(att.expiresAt),
            currentQuestionIndex: att.currentQuestionIndex,
            questionCount: att.questionCount,
          };
        }
      }

      const attemptById = new Map(attempts.map((a) => [a.id, a]));
      res.json({
        ok: true,
        migrationRequired: Boolean(migrationRequired),
        gate,
        onboarding: {
          completed: Boolean(careerProfile?.onboardingCompletedAt),
          skipped: Boolean(careerProfile?.onboardingSkippedAt || careerProfile?.discoveryStatus === 'skipped'),
          discoveryStatus: gate.discoveryStatus,
          careerObjective: careerProfile?.careerObjective || '',
          primaryTargetRole: careerProfile?.primaryTargetRole || careerProfile?.targetRoles?.[0] || '',
          educationLevel: careerProfile?.educationLevel || '',
          experienceLevel: careerProfile?.experienceLevel || '',
          preferredDifficulty: careerProfile?.preferredDifficulty || recommendDifficultyForExperience(careerProfile?.experienceLevel || ''),
          recommendedDifficulty: recommendDifficultyForExperience(careerProfile?.experienceLevel || ''),
        },
        ...analytics,
        archivedRequirements: archivedAnalytics.requirements,
        customSkills: customSkillsList,
        skillEvidence,
        recommendations,
        roadmap,
        resumeSuggestions,
        resumes: resumesList.map((r) => ({
          id: r.id,
          title: r.title || 'Untitled Resume',
          templateId: r.templateId || r.template || 'executive',
          updatedAt: r.updatedAt,
        })),
        activeAttemptsBySkill,
        recentResults: results.slice(0, 15).map((r) => {
          const skillObj = catalog.skillsById.get(r.skillId);
          return {
            ...r,
            difficultyMode: attemptById.get(r.attemptId)?.difficultyMode || 'comprehensive',
            skillName: skillObj?.name || 'Skill',
            skillSlug: skillObj?.slug || '',
            track: skillObj?.track || 'skill',
          };
        }),
      });
    })
  );

  router.get(
    '/resume-suggestions',
    authMw,
    readLimiter,
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const [{ requirements, catalog }, results, userResumes] = await Promise.all([
        loadUserGateContext(userId, { allowMissingAssessmentSchema: true }),
        safeAssessmentRead(() => repos.assessmentResults.listByUser(userId), []),
        repos.resumes?.find
          ? Promise.resolve(repos.resumes.find({ userId }, { limit: 50 })).catch(() => [])
          : Promise.resolve([]),
      ]);
      const verifiedSkills = buildVerifiedSkillSuggestions({
        requirements,
        results,
        skillsById: catalog.skillsById,
        categoriesById: catalog.categoriesById,
      });
      res.json({
        ok: true,
        verifiedSkills,
        resumes: (Array.isArray(userResumes) ? userResumes : []).map((r) => ({
          id: r.id,
          title: r.title || 'Untitled Resume',
          templateId: r.templateId || r.template || 'executive',
          updatedAt: r.updatedAt,
        })),
      });
    })
  );

  // ==================== 6. START / RESUME / RETAKE ASSESSMENT ====================
  async function handleStartOrRetake(req, res, { isRetake = false } = {}) {
    const userId = req.user.id;
    const { skillId } = req.params;
    const skill = await repos.skillCatalog.findById(skillId);
    if (!skill || !skill.isActive) {
      throw new AppError({ statusCode: 404, code: 'SKILL_NOT_FOUND', message: 'Skill not found or inactive', expose: true });
    }

    const explicitDifficulty = req.body?.difficultyMode || null;
    const shouldAbandonActive = Boolean(req.body?.forceNew || req.body?.abandonActive);

    const [careerProfile, reqListInitial, recentAttempts, skillResults, diffProgressRows] = await Promise.all([
      repos.careerProfiles.findByUser(userId),
      repos.userSkillRequirements.listByUser(userId),
      repos.assessmentAttempts.listByUser(userId, { skillId: skill.id, limit: 20 }),
      repos.assessmentResults.listByUser(userId, { skillId: skill.id, limit: 20 }),
      repos.userSkillDifficultyProgress?.listByUser
        ? repos.userSkillDifficultyProgress.listByUser(userId, { skillId: skill.id })
        : Promise.resolve([]),
    ]);

    let reqList = reqListInitial;
    let requirement = reqList.find((r) => r.skillId === skillId);

    const difficultyProgress = computeDifficultyProgressForSkill({
      skillId: skill.id,
      attempts: recentAttempts,
      results: skillResults,
      storedProgressRows: diffProgressRows,
    });
    const recommendedFromEngine = recommendDifficultyForSkill({
      experienceLevel: careerProfile?.experienceLevel || '',
      difficultyProgress,
      skillResults,
    });

    const resolvedDefaultDifficulty =
      explicitDifficulty ||
      requirement?.targetDifficulty ||
      recommendedFromEngine.recommendedDifficulty ||
      careerProfile?.preferredDifficulty ||
      recommendDifficultyForExperience(careerProfile?.experienceLevel || '') ||
      'beginner';

    if (!requirement) {
      reqList = await repos.userSkillRequirements.ensureSkillsForUser(
        userId,
        [skill],
        {
          source: 'catalog',
          isRequired: true,
          targetDifficulty: resolvedDefaultDifficulty,
        }
      );
      requirement = reqList.find((r) => r.skillId === skillId);
    } else if (
      explicitDifficulty &&
      requirement.status === 'pending' &&
      requirement.attemptsCount === 0 &&
      requirement.targetDifficulty !== explicitDifficulty &&
      repos.userSkillRequirements.updateTargetDifficulty
    ) {
      requirement = await repos.userSkillRequirements.updateTargetDifficulty(userId, skill.id, explicitDifficulty);
    }

    if (isRetake && requirement.attemptsCount === 0) {
      throw new AppError({
        statusCode: 400,
        code: 'NO_PRIOR_ATTEMPT',
        message: 'No completed attempt exists yet. Use start to take this assessment.',
        expose: true,
      });
    }

    const difficultyMode = resolvedDefaultDifficulty;

    // Handle active unsubmitted attempts explicitly rather than silently forcing a mismatched difficulty
    const activeInProgress = (recentAttempts || []).find(
      (a) => a.status === 'in_progress' && !isAttemptPastGrace(a)
    );
    if (!isRetake && activeInProgress) {
      if (shouldAbandonActive && repos.assessmentAttempts.abandonAttempt) {
        await repos.assessmentAttempts.abandonAttempt(activeInProgress.id, userId);
      } else if (explicitDifficulty && activeInProgress.difficultyMode !== difficultyMode) {
        throw new AppError({
          statusCode: 409,
          code: 'ACTIVE_ATTEMPT_DIFFERENT_DIFFICULTY',
          message: `You already have an unsubmitted ${activeInProgress.difficultyMode} attempt in progress for ${skill.name}. Resume it or abandon it to start ${difficultyMode}.`,
          expose: true,
          details: {
            activeAttemptId: activeInProgress.id,
            activeDifficultyMode: activeInProgress.difficultyMode,
            requestedDifficultyMode: difficultyMode,
          },
        });
      }
    }

    const [questionPool, historyResult] = await Promise.all([
      repos.assessmentQuestions.listActiveReviewedBySkill(skill.id),
      repos.assessmentAttempts.listUserQuestionHistory
        ? repos.assessmentAttempts.listUserQuestionHistory(userId, skill.id)
        : repos.assessmentAttempts.listRecentlySeenQuestionIds(userId, skill.id),
    ]);

    const selectionSeed = `${userId}:${skill.id}:${recentAttempts.length + 1}:${difficultyMode}`;
    const { questions: selectedQuestions, selectionMeta } = selectQuestionsWithMetadata({
      skill,
      questionPool,
      difficultyMode,
      requestedCount: skill.defaultQuestionCount,
      recentlySeenQuestionIds: historyResult instanceof Set ? historyResult : new Set(),
      userQuestionHistory: historyResult instanceof Map ? historyResult : null,
      selectionSeed,
    });

    if (selectedQuestions.length === 0) {
      throw new AppError({
        statusCode: 503,
        code: 'QUESTION_POOL_EMPTY',
        message: `No reviewed active questions are currently available for ${skill.name} (${difficultyMode}).`,
        expose: true,
      });
    }

    const questionItems = selectedQuestions.map((q) => buildAttemptQuestionItem(q, selectionSeed));

    const startRes = await repos.assessmentAttempts.startAtomic({
      userId,
      requirementId: requirement.id,
      skillId: skill.id,
      difficultyMode,
      assessmentVersion: skill.assessmentVersion || 1,
      timeLimitSeconds: skill.defaultTimeLimitSeconds ?? 900,
      cooldownMinutes: skill.retakeCooldownMinutes ?? 0,
      questionIds: selectedQuestions.map((q) => q.id),
      questionItems,
      metadata: selectionMeta,
    });

    if (startRes.conflictCode === 'RETAKE_COOLDOWN') {
      throw new AppError({
        statusCode: 429,
        code: 'RETAKE_COOLDOWN',
        message: `Retake cooldown active. Please wait ${startRes.retryAfterSeconds} seconds before retaking.`,
        expose: true,
        details: { retryAfterSeconds: startRes.retryAfterSeconds },
      });
    }

    if (startRes.conflictCode || !startRes.attemptId) {
      throw new AppError({
        statusCode: 400,
        code: startRes.conflictCode || 'CANNOT_START_ASSESSMENT',
        message: 'Could not initialize assessment attempt.',
        expose: true,
      });
    }

    if (isRetake && startRes.resumed) {
      throw new AppError({
        statusCode: 409,
        code: 'ACTIVE_ATTEMPT_EXISTS',
        message: 'An assessment attempt is already in progress for this skill. Resume or submit it first.',
        expose: true,
        details: { activeAttemptId: startRes.attemptId },
      });
    }

    const [attempt, savedResponses] = await Promise.all([
      repos.assessmentAttempts.findByIdAndUser(startRes.attemptId, userId),
      repos.assessmentResponses.listByAttempt(startRes.attemptId, userId),
    ]);

    const payload = await buildAttemptSessionPayload({
      attempt,
      skill,
      savedResponses,
      resumed: startRes.resumed,
    });

    res.status(startRes.resumed ? 200 : 201).json({
      ok: true,
      ...payload,
      recommendedDifficulty: recommendedFromEngine.recommendedDifficulty,
      recommendationReason: recommendedFromEngine.reason,
    });
  }

  router.post(
    '/skills/:skillId/start',
    authMw,
    startLimiter,
    validateParams(skillIdParamSchema),
    validateBody(startAssessmentSchema),
    asyncHandler(async (req, res) => handleStartOrRetake(req, res, { isRetake: false }))
  );

  router.post(
    '/skills/:skillId/retake',
    authMw,
    startLimiter,
    validateParams(skillIdParamSchema),
    validateBody(startAssessmentSchema),
    asyncHandler(async (req, res) => handleStartOrRetake(req, res, { isRetake: true }))
  );

  // ==================== 7. RESUME / ABANDON / SAVE ANSWERS / SUBMIT ====================
  router.get(
    '/attempts/:attemptId',
    authMw,
    readLimiter,
    validateParams(attemptIdParamSchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const attempt = await repos.assessmentAttempts.findByIdAndUser(req.params.attemptId, userId);
      if (!attempt) {
        throw new AppError({ statusCode: 404, code: 'ATTEMPT_NOT_FOUND', message: 'Assessment attempt not found', expose: true });
      }

      if (attempt.status === 'submitted') {
        const result = await repos.assessmentResults.findByAttemptAndUser(attempt.id, userId);
        return res.json({
          ok: true,
          status: 'submitted',
          redirectToResult: true,
          attempt,
          result,
        });
      }

      if (attempt.status === 'in_progress' && isAttemptPastGrace(attempt)) {
        const autoGraded = await gradeAndSubmitAttempt({
          attempt,
          userId,
          incomingAnswers: [],
          acceptIncoming: false,
        });
        return res.json({
          ok: true,
          status: 'submitted',
          expiredAutoSubmitted: true,
          redirectToResult: true,
          ...autoGraded,
        });
      }

      if (attempt.status !== 'in_progress') {
        throw new AppError({
          statusCode: 409,
          code: 'ATTEMPT_CLOSED',
          message: `This assessment attempt is ${attempt.status} and cannot be resumed.`,
          expose: true,
        });
      }

      const [skill, savedResponses] = await Promise.all([
        repos.skillCatalog.findById(attempt.skillId),
        repos.assessmentResponses.listByAttempt(attempt.id, userId),
      ]);
      if (!skill) {
        throw new AppError({ statusCode: 404, code: 'SKILL_NOT_FOUND', message: 'Skill not found', expose: true });
      }

      const payload = await buildAttemptSessionPayload({
        attempt,
        skill,
        savedResponses,
        resumed: true,
      });

      res.json({ ok: true, status: 'in_progress', ...payload });
    })
  );

  router.post(
    '/attempts/:attemptId/abandon',
    authMw,
    readLimiter,
    validateParams(attemptIdParamSchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const attempt = await repos.assessmentAttempts.findByIdAndUser(req.params.attemptId, userId);
      if (!attempt) {
        throw new AppError({ statusCode: 404, code: 'ATTEMPT_NOT_FOUND', message: 'Assessment attempt not found', expose: true });
      }
      if (attempt.status !== 'in_progress') {
        throw new AppError({
          statusCode: 409,
          code: 'ATTEMPT_CLOSED',
          message: `Cannot abandon attempt with status '${attempt.status}'. Completed results are always preserved.`,
          expose: true,
        });
      }

      const abandoned = repos.assessmentAttempts.abandonAttempt
        ? await repos.assessmentAttempts.abandonAttempt(attempt.id, userId)
        : null;
      const { gate } = await loadUserGateContext(userId);
      res.json({ ok: true, abandoned: Boolean(abandoned || true), attemptId: attempt.id, gate });
    })
  );

  router.put(
    '/attempts/:attemptId/answers',
    authMw,
    answerLimiter,
    validateParams(attemptIdParamSchema),
    validateBody(saveAnswersSchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const attempt = await repos.assessmentAttempts.findByIdAndUser(req.params.attemptId, userId);
      if (!attempt) {
        throw new AppError({ statusCode: 404, code: 'ATTEMPT_NOT_FOUND', message: 'Assessment attempt not found', expose: true });
      }
      if (attempt.status !== 'in_progress') {
        throw new AppError({
          statusCode: 409,
          code: 'ATTEMPT_ALREADY_SUBMITTED',
          message: 'Cannot save answers on a closed or submitted assessment attempt.',
          expose: true,
        });
      }
      if (isAttemptPastGrace(attempt)) {
        throw new AppError({
          statusCode: 409,
          code: 'ATTEMPT_EXPIRED',
          message: 'Time limit has expired. Please submit your saved responses.',
          expose: true,
        });
      }

      const attemptQuestions = await repos.assessmentAttemptQuestions.listByAttempt(attempt.id, userId);
      const validQids = new Set(attemptQuestions.map((aq) => aq.questionId));
      for (const ans of req.body.answers || []) {
        if (!validQids.has(ans.questionId)) {
          throw new AppError({
            statusCode: 400,
            code: 'INVALID_ATTEMPT_QUESTION',
            message: 'Answer references a question not assigned to this attempt.',
            expose: true,
          });
        }
      }

      const saveRes = await repos.assessmentResponses.saveAnswersAtomic({
        attemptId: attempt.id,
        userId,
        currentQuestionIndex: req.body.currentQuestionIndex,
        answers: req.body.answers || [],
      });

      if (saveRes.statusCode === 'ATTEMPT_EXPIRED') {
        throw new AppError({ statusCode: 409, code: 'ATTEMPT_EXPIRED', message: 'Assessment timer expired.', expose: true });
      }
      if (saveRes.statusCode !== 'SAVED') {
        throw new AppError({ statusCode: 409, code: saveRes.statusCode, message: 'Unable to save answers.', expose: true });
      }

      res.json({
        ok: true,
        savedCount: saveRes.savedCount,
        remainingSeconds: computeRemainingSeconds(attempt.expiresAt),
        savedAt: new Date().toISOString(),
      });
    })
  );

  router.post(
    '/attempts/:attemptId/submit',
    authMw,
    submitLimiter,
    validateParams(attemptIdParamSchema),
    validateBody(submitAssessmentSchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const attempt = await repos.assessmentAttempts.findByIdAndUser(req.params.attemptId, userId);
      if (!attempt) {
        throw new AppError({ statusCode: 404, code: 'ATTEMPT_NOT_FOUND', message: 'Assessment attempt not found', expose: true });
      }

      if (attempt.status === 'submitted') {
        const [existingResult, skill, topics, attemptQuestions, existingResponses, gateCtx, careerProfile, skillAttempts, skillResults, diffRows] = await Promise.all([
          repos.assessmentResults.findByAttemptAndUser(attempt.id, userId),
          repos.skillCatalog.findById(attempt.skillId),
          repos.skillTopics.listBySkill(attempt.skillId),
          repos.assessmentAttemptQuestions.listByAttempt(attempt.id, userId),
          repos.assessmentResponses.listByAttempt(attempt.id, userId),
          loadUserGateContext(userId),
          repos.careerProfiles.findByUser(userId),
          repos.assessmentAttempts.listByUser(userId, { skillId: attempt.skillId, limit: 100 }),
          repos.assessmentResults.listByUser(userId, { skillId: attempt.skillId, limit: 100 }),
          repos.userSkillDifficultyProgress?.listByUser
            ? repos.userSkillDifficultyProgress.listByUser(userId, { skillId: attempt.skillId })
            : Promise.resolve([]),
        ]);
        const questionRows = await repos.assessmentQuestions.findByIds(
          attemptQuestions.map((aq) => aq.questionId)
        );
        const questionById = new Map(questionRows.map((q) => [q.id, q]));
        const orderedItems = attemptQuestions
          .map((aq) => ({ attemptQuestion: aq, question: questionById.get(aq.questionId) }))
          .filter((item) => Boolean(item.question));
        const resolvedTopics = topics.length ? topics : skill?.topics || [];
        const topicLookup = new Map(resolvedTopics.map((t) => [t.slug, t]));
        const responsesMap = new Map(existingResponses.map((r) => [r.questionId, r]));
        const detailedReview = buildDetailedQuestionReview(orderedItems, responsesMap, topicLookup, skill || {});
        const difficultyProgress = computeDifficultyProgressForSkill({
          skillId: attempt.skillId,
          attempts: skillAttempts,
          results: skillResults,
          storedProgressRows: diffRows,
        });
        const nextRec = recommendDifficultyForSkill({
          experienceLevel: careerProfile?.experienceLevel || '',
          difficultyProgress,
          skillResults,
        });

        return res.json({
          ok: true,
          idempotent: true,
          result: existingResult,
          skill,
          detailedReview,
          difficultyProgress,
          recommendedNextLevel: nextRec.recommendedDifficulty,
          nextRecommendedDifficulty: nextRec.recommendedDifficulty,
          nextDifficultyReason: nextRec.reason,
          gate: gateCtx.gate,
        });
      }

      if (attempt.status !== 'in_progress' && attempt.status !== 'expired') {
        throw new AppError({
          statusCode: 409,
          code: 'ATTEMPT_CLOSED',
          message: 'Assessment attempt cannot be submitted.',
          expose: true,
        });
      }

      const pastGrace = isAttemptPastGrace(attempt);
      const outcome = await gradeAndSubmitAttempt({
        attempt,
        userId,
        incomingAnswers: req.body.answers || [],
        acceptIncoming: !pastGrace,
      });

      res.json({
        ok: true,
        expiredAutoSubmitted: pastGrace,
        ...outcome,
      });
    })
  );

  // ==================== 8. RESULT DETAIL & HISTORY ====================
  router.get(
    '/attempts/:attemptId/result',
    authMw,
    readLimiter,
    validateParams(attemptIdParamSchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const attempt = await repos.assessmentAttempts.findByIdAndUser(req.params.attemptId, userId);
      if (!attempt) {
        throw new AppError({ statusCode: 404, code: 'ATTEMPT_NOT_FOUND', message: 'Assessment attempt not found', expose: true });
      }
      if (attempt.status !== 'submitted') {
        throw new AppError({
          statusCode: 409,
          code: 'ATTEMPT_NOT_SUBMITTED',
          message: 'Assessment results are available only after submission.',
          expose: true,
        });
      }

      const [result, skill, topics, attemptQuestions, responses, requirement, skillAttempts, skillResults, diffRows, careerProfile] = await Promise.all([
        repos.assessmentResults.findByAttemptAndUser(attempt.id, userId),
        repos.skillCatalog.findById(attempt.skillId),
        repos.skillTopics.listBySkill(attempt.skillId),
        repos.assessmentAttemptQuestions.listByAttempt(attempt.id, userId),
        repos.assessmentResponses.listByAttempt(attempt.id, userId),
        repos.userSkillRequirements.findByUserAndSkill(userId, attempt.skillId),
        repos.assessmentAttempts.listByUser(userId, { skillId: attempt.skillId, limit: 100 }),
        repos.assessmentResults.listByUser(userId, { skillId: attempt.skillId, limit: 100 }),
        repos.userSkillDifficultyProgress?.listByUser
          ? repos.userSkillDifficultyProgress.listByUser(userId, { skillId: attempt.skillId })
          : Promise.resolve([]),
        repos.careerProfiles.findByUser(userId),
      ]);

      if (!result || !skill) {
        throw new AppError({ statusCode: 404, code: 'RESULT_NOT_FOUND', message: 'Assessment result not found', expose: true });
      }

      const questionRows = await repos.assessmentQuestions.findByIds(
        attemptQuestions.map((aq) => aq.questionId)
      );
      const questionById = new Map(questionRows.map((q) => [q.id, q]));
      const orderedItems = attemptQuestions
        .map((aq) => ({ attemptQuestion: aq, question: questionById.get(aq.questionId) }))
        .filter((i) => Boolean(i.question));

      const responsesMap = new Map(responses.map((r) => [r.questionId, r]));
      const resolvedTopics = topics.length ? topics : skill.topics || [];
      const topicLookup = new Map(resolvedTopics.map((t) => [t.slug, t]));

      const detailedReview = buildDetailedQuestionReview(orderedItems, responsesMap, topicLookup, skill);
      const difficultyProgress = computeDifficultyProgressForSkill({
        skillId: skill.id,
        attempts: skillAttempts,
        results: skillResults,
        storedProgressRows: diffRows,
      });
      const nextRec = recommendDifficultyForSkill({
        experienceLevel: careerProfile?.experienceLevel || '',
        difficultyProgress,
        skillResults,
      });
      const roadmap = generateDeterministicLearningRoadmap({
        careerProfile: careerProfile || {},
        requirements: requirement ? [requirement] : [],
        attempts: skillAttempts,
        results: skillResults,
        difficultyProgressRows: diffRows,
        skillsById: new Map([[skill.id, skill]]),
        learningActivities: [],
      });
      const { gate } = await loadUserGateContext(userId);

      const cooldownActive = Boolean(
        requirement?.nextRetakeEligibleAt && new Date(requirement.nextRetakeEligibleAt).getTime() > Date.now()
      );

      res.json({
        ok: true,
        attempt,
        result,
        skill,
        requirement,
        difficultyProgress,
        recommendedNextLevel: nextRec.recommendedDifficulty,
        nextRecommendedDifficulty: nextRec.recommendedDifficulty,
        nextDifficultyReason: nextRec.reason,
        roadmap,
        retake: {
          eligible: !cooldownActive,
          nextRetakeEligibleAt: requirement?.nextRetakeEligibleAt || null,
          cooldownRemainingSeconds: cooldownActive
            ? Math.max(0, Math.ceil((new Date(requirement.nextRetakeEligibleAt).getTime() - Date.now()) / 1000))
            : 0,
        },
        detailedReview,
        gate,
      });
    })
  );

  // ==================== 9. LEARNING ROADMAP, PROGRESS & ATTEMPT COMPARISON ====================
  router.get(
    '/roadmap',
    authMw,
    readLimiter,
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      let migrationRequired = false;
      const onMigration = () => { migrationRequired = true; };
      const [{ careerProfile, requirements, catalog, gate, migrationRequired: gateMigration }, results, attempts, diffRows, activities] = await Promise.all([
        loadUserGateContext(userId, { allowMissingAssessmentSchema: true }),
        safeAssessmentRead(() => repos.assessmentResults.listByUser(userId), [], onMigration),
        safeAssessmentRead(() => repos.assessmentAttempts.listByUser(userId, { limit: 100 }), [], onMigration),
        repos.userSkillDifficultyProgress?.listByUser
          ? safeAssessmentRead(() => repos.userSkillDifficultyProgress.listByUser(userId), [], onMigration)
          : Promise.resolve([]),
        repos.userLearningActivities?.listByUser
          ? safeAssessmentRead(() => repos.userLearningActivities.listByUser(userId), [], onMigration)
          : Promise.resolve([]),
      ]);
      if (gateMigration) migrationRequired = true;

      const roadmap = generateDeterministicLearningRoadmap({
        careerProfile: careerProfile || {},
        requirements: (requirements || []).filter((r) => !r.isArchived),
        attempts,
        results,
        difficultyProgressRows: diffRows,
        skillsById: catalog.skillsById,
        learningActivities: activities,
      });
      const comparisons = buildAttemptComparisons({
        attempts,
        results,
        skillsById: catalog.skillsById,
      });

      res.json({ ok: true, migrationRequired: Boolean(migrationRequired), roadmap, comparisons, gate });
    })
  );

  router.put(
    '/roadmap/activities/:activityKey',
    authMw,
    readLimiter,
    validateParams(activityKeyParamSchema),
    validateBody(upsertLearningActivitySchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const { activityKey } = req.params;
      if (!repos.userLearningActivities?.upsertActivity) {
        throw new AppError({
          statusCode: 503,
          code: 'ASSESSMENT_MIGRATION_REQUIRED',
          message: 'Learning activity progress persistence is unavailable until migration 014 is applied.',
          expose: true,
        });
      }
      const saved = await repos.userLearningActivities.upsertActivity(userId, activityKey, {
        skillId: req.body.skillId || null,
        topicSlug: req.body.topicSlug || '',
        activityType: req.body.activityType || 'topic_review',
        title: req.body.title || activityKey,
        status: req.body.status,
        notes: req.body.notes || '',
      });

      await safeRecordActivity(repos.careerActivities, {
        userId,
        activityType: 'learning_activity_updated',
        entityType: 'learning_activity',
        entityId: saved.id,
        title: `${req.body.status === 'completed' ? 'Completed' : 'Updated'} learning activity: ${saved.title}`,
      });

      res.json({ ok: true, activity: saved });
    })
  );

  router.put(
    '/roadmap/goals',
    authMw,
    readLimiter,
    validateBody(updateCareerGoalsSchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const existingProfile = (await repos.careerProfiles.findByUser(userId)) || {};
      const nextPrimaryRole =
        req.body.primaryTargetRole !== undefined
          ? req.body.primaryTargetRole
          : existingProfile.primaryTargetRole || '';
      const nextTargetRoles =
        req.body.targetRoles !== undefined
          ? req.body.targetRoles
          : nextPrimaryRole
            ? Array.from(new Set([nextPrimaryRole, ...(existingProfile.targetRoles || [])]))
            : existingProfile.targetRoles || [];
      const nextExpLevel =
        req.body.experienceLevel !== undefined
          ? req.body.experienceLevel
          : existingProfile.experienceLevel || '';
      const nextDifficulty =
        req.body.preferredDifficulty !== undefined
          ? req.body.preferredDifficulty
          : existingProfile.preferredDifficulty || recommendDifficultyForExperience(nextExpLevel);

      const upsertFn = repos.careerProfiles.upsert || repos.careerProfiles.upsertOnboarding;
      const updatedProfile = await upsertFn(userId, {
        ...existingProfile,
        careerObjective:
          req.body.careerObjective !== undefined
            ? req.body.careerObjective
            : existingProfile.careerObjective || '',
        primaryTargetRole: nextPrimaryRole,
        targetRoles: nextTargetRoles,
        careerInterests:
          req.body.careerInterests !== undefined
            ? req.body.careerInterests
            : existingProfile.careerInterests || [],
        experienceLevel: nextExpLevel,
        educationLevel:
          req.body.educationLevel !== undefined
            ? req.body.educationLevel
            : existingProfile.educationLevel || '',
        preferredDifficulty: nextDifficulty,
      });

      const [{ requirements, catalog, gate }, results, attempts, diffRows, activities] = await Promise.all([
        loadUserGateContext(userId),
        repos.assessmentResults.listByUser(userId),
        repos.assessmentAttempts.listByUser(userId, { limit: 100 }),
        repos.userSkillDifficultyProgress?.listByUser
          ? repos.userSkillDifficultyProgress.listByUser(userId)
          : Promise.resolve([]),
        repos.userLearningActivities?.listByUser
          ? repos.userLearningActivities.listByUser(userId)
          : Promise.resolve([]),
      ]);

      const roadmap = generateDeterministicLearningRoadmap({
        careerProfile: updatedProfile,
        requirements: (requirements || []).filter((r) => !r.isArchived),
        attempts,
        results,
        difficultyProgressRows: diffRows,
        skillsById: catalog.skillsById,
        learningActivities: activities,
      });

      res.json({ ok: true, goals: roadmap.goals, roadmap, gate });
    })
  );

  router.get(
    '/compare',
    authMw,
    readLimiter,
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const skillId = req.query.skillId ? String(req.query.skillId).trim() : null;
      if (skillId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(skillId)) {
        throw new AppError({ statusCode: 400, code: 'INVALID_SKILL_ID', message: 'Invalid skillId query parameter', expose: true });
      }
      let migrationRequired = false;
      const onMigration = () => { migrationRequired = true; };
      const [attempts, results, catalog] = await Promise.all([
        safeAssessmentRead(() => repos.assessmentAttempts.listByUser(userId, { skillId, limit: 100 }), [], onMigration),
        safeAssessmentRead(() => repos.assessmentResults.listByUser(userId, { skillId, limit: 100 }), [], onMigration),
        loadCatalogMaps({ allowStaticFallback: true }),
      ]);
      if (catalog.migrationRequired) migrationRequired = true;
      const comparisons = buildAttemptComparisons({
        attempts,
        results,
        skillsById: catalog.skillsById,
      });
      res.json({ ok: true, migrationRequired: Boolean(migrationRequired), comparisons });
    })
  );

  router.get(
    '/history',
    authMw,
    readLimiter,
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const skillId = req.query.skillId ? String(req.query.skillId).trim() : null;
      if (skillId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(skillId)) {
        throw new AppError({ statusCode: 400, code: 'INVALID_SKILL_ID', message: 'Invalid skillId query parameter', expose: true });
      }

      let historyMigrationRequired = false;
      const onHistoryMigration = () => { historyMigrationRequired = true; };
      const [attempts, results, catalog] = await Promise.all([
        safeAssessmentRead(() => repos.assessmentAttempts.listByUser(userId, { skillId, limit: 100 }), [], onHistoryMigration),
        safeAssessmentRead(() => repos.assessmentResults.listByUser(userId, { skillId, limit: 100 }), [], onHistoryMigration),
        loadCatalogMaps({ allowStaticFallback: true }),
      ]);
      if (catalog.migrationRequired) historyMigrationRequired = true;

      const resultByAttemptId = new Map(results.map((r) => [r.attemptId, r]));
      const history = attempts.map((att) => {
        const skill = catalog.skillsById.get(att.skillId);
        const result = resultByAttemptId.get(att.id) || null;
        return {
          attemptId: att.id,
          skillId: att.skillId,
          skillName: skill?.name || 'Skill',
          skillSlug: skill?.slug || '',
          track: skill?.track || 'skill',
          attemptNumber: att.attemptNumber,
          difficultyMode: att.difficultyMode,
          assessmentVersion: att.assessmentVersion,
          status: att.status,
          startedAt: att.startedAt,
          submittedAt: att.submittedAt,
          durationSeconds: result?.durationSeconds ?? att.durationSeconds ?? 0,
          result: result
            ? {
                id: result.id,
                scorePercent: result.scorePercent,
                proficiencyLevel: result.proficiencyLevel,
                passed: result.passed,
                answeredQuestions: result.answeredQuestions,
                totalQuestions: result.totalQuestions,
                correctQuestions: result.correctQuestions,
              }
            : null,
        };
      });

      res.json({ ok: true, migrationRequired: Boolean(historyMigrationRequired), history });
    })
  );

  // ==================== 10. ADMIN SCALABLE CATALOG EXTENSIBILITY ====================
  router.post(
    '/admin/skills',
    authMw,
    adminMw,
    validateBody(adminSkillCreateSchema),
    asyncHandler(async (req, res) => {
      const category = await repos.skillCategories.findById(req.body.categoryId);
      if (!category) {
        throw new AppError({ statusCode: 404, code: 'CATEGORY_NOT_FOUND', message: 'Skill category not found', expose: true });
      }
      const created = await repos.skillCatalog.upsertSkill(req.body);
      await recordSecurityAudit({
        userId: req.user.id,
        actorId: req.user.id,
        eventType: 'ADMIN_ACTION',
        req,
        metadata: { action: 'upsert_skill', skillId: created?.id, slug: req.body.slug },
      });
      res.status(201).json({ ok: true, skill: created });
    })
  );

  router.post(
    '/admin/questions',
    authMw,
    adminMw,
    validateBody(adminQuestionCreateSchema),
    asyncHandler(async (req, res) => {
      const skill = await repos.skillCatalog.findById(req.body.skillId);
      if (!skill) {
        throw new AppError({ statusCode: 404, code: 'SKILL_NOT_FOUND', message: 'Skill not found', expose: true });
      }
      const topics = await repos.skillTopics.listBySkill(skill.id);
      const topic = topics.find((t) => t.slug === req.body.topicSlug);
      if (!topic) {
        throw new AppError({ statusCode: 400, code: 'TOPIC_NOT_FOUND', message: 'Topic does not belong to target skill', expose: true });
      }
      const created = await repos.assessmentQuestions.createQuestion({
        ...req.body,
        topicId: topic.id,
      });
      await recordSecurityAudit({
        userId: req.user.id,
        actorId: req.user.id,
        eventType: 'ADMIN_ACTION',
        req,
        metadata: { action: 'create_question', skillId: skill.id, questionId: created?.id },
      });
      res.status(201).json({ ok: true, question: created });
    })
  );

  return router;
}

export default createAssessmentsRouter();
