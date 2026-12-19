import express from 'express';
import { z } from 'zod';
import {
  chatWithUsage as defaultChatWithUsage,
  streamChat as defaultStreamChat,
  improveContent as defaultImproveContent,
  suggestSkills as defaultSuggestSkills,
  tailorResumeToJob as defaultTailorResumeToJob,
  analyzeATS as defaultAnalyzeATS,
  generateSummary as defaultGenerateSummary,
  generateCoverLetter as defaultGenerateCoverLetter,
  suggestMetrics as defaultSuggestMetrics,
  isAIConfigured as defaultIsAIConfigured,
  getConfiguredModel as defaultGetConfiguredModel,
} from '../services/ai.service.js';
import * as aiServiceModule from '../services/ai.service.js';
import {
  getUserAiUsage as defaultGetUserAiUsage,
  reserveAiQuotaSlot as defaultReserveAiQuotaSlot,
  isMissingUsageTableError,
} from '../services/aiQuota.service.js';
import { analyzeResumeDeterministic } from '../services/atsAnalyzer.service.js';
import {
  generateSummaryDeterministic,
  improveContentDeterministic,
  suggestSkillsDeterministic,
  tailorResumeDeterministic,
  generateCoverLetterDeterministic,
  suggestMetricsDeterministic,
} from '../services/deterministicAi.service.js';
import { analyzeSection as analyzeResumeSection, getSuggestions, actionVerbs } from '../services/resume.service.js';
import defaultAuthMiddleware from '../middleware/auth.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { validateBody, validateParams } from '../middleware/validate.js';
import { aiLimiter as defaultAiLimiter } from '../middleware/rateLimiters.js';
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
  const aiLimiter = deps.aiLimiter || defaultAiLimiter;
  const chatWithUsage = deps.chatWithUsage || defaultChatWithUsage;
  const streamChat = deps.streamChat || defaultStreamChat;
  const improveContent = deps.improveContent || defaultImproveContent;
  const suggestSkills = deps.suggestSkills || defaultSuggestSkills;
  const tailorResumeToJob = deps.tailorResumeToJob || defaultTailorResumeToJob;
  const analyzeATS = deps.analyzeATS || defaultAnalyzeATS;
  const generateSummary = deps.generateSummary || defaultGenerateSummary;
  const generateCoverLetter = deps.generateCoverLetter || defaultGenerateCoverLetter;
  const suggestMetrics = deps.suggestMetrics || defaultSuggestMetrics;
  const isAIConfigured = deps.isAIConfigured || defaultIsAIConfigured;
  const getConfiguredModel = deps.getConfiguredModel || defaultGetConfiguredModel;
  const getUserAiUsage = deps.getUserAiUsage || defaultGetUserAiUsage;
  const reserveAiQuotaSlot = deps.reserveAiQuotaSlot || defaultReserveAiQuotaSlot;
  const users = deps.users || defaultUsers;
  const coverLetters = deps.coverLetters || defaultCoverLetters;
  const careerProfiles = deps.careerProfiles || defaultCareerProfiles;
  const assessmentRepos = {
    userSkillRequirements: deps.userSkillRequirements || defaultUserSkillRequirements,
    assessmentResults: deps.assessmentResults || defaultAssessmentResults,
    skillCatalog: deps.skillCatalog || defaultSkillCatalog,
    skillCategories: deps.skillCategories || defaultSkillCategories,
  };

function attachDisconnectAbort(res) {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);
  return {
    signal: controller.signal,
    cleanup: () => res.off?.('close', onClose) ?? res.removeListener?.('close', onClose),
  };
}

// Provider-agnostic availability descriptor (never exposes API keys or secrets).
// The provider name comes from the AI service; 'gemini' is the active provider.
const getConfiguredProvider = deps.getConfiguredProvider
  || aiServiceModule.getConfiguredProvider
  || (() => 'gemini');

function describeAi() {
  const configured = isAIConfigured();
  const provider = configured ? getConfiguredProvider() : null;
  return {
    available: configured,
    mode: configured ? provider : 'deterministic',
    deterministicAvailable: true,
    provider,
    model: configured ? getConfiguredModel() : null,
  };
}

// Public AI availability check (never exposes API keys or secrets)
router.get('/status', (req, res) => {
  res.json({ ok: true, ...describeAi() });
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

function enforceAiAccessAndQuota(quotaOptions = {}, { supportsDeterministicFallback = false } = {}) {
  return asyncHandler(async (req, res, next) => {
    const allowFallback = supportsDeterministicFallback && req.body?.allowFallback === true;
    if (!isAIConfigured()) {
      if (allowFallback) {
        req.useDeterministicFallback = true;
        req.dbUser = await loadActiveUser(req.user.id);
        return next();
      }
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
    const quotaSlot = await reserveAiQuotaSlot(user, quotaOptions);
    req.dbUser = user;
    req.aiQuotaSlot = quotaSlot;
    next();
  });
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
    res.json({ ok: true, ...describeAi(), usage });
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

// Chat endpoint (authenticated + rate-limited + concurrency-guarded + quota-enforced)
router.post(
  '/chat',
  authMiddleware,
  aiLimiter,
  validateBody(chatBodySchema),
  enforceAiAccessAndQuota({ scope: 'chat', maxScopeConcurrent: 1 }),
  asyncHandler(async (req, res) => {
    const slot = req.aiQuotaSlot;
    const disconnect = attachDisconnectAbort(res);
    try {
      const { messages, resumeContext } = req.body;
      const extra = await loadBestEffortCareerContext(req.user.id, resumeContext);
      const enriched = enrichContextWithUser(resumeContext, req.dbUser, extra);
      const result = await chatWithUsage(messages, enriched, { signal: disconnect.signal });
      if (disconnect.signal.aborted || res.writableEnded) return;
      const aiUsage = await slot.commit({
        endpoint: 'chat',
        model: result.model,
        promptTokens: result.usage?.promptTokens || 0,
        completionTokens: result.usage?.completionTokens || 0,
      });
      res.json({ ok: true, message: result.content, aiUsage });
    } catch (err) {
      if (disconnect.signal.aborted && !res.headersSent) {
        return;
      }
      throw err;
    } finally {
      disconnect.cleanup();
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
  enforceAiAccessAndQuota({ scope: 'chat', maxScopeConcurrent: 1 }),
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
      const safeMessage = err?.expose && err?.message ? err.message : 'AI stream interrupted. Please try again.';
      res.write(`data: ${JSON.stringify({ error: safeMessage })}\n\n`);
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
  allowFallback: z.boolean().optional(),
});

router.post(
  '/improve',
  authMiddleware,
  aiLimiter,
  validateBody(improveSchema),
  enforceAiAccessAndQuota({}, { supportsDeterministicFallback: true }),
  asyncHandler(async (req, res) => {
    const { content, section, mode, context = {} } = req.body;
    if (req.useDeterministicFallback) {
      const extra = await loadBestEffortCareerContext(req.user.id, context);
      const det = improveContentDeterministic(content, section, enrichContextWithUser(context, req.dbUser, extra), { mode });
      return res.json({
        ok: true,
        improved: det.content,
        explanation: det.explanation,
        changes: det.changes,
        section,
        mode,
        source: 'deterministic',
        llmAvailable: false,
        limitation: det.limitation,
        aiUsage: null,
      });
    }
    const slot = req.aiQuotaSlot;
    const disconnect = attachDisconnectAbort(res);
    try {
      const extra = await loadBestEffortCareerContext(req.user.id, context);
      const result = await improveContent(
        content,
        section,
        enrichContextWithUser(context, req.dbUser, extra),
        { mode, signal: disconnect.signal }
      );
      if (disconnect.signal.aborted || res.writableEnded) return;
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
        source: 'ai',
        aiUsage,
      });
    } catch (err) {
      if (disconnect.signal.aborted && !res.headersSent) return;
      throw err;
    } finally {
      disconnect.cleanup();
      slot?.release();
    }
  })
);

// Suggest relevant skills based on profile & optional JD
const skillsSchema = z.object({
  resumeData: z.record(z.string(), z.unknown()),
  targetRole: z.string().trim().max(150).optional(),
  jobDescription: z.string().max(6000).optional(),
  allowFallback: z.boolean().optional(),
});

router.post(
  '/skills',
  authMiddleware,
  aiLimiter,
  validateBody(skillsSchema),
  enforceAiAccessAndQuota({}, { supportsDeterministicFallback: true }),
  asyncHandler(async (req, res) => {
    const { resumeData, targetRole = '', jobDescription = '' } = req.body;
    if (req.useDeterministicFallback) {
      const extra = await loadBestEffortCareerContext(req.user.id, resumeData);
      const det = suggestSkillsDeterministic(resumeData, {
        targetRole,
        jobDescription,
        skillEvidence: extra.skillEvidence,
      });
      return res.json({
        ok: true,
        groups: det.groups,
        note: det.note,
        source: 'deterministic',
        llmAvailable: false,
        limitation: det.limitation,
        aiUsage: null,
      });
    }
    const slot = req.aiQuotaSlot;
    const disconnect = attachDisconnectAbort(res);
    try {
      const extra = await loadBestEffortCareerContext(req.user.id, resumeData);
      const result = await suggestSkills(resumeData, {
        targetRole,
        jobDescription,
        skillEvidence: extra.skillEvidence,
        careerContext: enrichContextWithUser({}, req.dbUser, extra),
        signal: disconnect.signal,
      });
      if (disconnect.signal.aborted || res.writableEnded) return;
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
        source: 'ai',
        aiUsage,
      });
    } catch (err) {
      if (disconnect.signal.aborted && !res.headersSent) return;
      throw err;
    } finally {
      disconnect.cleanup();
      slot?.release();
    }
  })
);

// Job-specific resume tailoring endpoint
const tailorSchema = z.object({
  resumeData: z.record(z.string(), z.unknown()),
  jobDescription: z.string().trim().min(30, 'Please paste a job description (at least 30 characters).').max(8000),
  targetRole: z.string().trim().max(150).optional(),
  allowFallback: z.boolean().optional(),
});

router.post(
  '/tailor',
  authMiddleware,
  aiLimiter,
  validateBody(tailorSchema),
  enforceAiAccessAndQuota({}, { supportsDeterministicFallback: true }),
  asyncHandler(async (req, res) => {
    const { resumeData, jobDescription, targetRole = '' } = req.body;
    if (req.useDeterministicFallback) {
      const extra = await loadBestEffortCareerContext(req.user.id, resumeData);
      const det = tailorResumeDeterministic(resumeData, jobDescription, {
        targetRole,
        skillEvidence: extra.skillEvidence,
      });
      return res.json({ ok: true, ...det, source: 'deterministic', llmAvailable: false, aiUsage: null });
    }
    const slot = req.aiQuotaSlot;
    const disconnect = attachDisconnectAbort(res);
    try {
      const extra = await loadBestEffortCareerContext(req.user.id, resumeData);
      const result = await tailorResumeToJob(resumeData, jobDescription, {
        targetRole,
        skillEvidence: extra.skillEvidence,
        careerContext: enrichContextWithUser({}, req.dbUser, extra),
        signal: disconnect.signal,
      });
      if (disconnect.signal.aborted || res.writableEnded) return;
      const aiUsage = await slot.commit({
        endpoint: 'tailor',
        model: result._meta?.model,
        promptTokens: result._meta?.usage?.promptTokens || 0,
        completionTokens: result._meta?.usage?.completionTokens || 0,
      });
      const { _meta, ...payload } = result;
      res.json({ ok: true, ...payload, source: 'ai', aiUsage });
    } catch (err) {
      if (disconnect.signal.aborted && !res.headersSent) return;
      throw err;
    } finally {
      disconnect.cleanup();
      slot?.release();
    }
  })
);

// ATS analysis endpoint
const atsSchema = z.object({
  resumeData: z.record(z.string(), z.unknown()),
  jobDescription: z.string().max(8000).optional(),
  allowFallback: z.boolean().optional(),
});

router.post(
  '/ats',
  authMiddleware,
  aiLimiter,
  validateBody(atsSchema),
  enforceAiAccessAndQuota({}, { supportsDeterministicFallback: true }),
  asyncHandler(async (req, res) => {
    const { resumeData, jobDescription = '' } = req.body;
    if (req.useDeterministicFallback) {
      const extra = await loadBestEffortCareerContext(req.user.id, resumeData);
      const diagnostic = analyzeResumeDeterministic(resumeData, jobDescription, {
        skillEvidence: extra.skillEvidence,
      });
      return res.json({
        ok: true,
        report: diagnostic,
        ...diagnostic,
        llmAvailable: false,
        limitation: 'Deterministic ATS diagnostic active (no external LLM configured).',
        aiUsage: null,
      });
    }
    const slot = req.aiQuotaSlot;
    const disconnect = attachDisconnectAbort(res);
    try {
      const extra = await loadBestEffortCareerContext(req.user.id, resumeData);
      const analysis = await analyzeATS(resumeData, jobDescription, {
        skillEvidence: extra.skillEvidence,
        careerContext: enrichContextWithUser({}, req.dbUser, extra),
        signal: disconnect.signal,
      });
      if (disconnect.signal.aborted || res.writableEnded) return;
      const aiUsage = await slot.commit({
        endpoint: 'ats',
        model: analysis._meta?.model,
        promptTokens: analysis._meta?.usage?.promptTokens || 0,
        completionTokens: analysis._meta?.usage?.completionTokens || 0,
      });
      const { _meta, ...payload } = analysis;
      res.json({ ok: true, report: payload, ...payload, aiUsage });
    } catch (err) {
      if (disconnect.signal.aborted && !res.headersSent) return;
      throw err;
    } finally {
      disconnect.cleanup();
      slot?.release();
    }
  })
);

// Generate summary endpoint
const summarySchema = z.object({
  userProfile: z.record(z.string(), z.unknown()),
  allowFallback: z.boolean().optional(),
});

router.post(
  '/summary',
  authMiddleware,
  aiLimiter,
  validateBody(summarySchema),
  enforceAiAccessAndQuota({}, { supportsDeterministicFallback: true }),
  asyncHandler(async (req, res) => {
    if (req.useDeterministicFallback) {
      const extra = await loadBestEffortCareerContext(req.user.id, req.body.userProfile);
      const det = generateSummaryDeterministic(enrichContextWithUser(req.body.userProfile, req.dbUser, extra));
      return res.json({
        ok: true,
        summary: det.content,
        rationale: det.rationale,
        source: 'deterministic',
        llmAvailable: false,
        limitation: det.limitation,
        aiUsage: null,
      });
    }
    const slot = req.aiQuotaSlot;
    const disconnect = attachDisconnectAbort(res);
    try {
      const extra = await loadBestEffortCareerContext(req.user.id, req.body.userProfile);
      const result = await generateSummary(enrichContextWithUser(req.body.userProfile, req.dbUser, extra), {
        signal: disconnect.signal,
      });
      if (disconnect.signal.aborted || res.writableEnded) return;
      const aiUsage = await slot.commit({
        endpoint: 'summary',
        model: result.model,
        promptTokens: result.usage?.promptTokens || 0,
        completionTokens: result.usage?.completionTokens || 0,
      });
      res.json({ ok: true, summary: result.content, rationale: result.rationale, source: 'ai', aiUsage });
    } catch (err) {
      if (disconnect.signal.aborted && !res.headersSent) return;
      throw err;
    } finally {
      disconnect.cleanup();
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
  allowFallback: z.boolean().optional(),
});

router.post(
  '/cover-letter',
  authMiddleware,
  aiLimiter,
  validateBody(coverLetterGenSchema),
  enforceAiAccessAndQuota({}, { supportsDeterministicFallback: true }),
  asyncHandler(async (req, res) => {
    if (req.useDeterministicFallback) {
      const extra = await loadBestEffortCareerContext(req.user.id, req.body.resumeData);
      const det = generateCoverLetterDeterministic(req.body.resumeData, {
        ...req.body,
        skillEvidence: extra.skillEvidence,
      });
      return res.json({
        ok: true,
        coverLetter: det,
        source: 'deterministic',
        llmAvailable: false,
        limitation: det.limitation,
        aiUsage: null,
      });
    }
    const slot = req.aiQuotaSlot;
    const disconnect = attachDisconnectAbort(res);
    try {
      const extra = await loadBestEffortCareerContext(req.user.id, req.body.resumeData);
      const result = await generateCoverLetter(req.body.resumeData, {
        ...req.body,
        skillEvidence: extra.skillEvidence,
        careerContext: enrichContextWithUser({}, req.dbUser, extra),
        signal: disconnect.signal,
      });
      if (disconnect.signal.aborted || res.writableEnded) return;
      const aiUsage = await slot.commit({
        endpoint: 'cover-letter',
        model: result._meta?.model,
        promptTokens: result._meta?.usage?.promptTokens || 0,
        completionTokens: result._meta?.usage?.completionTokens || 0,
      });
      const { _meta, ...payload } = result;
      res.json({ ok: true, coverLetter: payload, source: 'ai', aiUsage });
    } catch (err) {
      if (disconnect.signal.aborted && !res.headersSent) return;
      throw err;
    } finally {
      disconnect.cleanup();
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
  allowFallback: z.boolean().optional(),
});

router.post(
  '/metrics',
  authMiddleware,
  aiLimiter,
  validateBody(metricsSchema),
  enforceAiAccessAndQuota({}, { supportsDeterministicFallback: true }),
  asyncHandler(async (req, res) => {
    const { role, industry = 'technology' } = req.body;
    if (req.useDeterministicFallback) {
      const det = suggestMetricsDeterministic(role, industry);
      return res.json({
        ok: true,
        metrics: det.content,
        role,
        industry,
        source: 'deterministic',
        llmAvailable: false,
        limitation: det.limitation,
        aiUsage: null,
      });
    }
    const slot = req.aiQuotaSlot;
    const disconnect = attachDisconnectAbort(res);
    try {
      const result = await suggestMetrics(role, industry, { signal: disconnect.signal });
      if (disconnect.signal.aborted || res.writableEnded) return;
      const aiUsage = await slot.commit({
        endpoint: 'metrics',
        model: result.model,
        promptTokens: result.usage?.promptTokens || 0,
        completionTokens: result.usage?.completionTokens || 0,
      });
      res.json({ ok: true, metrics: result.content, role, industry, source: 'ai', aiUsage });
    } catch (err) {
      if (disconnect.signal.aborted && !res.headersSent) return;
      throw err;
    } finally {
      disconnect.cleanup();
      slot?.release();
    }
  })
);

// Zero-cost deterministic AI endpoints (always available, no LLM provider dependency or quota)
router.post(
  '/deterministic/summary',
  authMiddleware,
  validateBody(summarySchema),
  asyncHandler(async (req, res) => {
    const dbUser = await loadActiveUser(req.user.id);
    const extra = await loadBestEffortCareerContext(req.user.id, req.body.userProfile);
    const det = generateSummaryDeterministic(enrichContextWithUser(req.body.userProfile, dbUser, extra));
    res.json({
      ok: true,
      summary: det.content,
      rationale: det.rationale,
      source: 'deterministic',
      llmAvailable: isAIConfigured(),
      limitation: det.limitation,
      aiUsage: null,
    });
  })
);

router.post(
  '/deterministic/improve',
  authMiddleware,
  validateBody(improveSchema),
  asyncHandler(async (req, res) => {
    const dbUser = await loadActiveUser(req.user.id);
    const { content, section, mode, context = {} } = req.body;
    const extra = await loadBestEffortCareerContext(req.user.id, context);
    const det = improveContentDeterministic(content, section, enrichContextWithUser(context, dbUser, extra), { mode });
    res.json({
      ok: true,
      improved: det.content,
      explanation: det.explanation,
      changes: det.changes,
      section,
      mode,
      source: 'deterministic',
      llmAvailable: isAIConfigured(),
      limitation: det.limitation,
      aiUsage: null,
    });
  })
);

router.post(
  '/deterministic/skills',
  authMiddleware,
  validateBody(skillsSchema),
  asyncHandler(async (req, res) => {
    await loadActiveUser(req.user.id);
    const { resumeData, targetRole = '', jobDescription = '' } = req.body;
    const extra = await loadBestEffortCareerContext(req.user.id, resumeData);
    const det = suggestSkillsDeterministic(resumeData, {
      targetRole,
      jobDescription,
      skillEvidence: extra.skillEvidence,
    });
    res.json({
      ok: true,
      groups: det.groups,
      note: det.note,
      source: 'deterministic',
      llmAvailable: isAIConfigured(),
      limitation: det.limitation,
      aiUsage: null,
    });
  })
);

router.post(
  '/deterministic/tailor',
  authMiddleware,
  validateBody(tailorSchema),
  asyncHandler(async (req, res) => {
    await loadActiveUser(req.user.id);
    const { resumeData, jobDescription, targetRole = '' } = req.body;
    const extra = await loadBestEffortCareerContext(req.user.id, resumeData);
    const det = tailorResumeDeterministic(resumeData, jobDescription, {
      targetRole,
      skillEvidence: extra.skillEvidence,
    });
    res.json({
      ok: true,
      ...det,
      source: 'deterministic',
      llmAvailable: isAIConfigured(),
      aiUsage: null,
    });
  })
);

router.post(
  '/deterministic/cover-letter',
  authMiddleware,
  validateBody(coverLetterGenSchema),
  asyncHandler(async (req, res) => {
    await loadActiveUser(req.user.id);
    const extra = await loadBestEffortCareerContext(req.user.id, req.body.resumeData);
    const det = generateCoverLetterDeterministic(req.body.resumeData, {
      ...req.body,
      skillEvidence: extra.skillEvidence,
    });
    res.json({
      ok: true,
      coverLetter: det,
      source: 'deterministic',
      llmAvailable: isAIConfigured(),
      limitation: det.limitation,
      aiUsage: null,
    });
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
      return res.json({ ok: true, report: diagnostic, diagnostic, skillEvidence: extra.skillEvidence });
    }
    const analysis = analyzeResumeSection(section, data);
    const suggestions = getSuggestions(section, data);
    res.json({ ok: true, analysis, suggestions });
  })
);

  return router;
}

export default createAiRouter();
