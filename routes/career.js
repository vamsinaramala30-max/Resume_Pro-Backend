import express from 'express';
import multer from 'multer';
import { z } from 'zod';
import authMiddleware from '../middleware/auth.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { validateBody, validateParams } from '../middleware/validate.js';
import { aiLimiter, importLimiter } from '../middleware/rateLimiters.js';
import AppError from '../shared/errors/AppError.js';
import {
  users,
  resumes,
  coverLetters,
  careerProfiles,
  documentFolders,
  careerDocuments,
  documentVersions,
  jobApplications,
  interviews,
  careerActivities,
} from '../lib/db.js';
import { isAccountActive } from '../utils/premium.js';
import { isAIConfigured, getConfiguredModel } from '../services/ai.service.js';
import { reserveAiQuotaSlot, isMissingUsageTableError } from '../services/aiQuota.service.js';
import { normalizeResumePayload } from '../schemas/resume.schema.js';
import {
  careerProfileSchema,
  normalizeCareerProfile,
  computeCareerProfileCompleteness,
  folderCreateSchema,
  folderUpdateSchema,
  organizeItemSchema,
  careerDocUpdateSchema,
  jobApplicationSchema,
  interviewSchema,
} from '../schemas/career.schema.js';
import {
  uploadProtectedDocument,
  downloadProtectedDocument,
  duplicateProtectedDocument,
  removeProtectedDocuments,
  sanitizeDownloadFilename,
} from '../services/careerDocument.service.js';
import {
  recommendResumesForJob,
  generateCareerRecommendations,
  generateInterviewPrepWithAi,
} from '../services/careerAssistant.service.js';

const docUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10 MB
  },
});

const uuidParamSchema = z.object({
  id: z.string().uuid('Invalid resource ID'),
});

const versionParamSchema = z.object({
  id: z.string().uuid('Invalid resource ID'),
  versionId: z.string().uuid('Invalid version ID'),
});

function isMissingPhase5SchemaError(err) {
  if (!err) return false;
  if (isMissingUsageTableError(err)) return true;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '').toLowerCase();
  return (
    code === '42703' || // undefined column
    code === 'PGRST204' || // column not found in schema cache
    msg.includes('column') && msg.includes('does not exist')
  );
}

function throwMigrationRequiredError() {
  throw new AppError({
    statusCode: 503,
    code: 'CAREER_MIGRATION_REQUIRED',
    message: 'Phase 5 database tables are not migrated yet. Please run migration 006_phase5_career_workspace.sql in Supabase.',
    expose: true,
  });
}

async function safeRecordActivity(repo, payload) {
  try {
    await repo.record(payload);
  } catch {
    // Best-effort activity logging
  }
}

export function createCareerRouter(deps = {}) {
  const repos = {
    users: deps.users || users,
    resumes: deps.resumes || resumes,
    coverLetters: deps.coverLetters || coverLetters,
    careerProfiles: deps.careerProfiles || careerProfiles,
    documentFolders: deps.documentFolders || documentFolders,
    careerDocuments: deps.careerDocuments || careerDocuments,
    documentVersions: deps.documentVersions || documentVersions,
    jobApplications: deps.jobApplications || jobApplications,
    interviews: deps.interviews || interviews,
    careerActivities: deps.careerActivities || careerActivities,
  };
  const authMw = deps.authMiddleware || authMiddleware;
  const storageClient = deps.storageClient;
  const docService = {
    upload: deps.uploadProtectedDocument || ((opts) => uploadProtectedDocument({ ...opts, storageClient })),
    download: deps.downloadProtectedDocument || ((opts) => downloadProtectedDocument({ ...opts, storageClient })),
    duplicate: deps.duplicateProtectedDocument || ((opts) => duplicateProtectedDocument({ ...opts, storageClient })),
    remove: deps.removeProtectedDocuments || ((paths) => removeProtectedDocuments(paths, storageClient)),
  };
  const aiHelpers = {
    isConfigured: deps.isAIConfigured || isAIConfigured,
    getModel: deps.getConfiguredModel || getConfiguredModel,
    reserveQuota: deps.reserveAiQuotaSlot || reserveAiQuotaSlot,
    generateInterviewPrep: deps.generateInterviewPrepWithAi || generateInterviewPrepWithAi,
  };

  const router = express.Router();
  router.use(authMw);

  async function verifyFolderOwnership(folderId, userId) {
    if (!folderId) return null;
    const folder = await repos.documentFolders.findById(folderId, userId);
    if (!folder) {
      throw new AppError({
        statusCode: 404,
        code: 'FOLDER_NOT_FOUND',
        message: 'Target folder not found.',
        expose: true,
      });
    }
    return folder;
  }

  async function verifyResumeOwnership(resumeId, userId) {
    if (!resumeId) return null;
    const resume = await repos.resumes.findOne({ id: resumeId, userId });
    if (!resume) {
      throw new AppError({
        statusCode: 404,
        code: 'RESUME_NOT_FOUND',
        message: 'Linked resume not found.',
        expose: true,
      });
    }
    return resume;
  }

  async function verifyCoverLetterOwnership(coverLetterId, userId) {
    if (!coverLetterId) return null;
    const letter = await repos.coverLetters.findById(coverLetterId, userId);
    if (!letter) {
      throw new AppError({
        statusCode: 404,
        code: 'COVER_LETTER_NOT_FOUND',
        message: 'Linked cover letter not found.',
        expose: true,
      });
    }
    return letter;
  }

  // ==================== 1. CAREER DASHBOARD ====================
  router.get(
    '/dashboard',
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const user = req.dbUser || (await repos.users.findById(userId));
      let migrationRequired = false;

      const safeQuery = async (fn, fallback) => {
        try {
          return await fn();
        } catch (err) {
          if (isMissingPhase5SchemaError(err)) {
            migrationRequired = true;
            return fallback;
          }
          throw err;
        }
      };

      const [
        rawResumes,
        rawCoverLetters,
        rawProfile,
        rawDocuments,
        rawFolders,
        rawApplications,
        rawInterviews,
        rawActivities,
      ] = await Promise.all([
        safeQuery(() => repos.resumes.find({ userId }, { limit: 100 }), []),
        safeQuery(() => repos.coverLetters.findByUser(userId), []),
        safeQuery(() => repos.careerProfiles.findByUser(userId), null),
        safeQuery(() => repos.careerDocuments.listByUser(userId), []),
        safeQuery(() => repos.documentFolders.listByUser(userId), []),
        safeQuery(() => repos.jobApplications.listByUser(userId), []),
        safeQuery(() => repos.interviews.listByUser(userId), []),
        safeQuery(() => repos.careerActivities.listRecent(userId, 15), []),
      ]);

      const resumesList = rawResumes.map((r) => ({
        ...r,
        payload: normalizeResumePayload(r.payload, r.templateId || 'ats'),
      }));

      const profile = normalizeCareerProfile(rawProfile || {}, user);
      const profileCompleteness = computeCareerProfileCompleteness(profile);

      const atsScores = resumesList
        .map((r) => Number(r.atsScore) || 0)
        .filter((s) => s > 0);
      const avgAtsScore = atsScores.length
        ? Math.round(atsScores.reduce((a, b) => a + b, 0) / atsScores.length)
        : 0;

      const statusCounts = {
        saved: 0,
        applied: 0,
        screening: 0,
        interview: 0,
        offer: 0,
        rejected: 0,
        withdrawn: 0,
      };
      for (const app of rawApplications) {
        if (statusCounts[app.status] !== undefined) {
          statusCounts[app.status] += 1;
        }
      }

      const now = Date.now();
      const upcomingInterviews = rawInterviews.filter(
        (iv) => ['scheduled', 'rescheduled'].includes(iv.status) && new Date(iv.scheduledAt).getTime() >= now - 3600_000
      );

      const dueFollowUps = rawApplications.filter((a) => {
        if (!a.followUpAt || ['rejected', 'withdrawn', 'offer'].includes(a.status)) return false;
        return new Date(a.followUpAt).getTime() <= now + 72 * 3600_000;
      });

      const allSkills = Array.from(
        new Set(profile.skills.flatMap((g) => g.items || []).filter(Boolean))
      );

      const recommendations = generateCareerRecommendations({
        profile,
        resumes: resumesList,
        coverLetters: rawCoverLetters,
        documents: rawDocuments,
        applications: rawApplications,
        interviews: rawInterviews,
      });

      res.json({
        ok: true,
        migrationRequired,
        profile,
        profileCompleteness,
        stats: {
          resumesCount: resumesList.length,
          masterResumesCount: resumesList.filter((r) => r.isMaster).length,
          coverLettersCount: rawCoverLetters.length,
          documentsCount: rawDocuments.length,
          foldersCount: rawFolders.length,
          avgAtsScore,
          applicationsTotal: rawApplications.length,
          applicationsByStatus: statusCounts,
          upcomingInterviewsCount: upcomingInterviews.length,
          dueFollowUpsCount: dueFollowUps.length,
          experienceCount: profile.experience.length,
          projectsCount: profile.projects.length,
          educationCount: profile.education.length,
          skillsCount: allSkills.length,
        },
        skillsOverview: {
          groups: profile.skills,
          totalSkills: allSkills.length,
          topSkills: allSkills.slice(0, 16),
        },
        upcomingInterviews: upcomingInterviews.slice(0, 5),
        dueFollowUps: dueFollowUps.slice(0, 5),
        recentActivities: rawActivities,
        recommendations,
      });
    })
  );

  // ==================== 2. CAREER PROFILE ====================
  router.get(
    '/profile',
    asyncHandler(async (req, res) => {
      const user = req.dbUser || (await repos.users.findById(req.user.id));
      let stored = null;
      let migrationRequired = false;
      try {
        stored = await repos.careerProfiles.findByUser(req.user.id);
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) {
          migrationRequired = true;
        } else {
          throw err;
        }
      }
      const profile = normalizeCareerProfile(stored || {}, user);
      res.json({
        ok: true,
        migrationRequired,
        hasSavedProfile: Boolean(stored),
        profile,
        completeness: computeCareerProfileCompleteness(profile),
      });
    })
  );

  router.put(
    '/profile',
    validateBody(careerProfileSchema),
    asyncHandler(async (req, res) => {
      const normalized = normalizeCareerProfile(req.body, req.dbUser);
      try {
        const saved = await repos.careerProfiles.upsert(req.user.id, normalized);
        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'profile_updated',
          entityType: 'career_profile',
          entityId: saved.id,
          title: 'Updated Career Profile',
          metadata: {
            experienceCount: saved.experience.length,
            educationCount: saved.education.length,
            projectsCount: saved.projects.length,
          },
        });
        res.json({
          ok: true,
          profile: saved,
          completeness: computeCareerProfileCompleteness(saved),
        });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  // Import/seed Career Profile from an existing user-owned resume (non-destructive merge or replace)
  router.post(
    '/profile/import-from-resume/:id',
    validateParams(uuidParamSchema),
    asyncHandler(async (req, res) => {
      const resume = await verifyResumeOwnership(req.params.id, req.user.id);
      const rPayload = normalizeResumePayload(resume.payload, resume.templateId || 'ats');

      let existing = null;
      try {
        existing = await repos.careerProfiles.findByUser(req.user.id);
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }

      const mode = req.body?.mode === 'replace' ? 'replace' : 'merge';
      const base = mode === 'replace' ? {} : existing || {};

      const mergeByKey = (existingArr = [], incomingArr = [], keyFn) => {
        const seen = new Set(existingArr.map(keyFn));
        const next = [...existingArr];
        for (const item of incomingArr) {
          const k = keyFn(item);
          if (!seen.has(k)) {
            seen.add(k);
            next.push(item);
          }
        }
        return next;
      };

      const mergeSkills = (existingGroups = [], incomingGroups = []) => {
        const map = new Map();
        for (const g of [...existingGroups, ...incomingGroups]) {
          const cat = g.category || 'Skills';
          const prev = map.get(cat) || { id: g.id || cat.toLowerCase(), category: cat, items: [] };
          const seen = new Set(prev.items.map((x) => x.toLowerCase()));
          for (const item of g.items || []) {
            if (!seen.has(item.toLowerCase())) {
              seen.add(item.toLowerCase());
              prev.items.push(item);
            }
          }
          map.set(cat, prev);
        }
        return Array.from(map.values());
      };

      const merged = normalizeCareerProfile({
        headline: base.headline || rPayload.basics?.headline || '',
        summary: base.summary || rPayload.summary?.content || '',
        phone: base.phone || rPayload.basics?.phone || '',
        location: base.location || rPayload.basics?.location || '',
        website: base.website || rPayload.basics?.website || '',
        linkedin: base.linkedin || rPayload.basics?.linkedin || '',
        github: base.github || rPayload.basics?.github || '',
        links: mergeByKey(base.links, rPayload.basics?.links, (l) => `${l.label}:${l.url}`.toLowerCase()),
        targetRoles: base.targetRoles?.length
          ? base.targetRoles
          : rPayload.meta?.targetRole
            ? [rPayload.meta.targetRole]
            : [],
        yearsExperience: base.yearsExperience ?? null,
        experience: mergeByKey(
          base.experience,
          rPayload.experience,
          (e) => `${e.role}|${e.company}|${e.startDate}`.toLowerCase()
        ),
        education: mergeByKey(
          base.education,
          rPayload.education,
          (ed) => `${ed.degree}|${ed.institution}`.toLowerCase()
        ),
        projects: mergeByKey(base.projects, rPayload.projects, (p) => `${p.name}`.toLowerCase()),
        skills: mergeSkills(base.skills, rPayload.skills),
        certifications: mergeByKey(base.certifications, rPayload.certifications, (c) => `${c.name}|${c.issuer}`.toLowerCase()),
        achievements: mergeByKey(base.achievements, rPayload.achievements, (a) => `${a.title}`.toLowerCase()),
        languages: mergeByKey(base.languages, rPayload.languages, (l) => `${l.language}`.toLowerCase()),
      });

      try {
        const saved = await repos.careerProfiles.upsert(req.user.id, merged);
        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'profile_seeded_from_resume',
          entityType: 'career_profile',
          entityId: saved.id,
          title: `Imported profile details from "${resume.title || 'Resume'}"`,
        });
        res.json({
          ok: true,
          profile: saved,
          completeness: computeCareerProfileCompleteness(saved),
        });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  // ==================== 3. DOCUMENT FOLDERS & SUBFOLDERS ====================
  router.get(
    '/folders',
    asyncHandler(async (req, res) => {
      try {
        const folders = await repos.documentFolders.listByUser(req.user.id);
        res.json({ ok: true, folders });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) {
          return res.json({ ok: true, folders: [], migrationRequired: true });
        }
        throw err;
      }
    })
  );

  router.post(
    '/folders',
    validateBody(folderCreateSchema),
    asyncHandler(async (req, res) => {
      try {
        if (req.body.parentId) {
          await verifyFolderOwnership(req.body.parentId, req.user.id);
        }
        const folder = await repos.documentFolders.create({
          userId: req.user.id,
          name: req.body.name,
          parentId: req.body.parentId || null,
          color: req.body.color || '#c5a059',
        });
        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'folder_created',
          entityType: 'folder',
          entityId: folder.id,
          title: `Created folder "${folder.name}"`,
        });
        res.status(201).json({ ok: true, folder });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.patch(
    '/folders/:id',
    validateParams(uuidParamSchema),
    validateBody(folderUpdateSchema),
    asyncHandler(async (req, res) => {
      try {
        const existing = await verifyFolderOwnership(req.params.id, req.user.id);
        if (req.body.parentId !== undefined && req.body.parentId !== null) {
          if (req.body.parentId === existing.id) {
            throw new AppError({
              statusCode: 400,
              code: 'INVALID_PARENT_FOLDER',
              message: 'A folder cannot be moved inside itself.',
              expose: true,
            });
          }
          await verifyFolderOwnership(req.body.parentId, req.user.id);
          // Prevent circular hierarchy
          const allFolders = await repos.documentFolders.listByUser(req.user.id);
          const byId = new Map(allFolders.map((f) => [f.id, f]));
          let cursor = byId.get(req.body.parentId);
          while (cursor) {
            if (cursor.id === existing.id) {
              throw new AppError({
                statusCode: 400,
                code: 'CIRCULAR_FOLDER_HIERARCHY',
                message: 'Cannot move a folder inside one of its own subfolders.',
                expose: true,
              });
            }
            cursor = cursor.parentId ? byId.get(cursor.parentId) : null;
          }
        }

        const folder = await repos.documentFolders.update(existing.id, req.user.id, req.body);
        res.json({ ok: true, folder });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.delete(
    '/folders/:id',
    validateParams(uuidParamSchema),
    asyncHandler(async (req, res) => {
      try {
        const deleted = await repos.documentFolders.delete(req.params.id, req.user.id);
        if (!deleted) {
          throw new AppError({ statusCode: 404, code: 'FOLDER_NOT_FOUND', message: 'Folder not found.', expose: true });
        }
        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'folder_deleted',
          entityType: 'folder',
          entityId: deleted.id,
          title: `Deleted folder "${deleted.name}"`,
        });
        res.json({ ok: true, message: 'Folder deleted' });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  // ==================== 4. UNIFIED DOCUMENT MANAGEMENT ====================
  router.get(
    '/documents/overview',
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      let migrationRequired = false;

      const safe = async (fn, fallback) => {
        try {
          return await fn();
        } catch (err) {
          if (isMissingPhase5SchemaError(err)) {
            migrationRequired = true;
            return fallback;
          }
          throw err;
        }
      };

      const [folders, rawResumes, coverLettersList, careerDocs] = await Promise.all([
        safe(() => repos.documentFolders.listByUser(userId), []),
        safe(() => repos.resumes.find({ userId }, { limit: 100 }), []),
        safe(() => repos.coverLetters.findByUser(userId), []),
        safe(() => repos.careerDocuments.listByUser(userId), []),
      ]);

      const resumesList = rawResumes.map((r) => ({
        ...r,
        payload: normalizeResumePayload(r.payload, r.templateId || 'ats'),
      }));

      res.json({
        ok: true,
        migrationRequired,
        folders,
        resumes: resumesList,
        coverLetters: coverLettersList,
        documents: careerDocs,
      });
    })
  );

  // Organize resume (folder, tags, favorite, title)
  router.patch(
    '/resumes/:id/organize',
    validateParams(uuidParamSchema),
    validateBody(organizeItemSchema),
    asyncHandler(async (req, res) => {
      const existing = await verifyResumeOwnership(req.params.id, req.user.id);
      try {
        if (req.body.folderId) {
          await verifyFolderOwnership(req.body.folderId, req.user.id);
        }
        const updated = await repos.resumes.update(existing.id, req.user.id, {
          ...(req.body.title !== undefined ? { title: req.body.title } : {}),
          ...(req.body.folderId !== undefined ? { folderId: req.body.folderId } : {}),
          ...(req.body.tags !== undefined ? { tags: req.body.tags } : {}),
          ...(req.body.isFavorite !== undefined ? { isFavorite: req.body.isFavorite } : {}),
        });
        res.json({ ok: true, resume: updated });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  // Organize / Duplicate / Version Cover Letters
  router.patch(
    '/cover-letters/:id/organize',
    validateParams(uuidParamSchema),
    validateBody(organizeItemSchema),
    asyncHandler(async (req, res) => {
      try {
        const existing = await verifyCoverLetterOwnership(req.params.id, req.user.id);
        if (req.body.folderId) {
          await verifyFolderOwnership(req.body.folderId, req.user.id);
        }
        const updated = await repos.coverLetters.update(existing.id, req.user.id, req.body);
        res.json({ ok: true, coverLetter: updated });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.post(
    '/cover-letters/:id/duplicate',
    validateParams(uuidParamSchema),
    asyncHandler(async (req, res) => {
      try {
        const existing = await verifyCoverLetterOwnership(req.params.id, req.user.id);
        const created = await repos.coverLetters.create({
          userId: req.user.id,
          resumeId: existing.resumeId,
          title: `${existing.title || 'Cover Letter'} (Copy)`,
          targetRole: existing.targetRole,
          companyName: existing.companyName,
          tone: existing.tone,
          subject: existing.subject,
          greeting: existing.greeting,
          body: existing.body,
          signOff: existing.signOff,
          highlightsUsed: existing.highlightsUsed,
        });
        // Preserve folder & tags if migration 006 columns exist
        if (existing.folderId || existing.tags?.length) {
          await repos.coverLetters.update(created.id, req.user.id, {
            folderId: existing.folderId || null,
            tags: existing.tags || [],
          });
        }
        const finalDoc = await repos.coverLetters.findById(created.id, req.user.id);
        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'cover_letter_duplicated',
          entityType: 'cover_letter',
          entityId: created.id,
          title: `Duplicated cover letter "${created.title}"`,
        });
        res.status(201).json({ ok: true, coverLetter: finalDoc || created });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.get(
    '/cover-letters/:id/versions',
    validateParams(uuidParamSchema),
    asyncHandler(async (req, res) => {
      try {
        await verifyCoverLetterOwnership(req.params.id, req.user.id);
        const versions = await repos.documentVersions.listByEntity(req.user.id, 'cover_letter', req.params.id);
        res.json({ ok: true, versions });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.post(
    '/cover-letters/:id/versions',
    validateParams(uuidParamSchema),
    asyncHandler(async (req, res) => {
      try {
        const existing = await verifyCoverLetterOwnership(req.params.id, req.user.id);
        const version = await repos.documentVersions.create({
          userId: req.user.id,
          entityType: 'cover_letter',
          entityId: existing.id,
          label: String(req.body?.label || '').trim().slice(0, 120) || 'Snapshot',
          snapshot: {
            title: existing.title,
            targetRole: existing.targetRole,
            companyName: existing.companyName,
            tone: existing.tone,
            subject: existing.subject,
            greeting: existing.greeting,
            body: existing.body,
            signOff: existing.signOff,
            highlightsUsed: existing.highlightsUsed,
          },
        });
        res.status(201).json({ ok: true, version });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.post(
    '/cover-letters/:id/versions/:versionId/restore',
    validateParams(versionParamSchema),
    asyncHandler(async (req, res) => {
      try {
        const existing = await verifyCoverLetterOwnership(req.params.id, req.user.id);
        const version = await repos.documentVersions.findById(
          req.params.versionId,
          req.user.id,
          'cover_letter',
          existing.id
        );
        if (!version) {
          throw new AppError({ statusCode: 404, code: 'VERSION_NOT_FOUND', message: 'Version not found.', expose: true });
        }

        // Backup current state before restoring
        await repos.documentVersions.create({
          userId: req.user.id,
          entityType: 'cover_letter',
          entityId: existing.id,
          label: 'Pre-restore backup',
          snapshot: {
            title: existing.title,
            targetRole: existing.targetRole,
            companyName: existing.companyName,
            tone: existing.tone,
            subject: existing.subject,
            greeting: existing.greeting,
            body: existing.body,
            signOff: existing.signOff,
            highlightsUsed: existing.highlightsUsed,
          },
        });

        const snap = version.snapshot || {};
        const updated = await repos.coverLetters.update(existing.id, req.user.id, {
          title: snap.title || existing.title,
          targetRole: snap.targetRole ?? existing.targetRole,
          companyName: snap.companyName ?? existing.companyName,
          tone: snap.tone || existing.tone,
          subject: snap.subject ?? existing.subject,
          greeting: snap.greeting ?? existing.greeting,
          body: snap.body || existing.body,
          signOff: snap.signOff ?? existing.signOff,
          highlightsUsed: Array.isArray(snap.highlightsUsed) ? snap.highlightsUsed : [],
        });

        res.json({ ok: true, coverLetter: updated });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  // Uploaded Career Documents (Private Storage)
  router.post(
    '/documents/upload',
    importLimiter,
    docUpload.single('file'),
    asyncHandler(async (req, res) => {
      if (!req.file?.buffer) {
        throw new AppError({
          statusCode: 400,
          code: 'FILE_REQUIRED',
          message: 'Please attach a file (PDF, DOCX, TXT, MD, PNG, JPEG, or WebP up to 10 MB).',
          expose: true,
        });
      }

      const folderId = req.body?.folderId ? String(req.body.folderId).trim() : null;
      if (folderId) {
        await verifyFolderOwnership(folderId, req.user.id);
      }

      const docType = ['resume', 'cover_letter', 'certificate', 'transcript', 'portfolio', 'other'].includes(
        req.body?.docType
      )
        ? req.body.docType
        : 'other';

      let tags = [];
      if (req.body?.tags) {
        try {
          const parsed = typeof req.body.tags === 'string' ? JSON.parse(req.body.tags) : req.body.tags;
          if (Array.isArray(parsed)) {
            tags = parsed.map((t) => String(t).trim()).filter(Boolean).slice(0, 20);
          }
        } catch {
          tags = String(req.body.tags)
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean)
            .slice(0, 20);
        }
      }

      const storedFile = await docService.upload({
        userId: req.user.id,
        buffer: req.file.buffer,
        originalName: req.file.originalname,
        mimetype: req.file.mimetype,
      });

      const title =
        String(req.body?.title || '').trim().slice(0, 200) ||
        storedFile.fileName.replace(/\.[^.]+$/, '') ||
        'Uploaded Document';

      try {
        const created = await repos.careerDocuments.create({
          userId: req.user.id,
          folderId,
          title,
          fileName: storedFile.fileName,
          docType,
          mimeType: storedFile.mimeType,
          sizeBytes: storedFile.sizeBytes,
          storageBucket: storedFile.bucket,
          storagePath: storedFile.storagePath,
          tags,
          notes: String(req.body?.notes || '').trim().slice(0, 2000),
          versionNumber: 1,
        });

        await repos.documentVersions.create({
          userId: req.user.id,
          entityType: 'career_document',
          entityId: created.id,
          label: 'Initial upload',
          snapshot: {
            title: created.title,
            fileName: created.fileName,
            mimeType: created.mimeType,
            sizeBytes: created.sizeBytes,
            storageBucket: created.storageBucket,
            storagePath: created.storagePath,
          },
        });

        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'document_uploaded',
          entityType: 'career_document',
          entityId: created.id,
          title: `Uploaded document "${created.title}"`,
        });

        res.status(201).json({ ok: true, document: created });
      } catch (err) {
        await docService.remove([{ bucket: storedFile.bucket, path: storedFile.storagePath }]);
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.get(
    '/documents/:id/download',
    validateParams(uuidParamSchema),
    asyncHandler(async (req, res) => {
      const doc = await repos.careerDocuments.findById(req.params.id, req.user.id);
      if (!doc) {
        throw new AppError({ statusCode: 404, code: 'DOCUMENT_NOT_FOUND', message: 'Document not found.', expose: true });
      }

      const buffer = await docService.download({
        bucket: doc.storageBucket,
        storagePath: doc.storagePath,
      });

      const safeName = sanitizeDownloadFilename(doc.fileName, 'document');
      res.setHeader('Content-Type', doc.mimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(buffer);
    })
  );

  router.patch(
    '/documents/:id',
    validateParams(uuidParamSchema),
    validateBody(careerDocUpdateSchema),
    asyncHandler(async (req, res) => {
      try {
        const existing = await repos.careerDocuments.findById(req.params.id, req.user.id);
        if (!existing) {
          throw new AppError({ statusCode: 404, code: 'DOCUMENT_NOT_FOUND', message: 'Document not found.', expose: true });
        }
        if (req.body.folderId) {
          await verifyFolderOwnership(req.body.folderId, req.user.id);
        }
        const updated = await repos.careerDocuments.update(existing.id, req.user.id, req.body);
        res.json({ ok: true, document: updated });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.post(
    '/documents/:id/duplicate',
    validateParams(uuidParamSchema),
    asyncHandler(async (req, res) => {
      try {
        const existing = await repos.careerDocuments.findById(req.params.id, req.user.id);
        if (!existing) {
          throw new AppError({ statusCode: 404, code: 'DOCUMENT_NOT_FOUND', message: 'Document not found.', expose: true });
        }
        const ext = (existing.fileName.split('.').pop() || 'bin').toLowerCase();
        const copied = await docService.duplicate({
          userId: req.user.id,
          sourceBucket: existing.storageBucket,
          sourcePath: existing.storagePath,
          ext,
          mimeType: existing.mimeType,
        });

        const created = await repos.careerDocuments.create({
          userId: req.user.id,
          folderId: existing.folderId,
          title: `${existing.title} (Copy)`,
          fileName: existing.fileName,
          docType: existing.docType,
          mimeType: existing.mimeType,
          sizeBytes: copied.sizeBytes,
          storageBucket: copied.bucket,
          storagePath: copied.storagePath,
          tags: existing.tags || [],
          isFavorite: false,
          notes: existing.notes || '',
          versionNumber: 1,
        });

        await repos.documentVersions.create({
          userId: req.user.id,
          entityType: 'career_document',
          entityId: created.id,
          label: 'Duplicated from original',
          snapshot: {
            title: created.title,
            fileName: created.fileName,
            mimeType: created.mimeType,
            sizeBytes: created.sizeBytes,
            storageBucket: created.storageBucket,
            storagePath: created.storagePath,
          },
        });

        res.status(201).json({ ok: true, document: created });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.delete(
    '/documents/:id',
    validateParams(uuidParamSchema),
    asyncHandler(async (req, res) => {
      try {
        const existing = await repos.careerDocuments.findById(req.params.id, req.user.id);
        if (!existing) {
          throw new AppError({ statusCode: 404, code: 'DOCUMENT_NOT_FOUND', message: 'Document not found.', expose: true });
        }
        const versions = await repos.documentVersions.listByEntity(req.user.id, 'career_document', existing.id);
        await repos.careerDocuments.delete(existing.id, req.user.id);

        const pathsToDelete = [
          { bucket: existing.storageBucket, path: existing.storagePath },
          ...versions.map((v) => ({
            bucket: v.snapshot?.storageBucket || existing.storageBucket,
            path: v.snapshot?.storagePath,
          })),
        ];
        await docService.remove(pathsToDelete);

        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'document_deleted',
          entityType: 'career_document',
          entityId: existing.id,
          title: `Deleted document "${existing.title}"`,
        });

        res.json({ ok: true, message: 'Document deleted' });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.get(
    '/documents/:id/versions',
    validateParams(uuidParamSchema),
    asyncHandler(async (req, res) => {
      try {
        const existing = await repos.careerDocuments.findById(req.params.id, req.user.id);
        if (!existing) {
          throw new AppError({ statusCode: 404, code: 'DOCUMENT_NOT_FOUND', message: 'Document not found.', expose: true });
        }
        const versions = await repos.documentVersions.listByEntity(req.user.id, 'career_document', existing.id);
        res.json({ ok: true, versions });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.post(
    '/documents/:id/versions',
    importLimiter,
    validateParams(uuidParamSchema),
    docUpload.single('file'),
    asyncHandler(async (req, res) => {
      if (!req.file?.buffer) {
        throw new AppError({
          statusCode: 400,
          code: 'FILE_REQUIRED',
          message: 'Please attach a replacement file for the new version.',
          expose: true,
        });
      }

      const existing = await repos.careerDocuments.findById(req.params.id, req.user.id);
      if (!existing) {
        throw new AppError({ statusCode: 404, code: 'DOCUMENT_NOT_FOUND', message: 'Document not found.', expose: true });
      }

      const storedFile = await docService.upload({
        userId: req.user.id,
        buffer: req.file.buffer,
        originalName: req.file.originalname,
        mimetype: req.file.mimetype,
      });

      try {
        const version = await repos.documentVersions.create({
          userId: req.user.id,
          entityType: 'career_document',
          entityId: existing.id,
          label: String(req.body?.label || '').trim().slice(0, 120) || `Upload v${(existing.versionNumber || 1) + 1}`,
          snapshot: {
            title: existing.title,
            fileName: storedFile.fileName,
            mimeType: storedFile.mimeType,
            sizeBytes: storedFile.sizeBytes,
            storageBucket: storedFile.bucket,
            storagePath: storedFile.storagePath,
          },
        });

        const updated = await repos.careerDocuments.update(existing.id, req.user.id, {
          fileName: storedFile.fileName,
          mimeType: storedFile.mimeType,
          sizeBytes: storedFile.sizeBytes,
          storageBucket: storedFile.bucket,
          storagePath: storedFile.storagePath,
          versionNumber: version.versionNumber,
        });

        res.status(201).json({ ok: true, document: updated, version });
      } catch (err) {
        await docService.remove([{ bucket: storedFile.bucket, path: storedFile.storagePath }]);
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.get(
    '/documents/:id/versions/:versionId/download',
    validateParams(versionParamSchema),
    asyncHandler(async (req, res) => {
      const existing = await repos.careerDocuments.findById(req.params.id, req.user.id);
      if (!existing) {
        throw new AppError({ statusCode: 404, code: 'DOCUMENT_NOT_FOUND', message: 'Document not found.', expose: true });
      }
      const version = await repos.documentVersions.findById(
        req.params.versionId,
        req.user.id,
        'career_document',
        existing.id
      );
      if (!version || !version.snapshot?.storagePath) {
        throw new AppError({ statusCode: 404, code: 'VERSION_NOT_FOUND', message: 'Document version not found.', expose: true });
      }

      const buffer = await docService.download({
        bucket: version.snapshot.storageBucket || existing.storageBucket,
        storagePath: version.snapshot.storagePath,
      });

      const safeName = sanitizeDownloadFilename(version.snapshot.fileName || existing.fileName, 'document');
      res.setHeader('Content-Type', version.snapshot.mimeType || existing.mimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(buffer);
    })
  );

  router.post(
    '/documents/:id/versions/:versionId/restore',
    validateParams(versionParamSchema),
    asyncHandler(async (req, res) => {
      const existing = await repos.careerDocuments.findById(req.params.id, req.user.id);
      if (!existing) {
        throw new AppError({ statusCode: 404, code: 'DOCUMENT_NOT_FOUND', message: 'Document not found.', expose: true });
      }
      const version = await repos.documentVersions.findById(
        req.params.versionId,
        req.user.id,
        'career_document',
        existing.id
      );
      if (!version || !version.snapshot?.storagePath) {
        throw new AppError({ statusCode: 404, code: 'VERSION_NOT_FOUND', message: 'Document version not found.', expose: true });
      }
      const updated = await repos.careerDocuments.update(existing.id, req.user.id, {
        fileName: version.snapshot.fileName || existing.fileName,
        mimeType: version.snapshot.mimeType || existing.mimeType,
        sizeBytes: version.snapshot.sizeBytes ?? existing.sizeBytes,
        storageBucket: version.snapshot.storageBucket || existing.storageBucket,
        storagePath: version.snapshot.storagePath,
        versionNumber: version.versionNumber,
      });
      res.json({ ok: true, document: updated });
    })
  );

  // ==================== 5. JOB APPLICATION TRACKER ====================
  router.get(
    '/applications',
    asyncHandler(async (req, res) => {
      try {
        const list = await repos.jobApplications.listByUser(req.user.id);
        res.json({ ok: true, applications: list });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) {
          return res.json({ ok: true, applications: [], migrationRequired: true });
        }
        throw err;
      }
    })
  );

  router.post(
    '/applications',
    validateBody(jobApplicationSchema),
    asyncHandler(async (req, res) => {
      try {
        if (req.body.resumeId) await verifyResumeOwnership(req.body.resumeId, req.user.id);
        if (req.body.coverLetterId) await verifyCoverLetterOwnership(req.body.coverLetterId, req.user.id);

        const created = await repos.jobApplications.create({
          userId: req.user.id,
          ...req.body,
        });
        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'application_created',
          entityType: 'job_application',
          entityId: created.id,
          title: `Added job: ${created.position} at ${created.company}`,
          metadata: { status: created.status },
        });
        res.status(201).json({ ok: true, application: created });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.get(
    '/applications/:id',
    validateParams(uuidParamSchema),
    asyncHandler(async (req, res) => {
      try {
        const app = await repos.jobApplications.findById(req.params.id, req.user.id);
        if (!app) {
          throw new AppError({ statusCode: 404, code: 'APPLICATION_NOT_FOUND', message: 'Job application not found.', expose: true });
        }
        res.json({ ok: true, application: app });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.put(
    '/applications/:id',
    validateParams(uuidParamSchema),
    validateBody(jobApplicationSchema.partial()),
    asyncHandler(async (req, res) => {
      try {
        const existing = await repos.jobApplications.findById(req.params.id, req.user.id);
        if (!existing) {
          throw new AppError({ statusCode: 404, code: 'APPLICATION_NOT_FOUND', message: 'Job application not found.', expose: true });
        }
        if (req.body.resumeId) await verifyResumeOwnership(req.body.resumeId, req.user.id);
        if (req.body.coverLetterId) await verifyCoverLetterOwnership(req.body.coverLetterId, req.user.id);

        const updated = await repos.jobApplications.update(existing.id, req.user.id, req.body);
        if (req.body.status && req.body.status !== existing.status) {
          await safeRecordActivity(repos.careerActivities, {
            userId: req.user.id,
            activityType: 'application_status_changed',
            entityType: 'job_application',
            entityId: updated.id,
            title: `Moved ${updated.company} (${updated.position}) to ${updated.status}`,
            metadata: { from: existing.status, to: updated.status },
          });
        }
        res.json({ ok: true, application: updated });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  const statusUpdateSchema = z.object({
    status: z.enum(['saved', 'applied', 'screening', 'interview', 'offer', 'rejected', 'withdrawn']),
  });

  router.patch(
    '/applications/:id/status',
    validateParams(uuidParamSchema),
    validateBody(statusUpdateSchema),
    asyncHandler(async (req, res) => {
      try {
        const existing = await repos.jobApplications.findById(req.params.id, req.user.id);
        if (!existing) {
          throw new AppError({ statusCode: 404, code: 'APPLICATION_NOT_FOUND', message: 'Job application not found.', expose: true });
        }
        const updates = { status: req.body.status };
        if (req.body.status === 'applied' && !existing.appliedAt) {
          updates.appliedAt = new Date().toISOString();
        }
        const updated = await repos.jobApplications.update(existing.id, req.user.id, updates);
        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'application_status_changed',
          entityType: 'job_application',
          entityId: updated.id,
          title: `Moved ${updated.company} (${updated.position}) to ${updated.status}`,
        });
        res.json({ ok: true, application: updated });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.delete(
    '/applications/:id',
    validateParams(uuidParamSchema),
    asyncHandler(async (req, res) => {
      try {
        const deleted = await repos.jobApplications.delete(req.params.id, req.user.id);
        if (!deleted) {
          throw new AppError({ statusCode: 404, code: 'APPLICATION_NOT_FOUND', message: 'Job application not found.', expose: true });
        }
        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'application_deleted',
          entityType: 'job_application',
          entityId: deleted.id,
          title: `Removed application: ${deleted.position} at ${deleted.company}`,
        });
        res.json({ ok: true, message: 'Application deleted' });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  // ==================== 6. INTERVIEW MANAGEMENT ====================
  router.get(
    '/interviews',
    asyncHandler(async (req, res) => {
      try {
        const list = await repos.interviews.listByUser(req.user.id);
        res.json({ ok: true, interviews: list });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) {
          return res.json({ ok: true, interviews: [], migrationRequired: true });
        }
        throw err;
      }
    })
  );

  router.post(
    '/interviews',
    validateBody(interviewSchema),
    asyncHandler(async (req, res) => {
      try {
        if (req.body.applicationId) {
          const app = await repos.jobApplications.findById(req.body.applicationId, req.user.id);
          if (!app) {
            throw new AppError({
              statusCode: 404,
              code: 'APPLICATION_NOT_FOUND',
              message: 'Linked job application not found.',
              expose: true,
            });
          }
        }
        const created = await repos.interviews.create({
          userId: req.user.id,
          ...req.body,
        });
        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'interview_scheduled',
          entityType: 'interview',
          entityId: created.id,
          title: `Scheduled ${created.stage.replace(/_/g, ' ')} interview with ${created.company}`,
          metadata: { scheduledAt: created.scheduledAt },
        });
        res.status(201).json({ ok: true, interview: created });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.put(
    '/interviews/:id',
    validateParams(uuidParamSchema),
    validateBody(interviewSchema.partial()),
    asyncHandler(async (req, res) => {
      try {
        const existing = await repos.interviews.findById(req.params.id, req.user.id);
        if (!existing) {
          throw new AppError({ statusCode: 404, code: 'INTERVIEW_NOT_FOUND', message: 'Interview not found.', expose: true });
        }
        if (req.body.applicationId) {
          const app = await repos.jobApplications.findById(req.body.applicationId, req.user.id);
          if (!app) {
            throw new AppError({
              statusCode: 404,
              code: 'APPLICATION_NOT_FOUND',
              message: 'Linked job application not found.',
              expose: true,
            });
          }
        }
        const updated = await repos.interviews.update(existing.id, req.user.id, req.body);
        res.json({ ok: true, interview: updated });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.delete(
    '/interviews/:id',
    validateParams(uuidParamSchema),
    asyncHandler(async (req, res) => {
      try {
        const deleted = await repos.interviews.delete(req.params.id, req.user.id);
        if (!deleted) {
          throw new AppError({ statusCode: 404, code: 'INTERVIEW_NOT_FOUND', message: 'Interview not found.', expose: true });
        }
        res.json({ ok: true, message: 'Interview deleted' });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  // ==================== 7. JOB & CAREER ASSISTANCE ====================
  const matchRequestSchema = z.object({
    applicationId: z.string().uuid().optional(),
    jobDescription: z.string().max(12000).optional(),
    targetRole: z.string().trim().max(150).optional(),
    company: z.string().trim().max(150).optional(),
  });

  // Deterministic resume recommendation & skill/requirement gap analysis (zero AI quota)
  router.post(
    '/assistance/match',
    validateBody(matchRequestSchema),
    asyncHandler(async (req, res) => {
      let jobDescription = req.body.jobDescription || '';
      let targetRole = req.body.targetRole || '';
      let company = req.body.company || '';

      if (req.body.applicationId) {
        const app = await repos.jobApplications.findById(req.body.applicationId, req.user.id);
        if (!app) {
          throw new AppError({ statusCode: 404, code: 'APPLICATION_NOT_FOUND', message: 'Job application not found.', expose: true });
        }
        jobDescription = jobDescription || app.jobDescription;
        targetRole = targetRole || app.position;
        company = company || app.company;
      }

      if (!jobDescription.trim() && !targetRole.trim()) {
        throw new AppError({
          statusCode: 400,
          code: 'JOB_CONTEXT_REQUIRED',
          message: 'Provide a job description, target role, or saved job application.',
          expose: true,
        });
      }

      const resumesList = await repos.resumes.find({ userId: req.user.id }, { limit: 100 });
      const result = recommendResumesForJob(resumesList, {
        jobDescription,
        targetRole,
        company,
      });

      res.json({ ok: true, ...result });
    })
  );

  const interviewPrepRequestSchema = z.object({
    resumeId: z.string().uuid().optional(),
    applicationId: z.string().uuid().optional(),
    jobDescription: z.string().max(12000).optional(),
    company: z.string().trim().max(150).optional(),
    position: z.string().trim().max(150).optional(),
    stage: z.string().trim().max(60).optional().default('technical'),
  });

  // AI Interview Prep + Honest Skill & Experience Gaps (Phase 4 quota-enforced)
  router.post(
    '/assistance/interview-prep',
    aiLimiter,
    validateBody(interviewPrepRequestSchema),
    asyncHandler(async (req, res) => {
      if (!aiHelpers.isConfigured()) {
        throw new AppError({
          statusCode: 503,
          code: 'AI_UNAVAILABLE',
          message: 'AI assistant is not configured on this server.',
          expose: true,
        });
      }

      const dbUser = req.dbUser || (await repos.users.findById(req.user.id));
      if (!dbUser || !isAccountActive(dbUser)) {
        throw new AppError({ statusCode: 403, code: 'ACCOUNT_SUSPENDED', message: 'Your account is not active.', expose: true });
      }

      let resumeRow = null;
      if (req.body.resumeId) {
        resumeRow = await verifyResumeOwnership(req.body.resumeId, req.user.id);
      } else {
        const list = await repos.resumes.find({ userId: req.user.id }, { limit: 10 });
        resumeRow = list.find((r) => r.isMaster) || list[0] || null;
      }

      let jobDescription = req.body.jobDescription || '';
      let company = req.body.company || '';
      let position = req.body.position || '';

      if (req.body.applicationId) {
        const app = await repos.jobApplications.findById(req.body.applicationId, req.user.id);
        if (!app) {
          throw new AppError({ statusCode: 404, code: 'APPLICATION_NOT_FOUND', message: 'Job application not found.', expose: true });
        }
        jobDescription = jobDescription || app.jobDescription;
        company = company || app.company;
        position = position || app.position;
      }

      if (!jobDescription.trim() && !position.trim()) {
        throw new AppError({
          statusCode: 400,
          code: 'JOB_CONTEXT_REQUIRED',
          message: 'Provide a job description, position title, or saved job application.',
          expose: true,
        });
      }

      const resumePayload = resumeRow
        ? normalizeResumePayload(resumeRow.payload, resumeRow.templateId || 'ats')
        : normalizeResumePayload({}, 'ats');

      const slot = await aiHelpers.reserveQuota(dbUser);
      try {
        const prep = await aiHelpers.generateInterviewPrep(resumePayload, {
          jobDescription,
          company,
          position,
          stage: req.body.stage,
        });

        const aiUsage = await slot.commit({
          endpoint: 'career-interview-prep',
          model: prep._meta?.model || aiHelpers.getModel(),
          promptTokens: prep._meta?.usage?.promptTokens || 0,
          completionTokens: prep._meta?.usage?.completionTokens || 0,
        });

        const { _meta, ...cleanPrep } = prep;
        res.json({
          ok: true,
          resumeId: resumeRow?.id || null,
          resumeTitle: resumeRow?.title || 'Career Profile Baseline',
          ...cleanPrep,
          aiUsage,
        });
      } finally {
        slot?.release();
      }
    })
  );

  // ==================== 8. ACTIVITIES ====================
  router.get(
    '/activities',
    asyncHandler(async (req, res) => {
      try {
        const activities = await repos.careerActivities.listRecent(req.user.id, req.query.limit || 25);
        res.json({ ok: true, activities });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) {
          return res.json({ ok: true, activities: [], migrationRequired: true });
        }
        throw err;
      }
    })
  );

  return router;
}

export default createCareerRouter();
