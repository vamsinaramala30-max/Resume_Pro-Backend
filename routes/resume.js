import express from 'express';
import crypto from 'crypto';
import multer from 'multer';
import { z } from 'zod';
import { resumes, resumeVersions, users } from '../lib/db.js';
import authMiddleware from '../middleware/auth.js';
import isPremium from '../middleware/isPremium.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { validateBody, validateParams } from '../middleware/validate.js';
import { importLimiter, publicShareLimiter } from '../middleware/rateLimiters.js';
import AppError from '../shared/errors/AppError.js';
import {
  normalizeResumePayload,
  computeResumeAtsHeuristic,
} from '../schemas/resume.schema.js';
import {
  TEMPLATE_CATALOG,
  assertTemplateAccess,
  isPremiumTemplate,
  normalizeTemplateId,
} from '../config/templates.js';
import { getUserEntitlements, isActivePremium } from '../utils/premium.js';
import { importResumeFromBuffer } from '../services/resumeParser.service.js';

export function createResumeRouter(deps = {}) {
  const authMw = deps.authMiddleware || authMiddleware;
  const importResume = deps.importResumeFromBuffer || importResumeFromBuffer;
  const router = express.Router();

const importUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB
  },
});

const idParamSchema = z.object({
  id: z.string().uuid('Invalid resume ID'),
});

const slugParamSchema = z.object({
  slug: z.string().trim().regex(/^[a-z0-9-]{6,80}$/, 'Invalid share link'),
});

const versionParamSchema = z.object({
  id: z.string().uuid('Invalid resume ID'),
  versionId: z.string().uuid('Invalid version ID'),
});

const shareUpdateSchema = z.object({
  isPublic: z.boolean(),
  regenerateSlug: z.boolean().optional(),
});

const saveResumeSchema = z.object({
  title: z.string().trim().max(200).optional(),
  templateId: z.string().trim().max(60).optional(),
  premium: z.boolean().optional(),
  isMaster: z.boolean().optional(),
  createVersion: z.boolean().optional(),
  versionLabel: z.string().trim().max(120).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

function mapNormalizedResume(row) {
  if (!row) return null;
  const normalized = normalizeResumePayload(row.payload, row.templateId || 'ats');
  return {
    ...row,
    templateId: normalized.meta?.design?.templateId || row.templateId || 'ats',
    payload: normalized,
    atsScore: row.atsScore || computeResumeAtsHeuristic(normalized),
  };
}

function mapPublicResume(row) {
  const mapped = mapNormalizedResume(row);
  if (!mapped) return null;
  const safePayload = {
    ...mapped.payload,
    meta: {
      ...mapped.payload.meta,
      targetRole: '',
      targetJobDescription: '',
    },
  };
  return {
    id: mapped.id,
    title: mapped.title,
    templateId: mapped.templateId,
    shareSlug: mapped.shareSlug,
    updatedAt: mapped.updatedAt,
    payload: safePayload,
  };
}

function generateShareSlug() {
  return `r-${crypto.randomBytes(9).toString('hex')}`;
}

async function assertWithinResumeQuota(userId) {
  const user = await users.findById(userId);
  const entitlements = getUserEntitlements(user);
  if (entitlements.maxResumes === null || entitlements.maxResumes === undefined) {
    return user;
  }

  const currentCount = await resumes.countByUserId(userId);
  if (currentCount >= entitlements.maxResumes) {
    throw new AppError({
      statusCode: 403,
      code: 'RESUME_LIMIT_REACHED',
      message: `Free plan allows up to ${entitlements.maxResumes} saved resumes. Upgrade to Pro for unlimited resumes.`,
      expose: true,
    });
  }
  return user;
}

// List authenticated user's resumes (paginated envelope)
router.get(
  '/',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 25));
    const search = String(req.query.search || '').trim().toLowerCase();

    let list = await resumes.find({ userId: req.user.id }, { page, limit });
    list = list.map(mapNormalizedResume);

    if (search) {
      list = list.filter((r) =>
        (r.title || '').toLowerCase().includes(search) ||
        (r.payload?.basics?.fullName || '').toLowerCase().includes(search)
      );
    }

    const total = await resumes.countByUserId(req.user.id);

    res.json({
      ok: true,
      resumes: list,
      pagination: { page, limit, total },
    });
  })
);

// Backward-compatible list endpoint returning array
router.get(
  '/me',
  authMiddleware,
  asyncHandler(async (req, res) => {
    const data = await resumes.find({ userId: req.user.id });
    res.json(data.map(mapNormalizedResume));
  })
);

// Public template catalog (MUST be declared before /:id)
router.get('/templates', (req, res) => {
  res.json({ ok: true, templates: TEMPLATE_CATALOG });
});

// Import PDF or DOCX resume into normalized Schema v2 (MUST be declared before /:id)
router.post(
  '/import',
  authMw,
  importLimiter,
  importUpload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file?.buffer) {
      throw new AppError({
        statusCode: 400,
        code: 'FILE_REQUIRED',
        message: 'Please attach a PDF or DOCX resume file (up to 5 MB).',
        expose: true,
      });
    }

    const result = await importResume({
      buffer: req.file.buffer,
      filename: req.file.originalname || '',
      mimetype: req.file.mimetype || '',
      templateId: 'ats',
    });

    res.json({
      ok: true,
      format: result.format,
      pages: result.pages,
      stats: result.stats,
      atsScore: computeResumeAtsHeuristic(result.payload),
      payload: result.payload,
    });
  })
);

// Public shared resume view (MUST be declared before /:id)
router.get(
  '/public/:slug',
  publicShareLimiter,
  validateParams(slugParamSchema),
  asyncHandler(async (req, res) => {
    const row = await resumes.findPublicBySlug(req.params.slug);
    if (!row) {
      throw new AppError({
        statusCode: 404,
        code: 'SHARE_NOT_FOUND',
        message: 'Shared resume not found or link is no longer public.',
        expose: true,
      });
    }
    res.json({ ok: true, resume: mapPublicResume(row) });
  })
);

// Get single resume by ID
router.get(
  '/:id',
  authMiddleware,
  validateParams(idParamSchema),
  asyncHandler(async (req, res) => {
    const row = await resumes.findOne({ id: req.params.id, userId: req.user.id });
    if (!row) {
      throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Resume not found', expose: true });
    }
    res.json({ ok: true, resume: mapNormalizedResume(row) });
  })
);

// Create resume (POST /api/resume and back-compat POST /api/resume/save)
async function handleCreateResume(req, res, forcePremium = false) {
  const user = await assertWithinResumeQuota(req.user.id);
  const rawPayload = req.body?.payload ?? req.body;
  const requestedTemplate = req.body?.templateId || rawPayload?.meta?.design?.templateId || rawPayload?.templateId || 'ats';
  const enforcedTemplateId = assertTemplateAccess(user, requestedTemplate);
  const normalized = normalizeResumePayload(rawPayload, enforcedTemplateId);
  normalized.meta.design.templateId = enforcedTemplateId;
  const atsScore = computeResumeAtsHeuristic(normalized);

  const canSavePremium = isActivePremium(user);
  const effectivePremium = forcePremium ? true : Boolean(req.body?.premium && canSavePremium);

  const title =
    req.body?.title ||
    (normalized.basics?.fullName ? `${normalized.basics.fullName}'s Resume` : 'Untitled Resume');

  const created = await resumes.create({
    userId: req.user.id,
    payload: normalized,
    title,
    premium: effectivePremium,
    schemaVersion: 2,
    templateId: enforcedTemplateId,
    isMaster: Boolean(req.body?.isMaster),
    atsScore,
  });

  // Create initial version snapshot (best-effort)
  try {
    await resumeVersions.create({
      resumeId: created.id,
      userId: req.user.id,
      label: 'Initial version',
      schemaVersion: 2,
      payload: normalized,
    });
  } catch {
    // Table may not exist before migration 004; do not fail save
  }

  const mapped = mapNormalizedResume(created);
  res.status(201).json({ ok: true, message: 'Saved to Cloud', resume: mapped });
}

router.post(
  '/',
  authMiddleware,
  validateBody(saveResumeSchema),
  asyncHandler(async (req, res) => handleCreateResume(req, res, false))
);

router.post(
  '/save',
  authMiddleware,
  validateBody(saveResumeSchema),
  asyncHandler(async (req, res) => handleCreateResume(req, res, false))
);

router.post(
  '/save-premium',
  authMiddleware,
  isPremium,
  validateBody(saveResumeSchema),
  asyncHandler(async (req, res) => handleCreateResume(req, res, true))
);

// Update resume in-place (prevents duplicates on edit/autosave)
router.put(
  '/:id',
  authMiddleware,
  validateParams(idParamSchema),
  validateBody(saveResumeSchema),
  asyncHandler(async (req, res) => {
    const existing = await resumes.findOne({ id: req.params.id, userId: req.user.id });
    if (!existing) {
      throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Resume not found', expose: true });
    }

    const user = await users.findById(req.user.id);
    const rawPayload = req.body?.payload ?? existing.payload;
    const requestedTemplate =
      req.body?.templateId ||
      rawPayload?.meta?.design?.templateId ||
      rawPayload?.templateId ||
      existing.templateId ||
      'ats';
    const enforcedTemplateId = assertTemplateAccess(user, requestedTemplate, existing.templateId);
    const normalized = normalizeResumePayload(rawPayload, enforcedTemplateId);
    normalized.meta.design.templateId = enforcedTemplateId;
    const atsScore = computeResumeAtsHeuristic(normalized);

    const updated = await resumes.update(existing.id, req.user.id, {
      title: req.body?.title !== undefined ? req.body.title : existing.title,
      payload: normalized,
      schemaVersion: 2,
      templateId: enforcedTemplateId,
      isMaster: req.body?.isMaster !== undefined ? Boolean(req.body.isMaster) : existing.isMaster,
      atsScore,
    });

    if (req.body?.createVersion) {
      if (isActivePremium(user)) {
        try {
          await resumeVersions.create({
            resumeId: existing.id,
            userId: req.user.id,
            label: req.body.versionLabel || 'Manual snapshot',
            schemaVersion: 2,
            payload: normalized,
          });
        } catch {
          // Best effort
        }
      }
    }

    res.json({ ok: true, message: 'Resume updated', resume: mapNormalizedResume(updated) });
  })
);

// Toggle or regenerate public share link (owner-only)
router.patch(
  '/:id/share',
  authMiddleware,
  validateParams(idParamSchema),
  validateBody(shareUpdateSchema),
  asyncHandler(async (req, res) => {
    const existing = await resumes.findOne({ id: req.params.id, userId: req.user.id });
    if (!existing) {
      throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Resume not found', expose: true });
    }

    const { isPublic, regenerateSlug } = req.body;
    const nextSlug =
      regenerateSlug || (isPublic && !existing.shareSlug)
        ? generateShareSlug()
        : existing.shareSlug;

    const updated = await resumes.update(existing.id, req.user.id, {
      isPublic: Boolean(isPublic),
      shareSlug: nextSlug,
    });

    res.json({
      ok: true,
      isPublic: updated.isPublic,
      shareSlug: updated.shareSlug,
      resume: mapNormalizedResume(updated),
    });
  })
);

// Duplicate an existing resume
router.post(
  '/:id/duplicate',
  authMiddleware,
  validateParams(idParamSchema),
  asyncHandler(async (req, res) => {
    const user = await assertWithinResumeQuota(req.user.id);
    const existing = await resumes.findOne({ id: req.params.id, userId: req.user.id });
    if (!existing) {
      throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Resume not found', expose: true });
    }

    const canUsePremium = isActivePremium(user);
    const targetTemplate =
      !canUsePremium && isPremiumTemplate(existing.templateId)
        ? 'ats'
        : normalizeTemplateId(existing.templateId, 'ats');

    const normalized = normalizeResumePayload(existing.payload, targetTemplate);
    normalized.meta.design.templateId = targetTemplate;
    const created = await resumes.create({
      userId: req.user.id,
      payload: normalized,
      title: `${existing.title || 'Untitled Resume'} (Copy)`,
      premium: canUsePremium ? existing.premium : false,
      schemaVersion: 2,
      templateId: targetTemplate,
      isMaster: false,
      atsScore: computeResumeAtsHeuristic(normalized),
    });

    try {
      await resumeVersions.create({
        resumeId: created.id,
        userId: req.user.id,
        label: 'Initial copy',
        schemaVersion: 2,
        payload: normalized,
      });
    } catch {
      // Best effort
    }

    res.status(201).json({ ok: true, resume: mapNormalizedResume(created) });
  })
);

// List versions for a resume (PRO)
router.get(
  '/:id/versions',
  authMiddleware,
  isPremium,
  validateParams(idParamSchema),
  asyncHandler(async (req, res) => {
    const versions = await resumeVersions.listByResume(req.params.id, req.user.id);
    res.json({ ok: true, versions });
  })
);

// Restore a version snapshot (PRO)
router.post(
  '/:id/versions/:versionId/restore',
  authMiddleware,
  isPremium,
  validateParams(versionParamSchema),
  asyncHandler(async (req, res) => {
    const existing = await resumes.findOne({ id: req.params.id, userId: req.user.id });
    if (!existing) {
      throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Resume not found', expose: true });
    }

    const version = await resumeVersions.findById(req.params.versionId, req.params.id, req.user.id);
    if (!version) {
      throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Version not found', expose: true });
    }

    // Best-effort backup of current state before restoring
    try {
      await resumeVersions.create({
        resumeId: existing.id,
        userId: req.user.id,
        label: 'Pre-restore backup',
        schemaVersion: 2,
        payload: normalizeResumePayload(existing.payload, existing.templateId || 'ats'),
      });
    } catch {
      // Do not fail restore if backup snapshot fails
    }

    const normalized = normalizeResumePayload(version.payload, existing.templateId || 'ats');
    const updated = await resumes.update(req.params.id, req.user.id, {
      payload: normalized,
      schemaVersion: 2,
      templateId: normalized.meta?.design?.templateId || existing.templateId || 'ats',
      atsScore: computeResumeAtsHeuristic(normalized),
    });

    res.json({ ok: true, resume: mapNormalizedResume(updated) });
  })
);

// Delete resume (soft-delete if column exists, fallback to hard delete)
router.delete(
  '/:id',
  authMiddleware,
  validateParams(idParamSchema),
  asyncHandler(async (req, res) => {
    let deleted = null;
    try {
      deleted = await resumes.softDelete(req.params.id, req.user.id);
    } catch {
      deleted = await resumes.findOneAndDelete({ id: req.params.id, userId: req.user.id });
    }

    if (!deleted) {
      throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Resume not found', expose: true });
    }
    res.json({ ok: true, message: 'Deleted' });
  })
);

  return router;
}

export default createResumeRouter();
