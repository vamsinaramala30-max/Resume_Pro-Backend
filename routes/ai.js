import express from 'express';
import { z } from 'zod';
import {
  chatWithUsage,
  streamChat,
  improveContent,
  analyzeATS,
  generateSummary,
  suggestMetrics,
  isAIConfigured,
} from '../services/ai.service.js';
import { analyzeSection as analyzeResumeSection, getSuggestions, actionVerbs } from '../services/resume.service.js';
import authMiddleware from '../middleware/auth.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { validateBody } from '../middleware/validate.js';
import { aiLimiter } from '../middleware/rateLimiters.js';
import AppError from '../shared/errors/AppError.js';
import { users, aiUsageLogs } from '../lib/db.js';
import { getUserEntitlements } from '../utils/premium.js';

const router = express.Router();

// Public AI availability check (no secrets or OpenAI calls)
router.get('/status', (req, res) => {
  res.json({
    ok: true,
    available: isAIConfigured(),
    provider: isAIConfigured() ? 'openai' : null,
  });
});

// Action verbs reference (lightweight static helper)
router.get('/verbs', (req, res) => {
  res.json(actionVerbs);
});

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

  const user = await users.findById(req.user.id);
  if (!user) {
    return next(new AppError({ statusCode: 401, code: 'UNAUTHENTICATED', message: 'User not found', expose: true }));
  }

  const entitlements = getUserEntitlements(user);
  const dailyLimit = entitlements.aiDailyLimit || 10;

  try {
    const usedToday = await aiUsageLogs.countTodayByUser(user.id);
    if (usedToday >= dailyLimit) {
      return next(
        new AppError({
          statusCode: 429,
          code: 'AI_QUOTA_EXCEEDED',
          message: `Daily AI limit reached (${dailyLimit} requests/day). Upgrade to Pro for higher limits.`,
          expose: true,
        })
      );
    }
  } catch {
    // Allow if ai_usage_logs table is not yet migrated; rate limiter still protects route
  }

  req.dbUser = user;
  next();
}

async function logAiUsage(userId, endpoint, result) {
  try {
    await aiUsageLogs.record({
      userId,
      endpoint,
      model: result?.model || 'gpt-4o-mini',
      promptTokens: result?.usage?.promptTokens || 0,
      completionTokens: result?.usage?.completionTokens || 0,
      status: 'success',
    });
  } catch {
    // Best-effort logging
  }
}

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
    const { messages, resumeContext } = req.body;
    const result = await chatWithUsage(messages, resumeContext || {});
    await logAiUsage(req.user.id, 'chat', result);
    res.json({ ok: true, message: result.content });
  })
);

// Streaming chat endpoint
router.post(
  '/stream',
  authMiddleware,
  aiLimiter,
  validateBody(chatBodySchema),
  asyncHandler(enforceAiAccessAndQuota),
  async (req, res, next) => {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const { messages, resumeContext } = req.body;
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      for await (const chunk of streamChat(messages, resumeContext || {}, { signal: controller.signal })) {
        res.write(`data: ${JSON.stringify({ chunk })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
      await logAiUsage(req.user.id, 'stream', { model: process.env.OPENAI_CHAT_MODEL || 'gpt-4o-mini' });
    } catch (err) {
      if (controller.signal.aborted) return;
      if (!res.headersSent) return next(err);
      res.write(`data: ${JSON.stringify({ error: 'AI stream interrupted' })}\n\n`);
      res.end();
    }
  }
);

// Improve content endpoint
const improveSchema = z.object({
  content: z.string().trim().min(2).max(5000),
  section: z.string().trim().max(40).optional(),
  context: z.record(z.string(), z.unknown()).optional(),
});

router.post(
  '/improve',
  authMiddleware,
  aiLimiter,
  validateBody(improveSchema),
  asyncHandler(enforceAiAccessAndQuota),
  asyncHandler(async (req, res) => {
    const { content, section = 'other', context = {} } = req.body;
    const result = await improveContent(content, section, context);
    await logAiUsage(req.user.id, 'improve', result);
    res.json({ ok: true, improved: result.content, section });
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
    const { resumeData, jobDescription = '' } = req.body;
    const analysis = await analyzeATS(resumeData, jobDescription);
    await logAiUsage(req.user.id, 'ats', analysis._meta);
    const { _meta, ...payload } = analysis;
    res.json({ ok: true, ...payload });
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
    const result = await generateSummary(req.body.userProfile);
    await logAiUsage(req.user.id, 'summary', result);
    res.json({ ok: true, summary: result.content });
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
    const { role, industry = 'technology' } = req.body;
    const result = await suggestMetrics(role, industry);
    await logAiUsage(req.user.id, 'metrics', result);
    res.json({ ok: true, metrics: result.content, role, industry });
  })
);

// Deterministic resume section analysis (authenticated)
const analyzeSchema = z.object({
  section: z.string().trim().min(1).max(40),
  data: z.unknown(),
});

router.post(
  '/analyze',
  authMiddleware,
  validateBody(analyzeSchema),
  asyncHandler(async (req, res) => {
    const { section, data } = req.body;
    const analysis = analyzeResumeSection(section, data);
    const suggestions = getSuggestions(section, data);
    res.json({ ok: true, analysis, suggestions });
  })
);

export default router;
