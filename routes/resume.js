import express from 'express';
import crypto from 'crypto';
import multer from 'multer';
import { z } from 'zod';
import { resumes, resumeVersions, users, careerProfiles } from '../lib/db.js';
import { skillCategories, skillCatalog, userSkillRequirements, assessmentResults } from '../lib/assessmentDb.js';
import { evaluateFirstResumeGate, assertCanCreateResume } from '../services/assessmentGate.service.js';
import { mergeSelectedSkillsIntoCareerProfile } from '../services/assessment.service.js';
import authMiddleware, { requireVerifiedEmail } from '../middleware/auth.js';
import isPremium from '../middleware/isPremium.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { validateBody, validateParams } from '../middleware/validate.js';
import { importLimiter, publicShareLimiter } from '../middleware/rateLimiters.js';
import AppError from '../shared/errors/AppError.js';
import {
  normalizeResumePayload,
  computeResumeAtsHeuristic,
  validateResumeWriteInput,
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
  const isPremiumMw = deps.isPremium || isPremium;
  const importResume = deps.importResumeFromBuffer || importResumeFromBuffer;
  const usersRepo = deps.users || users;
  const resumesRepo = deps.resumes || resumes;
  const versionsRepo = deps.resumeVersions || resumeVersions;
  const careerProfilesRepo = deps.careerProfiles || careerProfiles;
  const requirementsRepo = deps.userSkillRequirements || userSkillRequirements;
  const resultsRepo = deps.assessmentResults || assessmentResults;
  const categoriesRepo = deps.skillCategories || skillCategories;
  const skillsRepo = deps.skillCatalog || skillCatalog;
  const checkResumeCreationGate =
    deps.checkResumeCreationGate ||
    (async (userId) => {
      const countFn = resumesRepo.countTotalHistoryByUserId || resumesRepo.countByUserId;
      const existingResumesCount = await countFn(userId);
      if (existingResumesCount > 0) {
        return { unlocked: true, existingResumesCount, reason: 'EXISTING_RESUME_OWNER' };
      }

      const [careerProfile, requirements, skills] = await Promise.all([
        careerProfilesRepo.findByUser(userId),
        requirementsRepo.listByUser(userId),
        skillsRepo.listActive(),
      ]);
      const skillsById = new Map(skills.map((s) => [s.id, s]));
      const gate = evaluateFirstResumeGate({
        careerProfile,
        requirements,
        existingResumesCount,
        skillsById,
      });
      assertCanCreateResume(gate);
      return gate;
    });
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

const userCreateLocks = new Map();

async function withUserCreateLock(userId, fn) {
  const prev = userCreateLocks.get(userId) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  userCreateLocks.set(userId, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (userCreateLocks.get(userId) === chained) {
      userCreateLocks.delete(userId);
    }
  }
}

const shareUpdateSchema = z.object({
  isPublic: z.boolean(),
  regenerateSlug: z.boolean().optional(),
  shareContactInfo: z.boolean().optional(),
});

const applyVerifiedSkillsSchema = z.object({
  skillIds: z
    .array(z.string().uuid('Invalid skill ID'))
    .min(1, 'Select at least 1 verified skill')
    .max(30),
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
    atsScore: computeResumeAtsHeuristic(normalized),
  };
}

function mapPublicResume(row) {
  const mapped = mapNormalizedResume(row);
  if (!mapped) return null;
  const allowContact = Boolean(row.payload?.meta?.shareContactInfo);
  const safePayload = {
    ...mapped.payload,
    basics: {
      ...mapped.payload.basics,
      email: allowContact ? mapped.payload.basics.email : '',
      phone: allowContact ? mapped.payload.basics.phone : '',
    },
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
  const user = await usersRepo.findById(userId);
  const entitlements = getUserEntitlements(user);
  if (entitlements.maxResumes === null || entitlements.maxResumes === undefined) {
    return user;
  }

  const currentCount = await resumesRepo.countByUserId(userId);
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
  authMw,
  asyncHandler(async (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 25));
    const search = String(req.query.search || '').trim().toLowerCase();

    if (search) {
      // Search across all owned resumes before paginating so matches beyond page 1 are not missed.
      const matched = [];
      for (let batchPage = 1; batchPage <= 10; batchPage += 1) {
        const batch = await resumesRepo.find({ userId: req.user.id }, { page: batchPage, limit: 100 });
        if (!Array.isArray(batch) || batch.length === 0) break;
        const normalizedBatch = batch.map(mapNormalizedResume);
        for (const r of normalizedBatch) {
          if (
            (r.title || '').toLowerCase().includes(search) ||
            (r.payload?.basics?.fullName || '').toLowerCase().includes(search)
          ) {
            matched.push(r);
          }
        }
        if (batch.length < 100) break;
      }

      const start = (page - 1) * limit;
      return res.json({
        ok: true,
        resumes: matched.slice(start, start + limit),
        pagination: { page, limit, total: matched.length },
      });
    }

    let list = await resumesRepo.find({ userId: req.user.id }, { page, limit });
    list = list.map(mapNormalizedResume);
    const total = await resumesRepo.countByUserId(req.user.id);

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
  authMw,
  asyncHandler(async (req, res) => {
    const data = await resumesRepo.find({ userId: req.user.id });
    res.json(data.map(mapNormalizedResume));
  })
);

// Public template catalog (MUST be declared before /:id)
router.get('/templates', (req, res) => {
  res.json({ ok: true, templates: TEMPLATE_CATALOG });
});

router.get(
  '/gate',
  authMw,
  asyncHandler(async (req, res) => {
    try {
      const gate = await checkResumeCreationGate(req.user.id);
      res.json({ ok: true, gate });
    } catch (err) {
      if (
        (err?.code === 'SKILL_ASSESSMENT_REQUIRED' || err?.code === 'ASSESSMENT_REQUIRED') &&
        err?.details
      ) {
        return res.json({ ok: true, gate: err.details.gate || err.details });
      }
      throw err;
    }
  })
);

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
    const row = await resumesRepo.findPublicBySlug(req.params.slug);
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
  authMw,
  validateParams(idParamSchema),
  asyncHandler(async (req, res) => {
    const row = await resumesRepo.findOne({ id: req.params.id, userId: req.user.id });
    if (!row) {
      throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Resume not found', expose: true });
    }
    res.json({ ok: true, resume: mapNormalizedResume(row) });
  })
);

// Create resume (POST /api/resume and back-compat POST /api/resume/save)
async function handleCreateResume(req, res, forcePremium = false) {
  const rawPayload = req.body?.payload ?? req.body;
  validateResumeWriteInput(rawPayload);

  return withUserCreateLock(req.user.id, async () => {
    await checkResumeCreationGate(req.user.id);
    const user = await assertWithinResumeQuota(req.user.id);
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

    const created = await resumesRepo.create({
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
      await versionsRepo.create({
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
  });
}

router.post(
  '/',
  authMw,
  validateBody(saveResumeSchema),
  asyncHandler(async (req, res) => handleCreateResume(req, res, false))
);

router.post(
  '/save',
  authMw,
  validateBody(saveResumeSchema),
  asyncHandler(async (req, res) => handleCreateResume(req, res, false))
);

router.post(
  '/save-premium',
  authMw,
  isPremiumMw,
  validateBody(saveResumeSchema),
  asyncHandler(async (req, res) => handleCreateResume(req, res, true))
);

// Update resume in-place (prevents duplicates on edit/autosave)
router.put(
  '/:id',
  authMw,
  validateParams(idParamSchema),
  validateBody(saveResumeSchema),
  asyncHandler(async (req, res) => {
    const existing = await resumesRepo.findOne({ id: req.params.id, userId: req.user.id });
    if (!existing) {
      throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Resume not found', expose: true });
    }

    const user = await usersRepo.findById(req.user.id);
    const rawPayload = req.body?.payload !== undefined ? req.body.payload : existing.payload;
    if (req.body?.payload !== undefined) {
      validateResumeWriteInput(req.body.payload);
    }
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

    const updated = await resumesRepo.update(existing.id, req.user.id, {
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
          await versionsRepo.create({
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

// Toggle or regenerate public share link (owner-only, verified email required)
router.patch(
  '/:id/share',
  authMw,
  requireVerifiedEmail,
  validateParams(idParamSchema),
  validateBody(shareUpdateSchema),
  asyncHandler(async (req, res) => {
    const existing = await resumesRepo.findOne({ id: req.params.id, userId: req.user.id });
    if (!existing) {
      throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Resume not found', expose: true });
    }

    const { isPublic, regenerateSlug, shareContactInfo } = req.body;
    const nextSlug =
      regenerateSlug || (isPublic && !existing.shareSlug)
        ? generateShareSlug()
        : existing.shareSlug;

    const patch = {
      isPublic: Boolean(isPublic),
      shareSlug: nextSlug,
    };
    if (shareContactInfo !== undefined && existing.payload && typeof existing.payload === 'object') {
      patch.payload = {
        ...existing.payload,
        meta: {
          ...(existing.payload.meta || {}),
          shareContactInfo: Boolean(shareContactInfo),
        },
      };
    }

    const updated = await resumesRepo.update(existing.id, req.user.id, patch);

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
  authMw,
  validateParams(idParamSchema),
  asyncHandler(async (req, res) => {
    return withUserCreateLock(req.user.id, async () => {
      await checkResumeCreationGate(req.user.id);
      const user = await assertWithinResumeQuota(req.user.id);
    const existing = await resumesRepo.findOne({ id: req.params.id, userId: req.user.id });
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
    const created = await resumesRepo.create({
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
      await versionsRepo.create({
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
    });
  })
);

// List versions for a resume (PRO)
router.get(
  '/:id/versions',
  authMw,
  isPremiumMw,
  validateParams(idParamSchema),
  asyncHandler(async (req, res) => {
    const existing = await resumesRepo.findOne({ id: req.params.id, userId: req.user.id });
    if (!existing) {
      throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Resume not found', expose: true });
    }
    const versions = await versionsRepo.listByResume(req.params.id, req.user.id);
    res.json({ ok: true, versions });
  })
);

// Restore a version snapshot (PRO)
router.post(
  '/:id/versions/:versionId/restore',
  authMw,
  isPremiumMw,
  validateParams(versionParamSchema),
  asyncHandler(async (req, res) => {
    const existing = await resumesRepo.findOne({ id: req.params.id, userId: req.user.id });
    if (!existing) {
      throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Resume not found', expose: true });
    }

    const version = await versionsRepo.findById(req.params.versionId, req.params.id, req.user.id);
    if (!version) {
      throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Version not found', expose: true });
    }

    // Best-effort backup of current state before restoring
    try {
      await versionsRepo.create({
        resumeId: existing.id,
        userId: req.user.id,
        label: 'Pre-restore backup',
        schemaVersion: 2,
        payload: normalizeResumePayload(existing.payload, existing.templateId || 'ats'),
      });
    } catch {
      // Do not fail restore if backup snapshot fails
    }

    const user = await usersRepo.findById(req.user.id);
    const normalized = normalizeResumePayload(version.payload, existing.templateId || 'ats');
    const restoredTemplate = assertTemplateAccess(
      user,
      normalized.meta?.design?.templateId || existing.templateId || 'ats',
      existing.templateId || 'ats'
    );
    normalized.meta.design.templateId = restoredTemplate;
    const updated = await resumesRepo.update(req.params.id, req.user.id, {
      payload: normalized,
      schemaVersion: 2,
      templateId: restoredTemplate,
      atsScore: computeResumeAtsHeuristic(normalized),
    });

    res.json({ ok: true, resume: mapNormalizedResume(updated) });
  })
);

// User-approved merge of verified assessed skills into resume.payload.skills ONLY
// Never auto-modifies resumes or adds assessment scores as certifications.
router.post(
  '/:id/apply-verified-skills',
  authMw,
  validateParams(idParamSchema),
  validateBody(applyVerifiedSkillsSchema),
  asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const existing = await resumesRepo.findOne({ id: req.params.id, userId });
    if (!existing) {
      throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Resume not found', expose: true });
    }

    const requestedIds = Array.from(new Set(req.body.skillIds));
    const [requirements, results, allSkills, allCategories] = await Promise.all([
      requirementsRepo.listByUser(userId),
      resultsRepo?.listByUser ? resultsRepo.listByUser(userId) : Promise.resolve([]),
      skillsRepo.listActive(),
      categoriesRepo?.listActive ? categoriesRepo.listActive() : Promise.resolve([]),
    ]);

    const reqBySkillId = new Map((requirements || []).map((r) => [r.skillId, r]));
    const passedResultSkillIds = new Set((results || []).filter((r) => r.passed).map((r) => r.skillId));
    const skillById = new Map((allSkills || []).map((s) => [s.id, s]));
    const catById = new Map((allCategories || []).map((c) => [c.id, c]));

    const verifiedSkills = [];
    for (const skillId of requestedIds) {
      const skill = skillById.get(skillId);
      if (!skill) {
        throw new AppError({
          statusCode: 400,
          code: 'INVALID_SKILL_SELECTION',
          message: 'One or more selected skills were not found in the skill catalog.',
          expose: true,
        });
      }
      const cat = catById.get(skill.categoryId);
      const track = skill.track || cat?.track || 'skill';
      if (track === 'general') {
        throw new AppError({
          statusCode: 400,
          code: 'GENERAL_MODULE_NOT_RESUME_SKILL',
          message: `${skill.name} is a general readiness assessment and cannot be added as a resume skill.`,
          expose: true,
        });
      }
      const userReq = reqBySkillId.get(skillId);
      const isVerified = userReq?.status === 'completed' || passedResultSkillIds.has(skillId);
      if (!isVerified) {
        throw new AppError({
          statusCode: 403,
          code: 'SKILL_NOT_VERIFIED',
          message: `${skill.name} has not been verified by a passed assessment for this account.`,
          expose: true,
        });
      }
      verifiedSkills.push(skill);
    }

    const currentPayload = normalizeResumePayload(existing.payload, existing.templateId || 'ats');
    const mergedSkills = mergeSelectedSkillsIntoCareerProfile(currentPayload, verifiedSkills, catById);
    const nextPayload = normalizeResumePayload(
      {
        ...currentPayload,
        skills: mergedSkills,
        // Explicitly preserve existing certifications and experience untouched
        certifications: currentPayload.certifications,
        experience: currentPayload.experience,
      },
      existing.templateId || 'ats'
    );

    const atsScore = computeResumeAtsHeuristic(nextPayload);
    const updated = await resumesRepo.update(existing.id, userId, {
      payload: nextPayload,
      schemaVersion: 2,
      atsScore,
    });

    res.json({
      ok: true,
      addedSkills: verifiedSkills.map((s) => ({ id: s.id, name: s.name, slug: s.slug })),
      resume: mapNormalizedResume(updated),
    });
  })
);

// Delete resume (soft-delete if column exists, fallback to hard delete)
router.delete(
  '/:id',
  authMw,
  validateParams(idParamSchema),
  asyncHandler(async (req, res) => {
    let deleted = null;
    try {
      deleted = await resumesRepo.softDelete(req.params.id, req.user.id);
    } catch {
      deleted = await resumesRepo.findOneAndDelete({ id: req.params.id, userId: req.user.id });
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
