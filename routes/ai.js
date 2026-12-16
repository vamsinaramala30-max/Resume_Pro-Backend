import express from 'express';
import { z } from 'zod';
import {
  chatWithUsage,
  streamChat,
  improveContent,
  suggestSkills,
  tailorResumeToJob,
  analyzeATS,
  generateSummary,
  generateCoverLetter,
  suggestMetrics,
  isAIConfigured,
  getConfiguredModel,
} from '../services/ai.service.js';
import {
  getUserAiUsage,
  reserveAiQuotaSlot,
  isMissingUsageTableError,
} from '../services/aiQuota.service.js';
import { analyzeResumeDeterministic } from '../services/atsAnalyzer.service.js';
import { analyzeSection as analyzeResumeSection, getSuggestions, actionVerbs } from '../services/resume.service.js';
import defaultAuthMiddleware from '../middleware/auth.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { validateBody, validateParams } from '../middleware/validate.js';
import { aiLimiter } from '../middleware/rateLimiters.js';
import AppError from '../shared/errors/AppError.js';
import {
  users as defaultUsers,
  coverLetters as defaultCoverLetters,
  careerProfiles as defaultCareerProfiles,
} from '../lib/db.js';
import {
  userSkillRequirements as defaultUserSkillRequirements,
  assessmentResults as defaultAssessmentResults,
  skillCatalog as defaultSkillCatalog,
  skillCategories as defaultSkillCategories,
} from '../lib/assessmentDb.js';
import {
  collectSkillEvidence,
  loadUserAssessmentSnapshot,
} from '../services/skillEvidence.service.js';
import { isAccountActive } from '../utils/premium.js';

export async function deleteCoverLetterWithVersions(coverLetterId, userId, repos = {}) {
  const coverLettersRepo = repos.coverLetters || defaultCoverLetters;
  if (typeof coverLettersRepo?.deleteAtomic === 'function') {
    return coverLettersRepo.deleteAtomic(coverLetterId, userId);
  }
  throw new AppError({
    statusCode: 503,
    code: 'CAREER_MIGRATION_REQUIRED',
    message: 'Atomic cover letter deletion requires migration 009_p1_1_atomic_deletion_and_version_concurrency.sql.',
    expose: true,
  });
}

export function createAiRouter(deps = {}) {
  const router = express.Router();
  const authMiddleware = deps.authMiddleware || defaultAuthMiddleware;
  const users = deps.users || defaultUsers;
  const coverLetters = deps.coverLetters || defaultCoverLetters;
  const careerProfiles = deps.careerProfiles || defaultCareerProfiles;
  const assessmentRepos = {
    userSkillRequirements: deps.userSkillRequirements || defaultUserSkillRequirements,
    assessmentResults: deps.assessmentResults || defaultAssessmentResults,
    skillCatalog: deps.skillCatalog || defaultSkillCatalog,
    skillCategories: deps.skillCategories || defaultSkillCategories,
  };

// Public AI availability check (never exposes API keys or secrets)
router.get('/status', (req, res) => {
  const configured = isAIConfigured();
  res.json({
    ok: true,
    available: configured,
    provider: configured ? 'openai' : null,
    model: configured ? getConfiguredModel() : null,
  });
});

// Action verbs reference (lightweight static helper)
router.get('/verbs', (req, res) => {
  res.json(actionVerbs);
});

async function loadActiveUser(userId) {
  const user = await users.findById(userId);
  if (!user) {
    throw new AppError({ statusCode: 401, code: 'UNAUTHENTICATED', message: 'User not found', expose: true });
  }
  if (!isAccountActive(user)) {
    throw new AppError({
      statusCode: 403,
      code: 'ACCOUNT_SUSPENDED',
      message: 'Your account is not active.',
      expose: true,
    });
  }
  return user;
}

async function enforceAiAccessAndQuota(req, res, next) {
  if (!isAIConfigured()) {
    return next(
      new AppError({
        statusCode: 503,
        code: 'AI_UNAVAILABLE',
        message: 'AI assistant is not configured on this server.',
        expose: true,
      })
    );
  }

  const user = await loadActiveUser(req.user.id);
  const quotaSlot = await reserveAiQuotaSlot(user);
  req.dbUser = user;
  req.aiQuotaSlot = quotaSlot;
  next();
}

function enrichContextWithUser(resumeContext, dbUser, extra = {}) {
  const base = resumeContext && typeof resumeContext === 'object' ? resumeContext : {};
  const career = extra?.careerProfile || null;
  const skillEvidence = extra?.skillEvidence || null;
  return {
    ...base,
    profession: base.profession || base?.basics?.headline || career?.headline || dbUser?.profession || '',
    location: base.location || base?.basics?.location || career?.location || dbUser?.location || '',
    bio: base.bio || career?.summary || dbUser?.bio || '',
    careerObjective: base.careerObjective || career?.careerObjective || '',
    primaryTargetRole: base.primaryTargetRole || career?.primaryTargetRole || '',
    educationLevel: base.educationLevel || career?.educationLevel || '',
    experienceLevel: base.experienceLevel || career?.experienceLevel || '',
    ...(skillEvidence ? { skillEvidence } : {}),
  };
}

async function loadBestEffortCareerContext(userId, resumeData = null) {
  if (!userId) return { careerProfile: null, skillEvidence: null };
  try {
    const [careerProfile, assessmentSnapshot] = await Promise.all([
      careerProfiles?.findByUser ? careerProfiles.findByUser(userId).catch(() => null) : null,
      loadUserAssessmentSnapshot(userId, assessmentRepos).catch(() => ({
        requirements: [],
        results: [],
        catalog: [],
        categories: [],
      })),
    ]);
    const skillEvidence = collectSkillEvidence({
      profile: careerProfile,
      resume: resumeData,
      requirements: assessmentSnapshot.requirements,
      results: assessmentSnapshot.results,
      catalog: assessmentSnapshot.catalog,
      categories: assessmentSnapshot.categories,
    });
    return { careerProfile, skillEvidence };
  } catch {
    return { careerProfile: null, skillEvidence: null };
  }
}

// Authenticated AI usage & quota endpoint (zero cost)
router.get(
  '/usage',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const user = await loadActiveUser(req.user.id);
    const usage = await getUserAiUsage(user);
    res.json({
      ok: true,
      available: isAIConfigured(),
      provider: isAIConfigured() ? 'openai' : null,
      model: isAIConfigured() ? getConfiguredModel() : null,
      usage,
    });
  })
);

const messageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().trim().min(1).max(4000),
});

const chatBodySchema = z.object({
  messages: z.array(messageSchema).min(1).max(20),
  resumeContext: z.record(z.string(), z.unknown()).optional(),
});

// Chat endpoint (authenticated + rate-limited + quota-enforced)
router.post(
  '/chat',
  authMiddleware,
  aiLimiter,
  validateBody(chatBodySchema),
  asyncHandler(enforceAiAccessAndQuota),
  asyncHandler(async (req, res) => {
    const slot = req.aiQuotaSlot;
    try {
      const { messages, resumeContext } = req.body;
      const extra = await loadBestEffortCareerContext(req.user.id, resumeContext);
      const enriched = enrichContextWithUser(resumeContext, req.dbUser, extra);
      const result = await chatWithUsage(messages, enriched);
      const aiUsage = await slot.commit({
        endpoint: 'chat',
        model: result.model,
        promptTokens: result.usage?.promptTokens || 0,
        completionTokens: result.usage?.completionTokens || 0,
      });
      res.json({ ok: true, message: result.content, aiUsage });
    } finally {
      slot?.release();
    }
  })
);

// Streaming chat endpoint (deducts quota ONLY if stream yields content and completes cleanly)
router.post(
  '/stream',
  authMiddleware,
  aiLimiter,
  validateBody(chatBodySchema),
  asyncHandler(enforceAiAccessAndQuota),
  async (req, res, next) => {
    const slot = req.aiQuotaSlot;
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    let emittedChunks = 0;
    try {
      const { messages, resumeContext } = req.body;
      const extra = await loadBestEffortCareerContext(req.user.id, resumeContext);
      const enriched = enrichContextWithUser(resumeContext, req.dbUser, extra);
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      for await (const chunk of streamChat(messages, enriched, { signal: controller.signal })) {
        emittedChunks += 1;
        res.write(`data: ${JSON.stringify({ chunk })}\n\n`);
      }

      if (emittedChunks > 0 && !controller.signal.aborted) {
        const aiUsage = await slot.commit({
          endpoint: 'stream',
          model: getConfiguredModel(),
        });
        res.write(`data: ${JSON.stringify({ aiUsage })}\n\n`);
      }

      res.write('data: [DONE]\n\n');
      res.end();
    } catch (err) {
      if (controller.signal.aborted) return;
      if (!res.headersSent) return next(err);
      res.write(`data: ${JSON.stringify({ error: err?.message || 'AI stream interrupted' })}\n\n`);
      res.end();
    } finally {
      slot?.release();
    }
  }
);

// Improve content endpoint (rewrite, grammar, concise, impact)
const improveSchema = z.object({
  content: z.string().trim().min(2).max(5000),
  section: z.enum(['summary', 'experience', 'projects', 'skills', 'education', 'other']).default('other'),
  mode: z.enum(['rewrite', 'grammar', 'concise', 'impact']).default('rewrite'),
  context: z.record(z.string(), z.unknown()).optional(),
});

router.post(
  '/improve',
  authMiddleware,
  aiLimiter,
  validateBody(improveSchema),
  asyncHandler(enforceAiAccessAndQuota),
  asyncHandler(async (req, res) => {
    const slot = req.aiQuotaSlot;
    try {
      const { content, section, mode, context = {} } = req.body;
      const extra = await loadBestEffortCareerContext(req.user.id, context);
      const result = await improveContent(
        content,
        section,
        enrichContextWithUser(context, req.dbUser, extra),
        { mode }
      );
      const aiUsage = await slot.commit({
        endpoint: `improve:${mode}`,
        model: result.model,
        promptTokens: result.usage?.promptTokens || 0,
        completionTokens: result.usage?.completionTokens || 0,
      });
      res.json({
        ok: true,
        improved: result.content,
        explanation: result.explanation,
        changes: result.changes,
        section,
        mode,
        aiUsage,
      });
    } finally {
      slot?.release();
    }
  })
);

// Suggest relevant skills based on profile & optional JD
const skillsSchema = z.object({
  resumeData: z.record(z.string(), z.unknown()),
  targetRole: z.string().trim().max(150).optional(),
  jobDescription: z.string().max(6000).optional(),
});

router.post(
  '/skills',
  authMiddleware,
  aiLimiter,
  validateBody(skillsSchema),
  asyncHandler(enforceAiAccessAndQuota),
  asyncHandler(async (req, res) => {
    const slot = req.aiQuotaSlot;
    try {
      const { resumeData, targetRole = '', jobDescription = '' } = req.body;
      const extra = await loadBestEffortCareerContext(req.user.id, resumeData);
      const result = await suggestSkills(resumeData, {
        targetRole,
        jobDescription,
        skillEvidence: extra.skillEvidence,
        careerContext: enrichContextWithUser({}, req.dbUser, extra),
      });
      const aiUsage = await slot.commit({
        endpoint: 'skills',
        model: result.model,
        promptTokens: result.usage?.promptTokens || 0,
        completionTokens: result.usage?.completionTokens || 0,
      });
      res.json({
        ok: true,
        groups: result.groups,
        note: result.note,
        aiUsage,
      });
    } finally {
      slot?.release();
    }
  })
);

// Job-specific resume tailoring endpoint
const tailorSchema = z.object({
  resumeData: z.record(z.string(), z.unknown()),
  jobDescription: z.string().trim().min(30, 'Please paste a job description (at least 30 characters).').max(8000),
  targetRole: z.string().trim().max(150).optional(),
});

router.post(
  '/tailor',
  authMiddleware,
  aiLimiter,
  validateBody(tailorSchema),
  asyncHandler(enforceAiAccessAndQuota),
  asyncHandler(async (req, res) => {
    const slot = req.aiQuotaSlot;
    try {
      const { resumeData, jobDescription, targetRole = '' } = req.body;
      const extra = await loadBestEffortCareerContext(req.user.id, resumeData);
      const result = await tailorResumeToJob(resumeData, jobDescription, {
        targetRole,
        skillEvidence: extra.skillEvidence,
        careerContext: enrichContextWithUser({}, req.dbUser, extra),
      });
      const aiUsage = await slot.commit({
        endpoint: 'tailor',
        model: result._meta?.model,
        promptTokens: result._meta?.usage?.promptTokens || 0,
        completionTokens: result._meta?.usage?.completionTokens || 0,
      });
      const { _meta, ...payload } = result;
      res.json({ ok: true, ...payload, aiUsage });
    } finally {
      slot?.release();
    }
  })
);

// ATS analysis endpoint
const atsSchema = z.object({
  resumeData: z.record(z.string(), z.unknown()),
  jobDescription: z.string().max(8000).optional(),
});

router.post(
  '/ats',
  authMiddleware,
  aiLimiter,
  validateBody(atsSchema),
  asyncHandler(enforceAiAccessAndQuota),
  asyncHandler(async (req, res) => {
    const slot = req.aiQuotaSlot;
    try {
      const { resumeData, jobDescription = '' } = req.body;
      const extra = await loadBestEffortCareerContext(req.user.id, resumeData);
      const analysis = await analyzeATS(resumeData, jobDescription, {
        skillEvidence: extra.skillEvidence,
        careerContext: enrichContextWithUser({}, req.dbUser, extra),
      });
      const aiUsage = await slot.commit({
        endpoint: 'ats',
        model: analysis._meta?.model,
        promptTokens: analysis._meta?.usage?.promptTokens || 0,
        completionTokens: analysis._meta?.usage?.completionTokens || 0,
      });
      const { _meta, ...payload } = analysis;
      res.json({ ok: true, ...payload, aiUsage });
    } finally {
      slot?.release();
    }
  })
);

// Generate summary endpoint
const summarySchema = z.object({
  userProfile: z.record(z.string(), z.unknown()),
});

router.post(
  '/summary',
  authMiddleware,
  aiLimiter,
  validateBody(summarySchema),
  asyncHandler(enforceAiAccessAndQuota),
  asyncHandler(async (req, res) => {
    const slot = req.aiQuotaSlot;
    try {
      const extra = await loadBestEffortCareerContext(req.user.id, req.body.userProfile);
      const result = await generateSummary(enrichContextWithUser(req.body.userProfile, req.dbUser, extra));
      const aiUsage = await slot.commit({
        endpoint: 'summary',
        model: result.model,
        promptTokens: result.usage?.promptTokens || 0,
        completionTokens: result.usage?.completionTokens || 0,
      });
      res.json({ ok: true, summary: result.content, rationale: result.rationale, aiUsage });
    } finally {
      slot?.release();
    }
  })
);

// Generate AI Cover Letter endpoint
const coverLetterGenSchema = z.object({
  resumeData: z.record(z.string(), z.unknown()),
  jobDescription: z.string().max(8000).optional(),
  targetRole: z.string().trim().max(150).optional(),
  companyName: z.string().trim().max(150).optional(),
  hiringManager: z.string().trim().max(120).optional(),
  tone: z.enum(['professional', 'enthusiastic', 'concise', 'executive']).default('professional'),
  additionalNotes: z.string().max(800).optional(),
});

router.post(
  '/cover-letter',
  authMiddleware,
  aiLimiter,
  validateBody(coverLetterGenSchema),
  asyncHandler(enforceAiAccessAndQuota),
  asyncHandler(async (req, res) => {
    const slot = req.aiQuotaSlot;
    try {
      const extra = await loadBestEffortCareerContext(req.user.id, req.body.resumeData);
      const result = await generateCoverLetter(req.body.resumeData, {
        ...req.body,
        skillEvidence: extra.skillEvidence,
        careerContext: enrichContextWithUser({}, req.dbUser, extra),
      });
      const aiUsage = await slot.commit({
        endpoint: 'cover-letter',
        model: result._meta?.model,
        promptTokens: result._meta?.usage?.promptTokens || 0,
        completionTokens: result._meta?.usage?.completionTokens || 0,
      });
      const { _meta, ...payload } = result;
      res.json({ ok: true, coverLetter: payload, aiUsage });
    } finally {
      slot?.release();
    }
  })
);

// Cover Letter CRUD (saved letters)
const coverLetterSaveSchema = z.object({
  resumeId: z.string().uuid().nullable().optional(),
  title: z.string().trim().min(1).max(200),
  targetRole: z.string().trim().max(150).default(''),
  companyName: z.string().trim().max(150).default(''),
  tone: z.enum(['professional', 'enthusiastic', 'concise', 'executive']).default('professional'),
  subject: z.string().trim().max(240).default(''),
  greeting: z.string().trim().max(120).default(''),
  body: z.string().trim().min(10).max(8000),
  signOff: z.string().trim().max(160).default(''),
  highlightsUsed: z.array(z.string().max(300)).max(12).default([]),
});

const idParamSchema = z.object({
  id: z.string().uuid('Invalid cover letter ID'),
});

router.get(
  '/cover-letters',
  authMiddleware,
  asyncHandler(async (req, res) => {
    try {
      const list = await coverLetters.findByUser(req.user.id);
      res.json({ ok: true, coverLetters: list });
    } catch (err) {
      if (isMissingUsageTableError(err)) {
        return res.json({ ok: true, coverLetters: [], storageUnavailable: true });
      }
      throw err;
    }
  })
);

router.post(
  '/cover-letters',
  authMiddleware,
  validateBody(coverLetterSaveSchema),
  asyncHandler(async (req, res) => {
    try {
      const saved = await coverLetters.create({ userId: req.user.id, ...req.body });
      res.status(201).json({ ok: true, coverLetter: saved });
    } catch (err) {
      if (isMissingUsageTableError(err)) {
        throw new AppError({
          statusCode: 503,
          code: 'COVER_LETTER_STORAGE_UNAVAILABLE',
          message: 'Cloud cover letter table is not yet migrated; your draft remains saved locally.',
          expose: true,
        });
      }
      throw err;
    }
  })
);

router.put(
  '/cover-letters/:id',
  authMiddleware,
  validateParams(idParamSchema),
  validateBody(coverLetterSaveSchema.partial()),
  asyncHandler(async (req, res) => {
    try {
      const updated = await coverLetters.update(req.params.id, req.user.id, req.body);
      if (!updated) {
        throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Cover letter not found', expose: true });
      }
      res.json({ ok: true, coverLetter: updated });
    } catch (err) {
      if (isMissingUsageTableError(err)) {
        throw new AppError({
          statusCode: 503,
          code: 'COVER_LETTER_STORAGE_UNAVAILABLE',
          message: 'Cloud cover letter table is not yet migrated; your draft remains saved locally.',
          expose: true,
        });
      }
      throw err;
    }
  })
);

router.delete(
  '/cover-letters/:id',
  authMiddleware,
  validateParams(idParamSchema),
  asyncHandler(async (req, res) => {
    try {
      const deleted = await deleteCoverLetterWithVersions(req.params.id, req.user.id, {
        coverLetters,
      });
      if (!deleted) {
        throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Cover letter not found', expose: true });
      }
      res.json({ ok: true, message: 'Cover letter deleted' });
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (isMissingUsageTableError(err)) {
        throw new AppError({
          statusCode: 503,
          code: 'COVER_LETTER_STORAGE_UNAVAILABLE',
          message: 'Cloud cover letter table is not yet migrated.',
          expose: true,
        });
      }
      throw err;
    }
  })
);

// Suggest metrics endpoint
const metricsSchema = z.object({
  role: z.string().trim().min(1).max(120),
  industry: z.string().trim().max(120).optional(),
});

router.post(
  '/metrics',
  authMiddleware,
  aiLimiter,
  validateBody(metricsSchema),
  asyncHandler(enforceAiAccessAndQuota),
  asyncHandler(async (req, res) => {
    const slot = req.aiQuotaSlot;
    try {
      const { role, industry = 'technology' } = req.body;
      const result = await suggestMetrics(role, industry);
      const aiUsage = await slot.commit({
        endpoint: 'metrics',
        model: result.model,
        promptTokens: result.usage?.promptTokens || 0,
        completionTokens: result.usage?.completionTokens || 0,
      });
      res.json({ ok: true, metrics: result.content, role, industry, aiUsage });
    } finally {
      slot?.release();
    }
  })
);

// Deterministic resume section & ATS diagnostic (authenticated, zero AI quota cost)
const analyzeSchema = z.object({
  section: z.string().trim().min(1).max(40),
  data: z.unknown(),
  jobDescription: z.string().max(8000).optional(),
});

router.post(
  '/analyze',
  authMiddleware,
  validateBody(analyzeSchema),
  asyncHandler(async (req, res) => {
    const { section, data, jobDescription = '' } = req.body;
    if (section === 'ats') {
      const extra = await loadBestEffortCareerContext(req.user.id, data);
      const diagnostic = analyzeResumeDeterministic(data, jobDescription, {
        skillEvidence: extra.skillEvidence,
      });
      return res.json({ ok: true, diagnostic, skillEvidence: extra.skillEvidence });
    }
    const analysis = analyzeResumeSection(section, data);
    const suggestions = getSuggestions(section, data);
    res.json({ ok: true, analysis, suggestions });
  })
);

  return router;
}

export default createAiRouter();
