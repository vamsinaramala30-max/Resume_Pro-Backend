import express from 'express';
import authMiddleware from '../middleware/auth.js';
import { recordSecurityAudit } from '../services/auditLog.service.js';
import adminMiddleware from '../middleware/admin.js';
import {
  adminAuthMiddleware,
  requirePermission as defaultRequirePermission,
} from '../middleware/adminAuth.js';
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
  professionalDomains,
  professionalRoles,
  roleSkillMappings,
} from '../lib/assessmentDb.js';
import {
  PROFESSIONAL_DOMAINS,
  PROFESSIONAL_ROLES,
  ROLE_SKILL_MAPPINGS,
} from '../data/assessmentCatalog/categories.js';
import {
  skillIdParamSchema,
  attemptIdParamSchema,
  onboardingSchema,
  addSkillsSchema,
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
  selectQuestionsForAttempt,
  mergeSelectedSkillsIntoCareerProfile,
  computeOverallAnalytics,
} from '../services/assessment.service.js';
import { evaluateFirstResumeGate } from '../services/assessmentGate.service.js';
import { collectSkillEvidence } from '../services/skillEvidence.service.js';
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
  const repos = {
    resumes: deps.resumes || resumes,
    careerProfiles: deps.careerProfiles || careerProfiles,
    careerActivities: deps.careerActivities || careerActivities,
    skillCategories: deps.skillCategories || skillCategories,
    skillCatalog: deps.skillCatalog || skillCatalog,
    skillTopics: deps.skillTopics || skillTopics,
    professionalDomains: deps.professionalDomains || professionalDomains,
    professionalRoles: deps.professionalRoles || professionalRoles,
    roleSkillMappings: deps.roleSkillMappings || roleSkillMappings,
    assessmentQuestions: deps.assessmentQuestions || assessmentQuestions,
    userSkillRequirements: deps.userSkillRequirements || userSkillRequirements,
    assessmentAttempts: deps.assessmentAttempts || assessmentAttempts,
    assessmentAttemptQuestions: deps.assessmentAttemptQuestions || assessmentAttemptQuestions,
    assessmentResponses: deps.assessmentResponses || assessmentResponses,
    assessmentResults: deps.assessmentResults || assessmentResults,
  };
  const authMw = deps.authMiddleware || authMiddleware;
  const legacyAdminMode = Boolean(deps.adminMiddleware && !deps.adminAuthMiddleware);
  const adminMw = deps.adminAuthMiddleware || deps.adminMiddleware || adminAuthMiddleware;
  const requireAdminPerm = (code) => {
    if (deps.requirePermission) return deps.requirePermission(code);
    if (legacyAdminMode) return (req, res, next) => next();
    return defaultRequirePermission(code);
  };
  const readLimiter = deps.assessmentReadLimiter || assessmentReadLimiter;
  const startLimiter = deps.assessmentStartLimiter || assessmentStartLimiter;
  const answerLimiter = deps.assessmentAnswerLimiter || assessmentAnswerLimiter;
  const submitLimiter = deps.assessmentSubmitLimiter || assessmentSubmitLimiter;

  const router = express.Router();

  async function loadCatalogMaps() {
    const [categories, skills, domains, roles, roleMappings] = await Promise.all([
      repos.skillCategories.listActive(),
      repos.skillCatalog.listActive(),
      typeof repos.professionalDomains?.listActive === 'function'
        ? repos.professionalDomains.listActive().catch(() => PROFESSIONAL_DOMAINS)
        : Promise.resolve(PROFESSIONAL_DOMAINS),
      typeof repos.professionalRoles?.listActive === 'function'
        ? repos.professionalRoles.listActive().catch(() => PROFESSIONAL_ROLES)
        : Promise.resolve(PROFESSIONAL_ROLES),
      typeof repos.roleSkillMappings?.listActive === 'function'
        ? repos.roleSkillMappings.listActive().catch(() => ROLE_SKILL_MAPPINGS)
        : Promise.resolve(ROLE_SKILL_MAPPINGS),
    ]);
    const categoriesById = new Map(categories.map((c) => [c.id, c]));
    const domainsById = new Map(domains.map((d) => [d.id, d]));
    const domainsBySlug = new Map(domains.map((d) => [d.slug, d]));
    const rolesBySlug = new Map(roles.map((r) => [r.slug, r]));
    const enrichedSkills = skills.map((s) => {
      const cat = categoriesById.get(s.categoryId);
      const dom = domainsBySlug.get(s.domainSlug);
      return {
        ...s,
        categorySlug: cat?.slug || s.categorySlug || '',
        categoryName: cat?.name || '',
        domainSlug: s.domainSlug || dom?.slug || 'software-development',
        domainName: dom?.name || '',
        assessmentEligible: s.assessmentEligible !== false,
      };
    });
    const skillsById = new Map(enrichedSkills.map((s) => [s.id, s]));
    const enrichedRoles = roles.map((r) => {
      const dom = domainsById.get(r.domainId) || domainsBySlug.get(r.domainSlug);
      return {
        ...r,
        domainSlug: dom?.slug || r.domainSlug || '',
        domainName: dom?.name || '',
      };
    });
    return {
      categories,
      skills: enrichedSkills,
      domains,
      roles: enrichedRoles,
      roleMappings,
      categoriesById,
      skillsById,
      domainsBySlug,
      rolesBySlug,
    };
  }

  async function loadUserGateContext(userId) {
    const countFn = repos.resumes.countTotalHistoryByUserId || repos.resumes.countByUserId;
    const [careerProfile, requirements, existingResumesCount, catalog] = await Promise.all([
      repos.careerProfiles.findByUser(userId),
      repos.userSkillRequirements.listByUser(userId),
      countFn(userId),
      loadCatalogMaps(),
    ]);
    const gate = evaluateFirstResumeGate({
      careerProfile,
      requirements,
      existingResumesCount,
      skillsById: catalog.skillsById,
    });
    return { careerProfile, requirements, existingResumesCount, catalog, gate };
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
      },
      skill: {
        id: skill.id,
        slug: skill.slug,
        name: skill.name,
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
          'Each question may carry different scoring weights based on complexity.',
          'All scoring runs securely on the server after submission.',
        ],
      },
      questions,
      savedAnswers,
    };
  }

  async function gradeAndSubmitAttempt({ attempt, userId, incomingAnswers = [], acceptIncoming = true }) {
    const [skill, topics, attemptQuestions, existingResponses] = await Promise.all([
      repos.skillCatalog.findById(attempt.skillId),
      repos.skillTopics.listBySkill(attempt.skillId),
      repos.assessmentAttemptQuestions.listByAttempt(attempt.id, userId),
      repos.assessmentResponses.listByAttempt(attempt.id, userId),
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

    if (submitOutcome.statusCode === 'SUBMITTED') {
      await safeRecordActivity(repos.careerActivities, {
        userId,
        activityType: result.passed ? 'skill_assessment_passed' : 'skill_assessment_completed',
        entityType: 'assessment_result',
        entityId: storedResult?.id || submitOutcome.resultId || attempt.id,
        title: `${result.passed ? 'Passed' : 'Completed'} ${skill.name} assessment (${result.scorePercent}% · ${result.proficiencyLevel})`,
        metadata: {
          skillId: skill.id,
          skillSlug: skill.slug,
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
    const detailedReview = buildDetailedQuestionReview(orderedItems, finalResponsesMap, topicLookup);

    const { gate } = await loadUserGateContext(userId);

    return {
      idempotent: isIdempotent,
      result: storedResult || { id: submitOutcome.resultId, attemptId: attempt.id, skillId: skill.id, ...result },
      skill,
      detailedReview,
      gate,
    };
  }

  // ==================== 1. SKILL CATALOG DISCOVERY ====================
  router.get(
    '/catalog',
    authMw,
    readLimiter,
    asyncHandler(async (req, res) => {
      const kind = String(req.query.kind || '').trim();
      const categorySlug = String(req.query.category || '').trim().toLowerCase();
      const domainSlug = String(req.query.domain || '').trim().toLowerCase();
      const roleSlug = String(req.query.role || '').trim().toLowerCase();
      const search = String(req.query.search || '').trim().toLowerCase();

      const { categories, skills, domains, roles, roleMappings, rolesBySlug } = await loadCatalogMaps();
      const targetRole = roleSlug ? rolesBySlug.get(roleSlug) : null;
      const roleSkillIds = targetRole
        ? new Set(roleMappings.filter((m) => m.roleId === targetRole.id).map((m) => m.skillId))
        : null;

      const filtered = skills.filter((s) => {
        if (kind && ['technical', 'non_technical'].includes(kind) && s.skillKind !== kind) return false;
        if (categorySlug && s.categorySlug.toLowerCase() !== categorySlug) return false;
        if (domainSlug && String(s.domainSlug || '').toLowerCase() !== domainSlug) return false;
        if (roleSkillIds && !roleSkillIds.has(s.id)) return false;
        if (search) {
          const matchesName = s.name.toLowerCase().includes(search);
          const matchesDesc = s.description.toLowerCase().includes(search);
          const matchesCat = s.categoryName.toLowerCase().includes(search);
          const matchesDomain = s.domainName.toLowerCase().includes(search);
          const matchesTopic = (s.topics || []).some((t) => t.name.toLowerCase().includes(search));
          if (!matchesName && !matchesDesc && !matchesCat && !matchesDomain && !matchesTopic) return false;
        }
        return true;
      });

      res.json({
        ok: true,
        domains,
        roles,
        categories,
        skills: filtered,
        roleSkillMappings: roleMappings,
      });
    })
  );

  router.get(
    '/roles/:roleSlug/skills',
    authMw,
    readLimiter,
    asyncHandler(async (req, res) => {
      const roleSlug = String(req.params.roleSlug || '').trim().toLowerCase();
      const { roles, roleMappings, skillsById, rolesBySlug } = await loadCatalogMaps();
      const role = rolesBySlug.get(roleSlug) || roles.find((r) => r.name.toLowerCase() === roleSlug);
      if (!role) {
        throw new AppError({
          statusCode: 404,
          code: 'ROLE_NOT_FOUND',
          message: 'Professional role not found',
          expose: true,
        });
      }

      const mappings = roleMappings
        .filter((m) => m.roleId === role.id)
        .sort((a, b) => (a.displayOrder || 0) - (b.displayOrder || 0));

      const recommendedSkills = mappings
        .map((m) => {
          const skill = skillsById.get(m.skillId);
          if (!skill) return null;
          return {
            ...skill,
            priority: m.priority || 'recommended',
            recommendedDifficulty: m.recommendedDifficulty || 'comprehensive',
          };
        })
        .filter(Boolean);

      res.json({
        ok: true,
        role,
        technicalSkills: recommendedSkills.filter((s) => s.skillKind === 'technical'),
        nonTechnicalSkills: recommendedSkills.filter((s) => s.skillKind === 'non_technical'),
        recommendedSkills,
      });
    })
  );

  // ==================== 2. FIRST-RESUME ASSESSMENT GATE ====================
  router.get(
    '/gate',
    authMw,
    readLimiter,
    asyncHandler(async (req, res) => {
      const { gate } = await loadUserGateContext(req.user.id);
      res.json({ ok: true, gate });
    })
  );

  // ==================== 3. CAREER ONBOARDING ====================
  router.get(
    '/onboarding',
    authMw,
    readLimiter,
    asyncHandler(async (req, res) => {
      const { careerProfile, requirements, catalog, gate } = await loadUserGateContext(req.user.id);

      res.json({
        ok: true,
        onboarding: {
          completed: Boolean(careerProfile?.onboardingCompletedAt),
          completedAt: careerProfile?.onboardingCompletedAt || null,
          careerObjective: careerProfile?.careerObjective || careerProfile?.summary || '',
          primaryTargetRole:
            careerProfile?.primaryTargetRole || careerProfile?.targetRoles?.[0] || careerProfile?.headline || '',
          professionalField: careerProfile?.professionalField || '',
          targetRoles: careerProfile?.targetRoles || [],
          educationLevel: careerProfile?.educationLevel || '',
          experienceLevel: careerProfile?.experienceLevel || '',
          yearsExperience: careerProfile?.yearsExperience ?? null,
          selectedSkillIds: requirements.map((r) => r.skillId),
          recommendedDifficulty: recommendDifficultyForExperience(careerProfile?.experienceLevel || ''),
        },
        requirements,
        domains: catalog.domains,
        roles: catalog.roles,
        roleSkillMappings: catalog.roleMappings,
        categories: catalog.categories,
        skills: catalog.skills,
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
      const uniqueSkillIds = Array.from(new Set(body.selectedSkillIds));

      const [selectedSkills, catalog, existingProfile] = await Promise.all([
        repos.skillCatalog.findByIds(uniqueSkillIds),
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

      const targetRoles = Array.from(
        new Set([body.primaryTargetRole, ...(body.targetRoles || [])].filter(Boolean))
      ).slice(0, 12);

      const resolvedYears =
        body.yearsExperience !== undefined && body.yearsExperience !== null
          ? body.yearsExperience
          : existingProfile?.yearsExperience ?? defaultYearsForExperienceLevel(body.experienceLevel);

      const nextProfileSkills = body.syncToCareerProfile
        ? mergeSelectedSkillsIntoCareerProfile(existingProfile || {}, selectedSkills, catalog.categoriesById)
        : existingProfile?.skills;

      const updatedProfile = await repos.careerProfiles.upsertOnboarding(userId, {
        careerObjective: body.careerObjective,
        primaryTargetRole: body.primaryTargetRole,
        professionalField: body.professionalField || '',
        targetRoles,
        educationLevel: body.educationLevel,
        experienceLevel: body.experienceLevel,
        yearsExperience: resolvedYears,
        ...(nextProfileSkills !== undefined ? { skills: nextProfileSkills } : {}),
      });

      const requirements = await repos.userSkillRequirements.ensureSkillsForUser(
        userId,
        selectedSkills,
        {
          source: 'onboarding',
          isRequired: true,
          targetDifficulty: body.preferredDifficulty || 'comprehensive',
        }
      );

      await safeRecordActivity(repos.careerActivities, {
        userId,
        activityType: 'career_onboarding_completed',
        entityType: 'career_profile',
        entityId: updatedProfile.id,
        title: `Completed career onboarding for ${body.primaryTargetRole} (${selectedSkills.length} skill${selectedSkills.length === 1 ? '' : 's'})`,
        metadata: {
          experienceLevel: body.experienceLevel,
          educationLevel: body.educationLevel,
          skills: selectedSkills.map((s) => s.slug),
        },
      });

      const { gate } = await loadUserGateContext(userId);

      res.json({
        ok: true,
        onboarding: {
          completed: Boolean(updatedProfile.onboardingCompletedAt),
          completedAt: updatedProfile.onboardingCompletedAt,
          careerObjective: updatedProfile.careerObjective,
          primaryTargetRole: updatedProfile.primaryTargetRole,
          professionalField: updatedProfile.professionalField || body.professionalField || '',
          targetRoles: updatedProfile.targetRoles,
          educationLevel: updatedProfile.educationLevel,
          experienceLevel: updatedProfile.experienceLevel,
          yearsExperience: updatedProfile.yearsExperience,
          selectedSkillIds: requirements.map((r) => r.skillId),
        },
        requirements,
        gate,
      });
    })
  );

  // ==================== 4. MULTIPLE SKILL MANAGEMENT ====================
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

      // Adding new skills NEVER invalidates existing completed results or existing gate unlock
      const requirements = await repos.userSkillRequirements.ensureSkillsForUser(
        userId,
        selectedSkills,
        {
          source: 'catalog',
          isRequired: true,
          targetDifficulty: req.body.targetDifficulty || 'comprehensive',
        }
      );

      if (req.body.syncToCareerProfile && existingProfile) {
        const mergedSkills = mergeSelectedSkillsIntoCareerProfile(
          existingProfile,
          selectedSkills,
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
      res.status(201).json({ ok: true, requirements, gate });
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
      const { requirements, gate } = await loadUserGateContext(userId);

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
              ? 'Skills with submitted assessment history cannot be deleted.'
              : 'Skills with an active or completed assessment cannot be deleted.',
          expose: true,
        });
      }

      if (typeof repos.assessmentAttempts?.listByUser === 'function') {
        const userAttempts = await repos.assessmentAttempts.listByUser(userId, { skillId, limit: 50 });
        if (Array.isArray(userAttempts) && userAttempts.some((a) => a.skillId === skillId)) {
          throw new AppError({
            statusCode: 409,
            code: 'ASSESSMENT_HISTORY_LOCKED',
            message: 'Skills with started or submitted assessment attempts cannot be deleted.',
            expose: true,
          });
        }
      }

      if (!gate.unlocked && requirements.length <= 1) {
        throw new AppError({
          statusCode: 400,
          code: 'MINIMUM_SKILL_REQUIRED',
          message: 'At least one skill assessment must remain selected before unlocking your first resume.',
          expose: true,
        });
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
      res.json({ ok: true, removed, requirements: next.requirements, gate: next.gate });
    })
  );

  // ==================== 5. RESULTS & OVERALL DASHBOARD ====================
  router.get(
    '/dashboard',
    authMw,
    readLimiter,
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const [{ careerProfile, requirements, catalog, gate }, results, attempts, userResumes] = await Promise.all([
        loadUserGateContext(userId),
        repos.assessmentResults.listByUser(userId),
        repos.assessmentAttempts.listByUser(userId, { limit: 50 }),
        repos.resumes?.find
          ? Promise.resolve(repos.resumes.find({ userId }, { limit: 50 })).catch(() => [])
          : Promise.resolve([]),
      ]);

      const analytics = computeOverallAnalytics({
        requirements,
        results,
        skillsById: catalog.skillsById,
        categoriesById: catalog.categoriesById,
      });
      const skillEvidence = collectSkillEvidence({
        profile: careerProfile,
        requirements,
        results,
        catalog: Array.from(catalog.skillsById?.values?.() || []),
        categories: Array.from(catalog.categoriesById?.values?.() || []),
      });
      const recommendations = generateCareerRecommendations({
        profile: careerProfile || {},
        resumes: Array.isArray(userResumes) ? userResumes : [],
        skillEvidence,
        assessmentResults: results,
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

      res.json({
        ok: true,
        gate,
        onboarding: {
          completed: Boolean(careerProfile?.onboardingCompletedAt),
          careerObjective: careerProfile?.careerObjective || '',
          primaryTargetRole: careerProfile?.primaryTargetRole || careerProfile?.targetRoles?.[0] || '',
          educationLevel: careerProfile?.educationLevel || '',
          experienceLevel: careerProfile?.experienceLevel || '',
          recommendedDifficulty: recommendDifficultyForExperience(careerProfile?.experienceLevel || ''),
        },
        ...analytics,
        skillEvidence,
        recommendations,
        activeAttemptsBySkill,
        recentResults: results.slice(0, 10).map((r) => ({
          ...r,
          skillName: catalog.skillsById.get(r.skillId)?.name || 'Skill',
          skillSlug: catalog.skillsById.get(r.skillId)?.slug || '',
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

    if (skill.assessmentEligible === false) {
      throw new AppError({
        statusCode: 422,
        code: 'ASSESSMENT_NOT_ELIGIBLE',
        message: `${skill.name} is tracked as a catalog/profile skill and does not have an interactive assessment yet.`,
        expose: true,
      });
    }

    const careerProfile = await repos.careerProfiles.findByUser(userId);
    let reqList = await repos.userSkillRequirements.listByUser(userId);
    let requirement = reqList.find((r) => r.skillId === skillId);

    if (!requirement) {
      reqList = await repos.userSkillRequirements.ensureSkillsForUser(
        userId,
        [skill],
        {
          source: 'catalog',
          isRequired: true,
          targetDifficulty: req.body?.difficultyMode || 'comprehensive',
        }
      );
      requirement = reqList.find((r) => r.skillId === skillId);
    }

    if (isRetake && requirement.attemptsCount === 0) {
      throw new AppError({
        statusCode: 400,
        code: 'NO_PRIOR_ATTEMPT',
        message: 'No completed attempt exists yet. Use start to take this assessment.',
        expose: true,
      });
    }

    const difficultyMode =
      req.body?.difficultyMode ||
      requirement.targetDifficulty ||
      (careerProfile?.experienceLevel ? 'comprehensive' : 'comprehensive');

    const [questionPool, recentlySeenIds] = await Promise.all([
      repos.assessmentQuestions.listActiveReviewedBySkill(skill.id),
      repos.assessmentAttempts.listRecentlySeenQuestionIds(userId, skill.id),
    ]);

    const selectedQuestions = selectQuestionsForAttempt({
      skill,
      questionPool,
      difficultyMode,
      requestedCount: skill.defaultQuestionCount,
      recentlySeenQuestionIds: recentlySeenIds,
    });

    if (selectedQuestions.length === 0) {
      throw new AppError({
        statusCode: 503,
        code: 'QUESTION_POOL_EMPTY',
        message: `No reviewed active questions are currently available for ${skill.name}.`,
        expose: true,
      });
    }

    const startRes = await repos.assessmentAttempts.startAtomic({
      userId,
      requirementId: requirement.id,
      skillId: skill.id,
      difficultyMode,
      assessmentVersion: skill.assessmentVersion || 1,
      timeLimitSeconds: skill.defaultTimeLimitSeconds ?? 900,
      cooldownMinutes: skill.retakeCooldownMinutes ?? 0,
      questionIds: selectedQuestions.map((q) => q.id),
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

    res.status(startRes.resumed ? 200 : 201).json({ ok: true, ...payload });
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

  // ==================== 7. RESUME / SAVE ANSWERS / SUBMIT ====================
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
        const [existingResult, skill, topics, attemptQuestions, existingResponses, gateCtx] = await Promise.all([
          repos.assessmentResults.findByAttemptAndUser(attempt.id, userId),
          repos.skillCatalog.findById(attempt.skillId),
          repos.skillTopics.listBySkill(attempt.skillId),
          repos.assessmentAttemptQuestions.listByAttempt(attempt.id, userId),
          repos.assessmentResponses.listByAttempt(attempt.id, userId),
          loadUserGateContext(userId),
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
        const detailedReview = buildDetailedQuestionReview(orderedItems, responsesMap, topicLookup);

        return res.json({
          ok: true,
          idempotent: true,
          result: existingResult,
          skill,
          detailedReview,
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

      const [result, skill, topics, attemptQuestions, responses, requirement] = await Promise.all([
        repos.assessmentResults.findByAttemptAndUser(attempt.id, userId),
        repos.skillCatalog.findById(attempt.skillId),
        repos.skillTopics.listBySkill(attempt.skillId),
        repos.assessmentAttemptQuestions.listByAttempt(attempt.id, userId),
        repos.assessmentResponses.listByAttempt(attempt.id, userId),
        repos.userSkillRequirements.findByUserAndSkill(userId, attempt.skillId),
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

      const detailedReview = buildDetailedQuestionReview(orderedItems, responsesMap, topicLookup);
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

      const [attempts, results, catalog] = await Promise.all([
        repos.assessmentAttempts.listByUser(userId, { skillId, limit: 100 }),
        repos.assessmentResults.listByUser(userId, { skillId, limit: 100 }),
        loadCatalogMaps(),
      ]);

      const resultByAttemptId = new Map(results.map((r) => [r.attemptId, r]));
      const history = attempts.map((att) => {
        const skill = catalog.skillsById.get(att.skillId);
        const result = resultByAttemptId.get(att.id) || null;
        return {
          attemptId: att.id,
          skillId: att.skillId,
          skillName: skill?.name || 'Skill',
          skillSlug: skill?.slug || '',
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

      res.json({ ok: true, history });
    })
  );

  // ==================== 9. ADMIN SCALABLE CATALOG EXTENSIBILITY ====================
  router.post(
    '/admin/skills',
    authMw,
    adminMw,
    requireAdminPerm('taxonomy.write'),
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
    requireAdminPerm('questions.write'),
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
