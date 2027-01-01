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
import {
  userSkillRequirements,
  assessmentResults,
  skillCatalog,
  skillCategories,
} from '../lib/assessmentDb.js';
import { isAccountActive, isActivePremium } from '../utils/premium.js';
import { isAIConfigured, getConfiguredModel } from '../services/ai.service.js';
import { generateInterviewPrepDeterministic } from '../services/deterministicAi.service.js';
import { reserveAiQuotaSlot, isMissingUsageTableError } from '../services/aiQuota.service.js';
import {
  collectSkillEvidence,
  loadUserAssessmentSnapshot,
} from '../services/skillEvidence.service.js';
import {
  normalizeResumePayload,
  experienceItemSchema,
  educationItemSchema,
  skillGroupSchema,
  achievementItemSchema,
  languageItemSchema,
} from '../schemas/resume.schema.js';
import {
  careerProfileSchema,
  careerProfileInputSchema,
  careerProjectItemSchema,
  careerCertificationItemSchema,
  WORK_MODES,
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
  PROFILE_ARRAY_SECTIONS,
  buildUnifiedProfileState,
  buildResumeImportPreview,
  sanitizeAccountSummary,
} from '../services/careerProfile.service.js';
import {
  uploadProtectedDocument,
  downloadProtectedDocument,
  duplicateProtectedDocument,
  removeProtectedDocuments,
  sanitizeDownloadFilename,
  isPreviewableMimeType,
  resolveDocumentExtension,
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

function assertPreviewableMimeType(mimeType) {
  if (!isPreviewableMimeType(mimeType)) {
    throw new AppError({
      statusCode: 415,
      code: 'PREVIEW_UNSUPPORTED',
      message: 'Inline preview is only available for PDF, JPEG, PNG, WebP, TXT, and Markdown files. Please download this file instead.',
      expose: true,
    });
  }
}

function sendProtectedDocumentResponse(res, { buffer, fileName, mimeType, inline = false }) {
  const safeName = sanitizeDownloadFilename(fileName, 'document');
  const rawType = mimeType || 'application/octet-stream';

  if (inline) {
    assertPreviewableMimeType(rawType);
    const contentType =
      rawType === 'text/plain' || rawType === 'text/markdown' ? `${rawType}; charset=utf-8` : rawType;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  } else {
    res.setHeader('Content-Type', rawType);
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  }

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(buffer);
}

function coverLetterSnapshotMatches(letter, snap) {
  if (!letter || !snap || typeof snap !== 'object') return false;
  const normHighlights = (arr) => JSON.stringify(Array.isArray(arr) ? arr : []);
  return (
    (letter.title ?? '') === (snap.title ?? '') &&
    (letter.targetRole ?? '') === (snap.targetRole ?? '') &&
    (letter.companyName ?? '') === (snap.companyName ?? '') &&
    (letter.tone ?? '') === (snap.tone ?? '') &&
    (letter.subject ?? '') === (snap.subject ?? '') &&
    (letter.greeting ?? '') === (snap.greeting ?? '') &&
    (letter.body ?? '') === (snap.body ?? '') &&
    (letter.signOff ?? '') === (snap.signOff ?? '') &&
    normHighlights(letter.highlightsUsed) === normHighlights(snap.highlightsUsed)
  );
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
    userSkillRequirements: deps.userSkillRequirements || userSkillRequirements,
    assessmentResults: deps.assessmentResults || assessmentResults,
    skillCatalog: deps.skillCatalog || skillCatalog,
    skillCategories: deps.skillCategories || skillCategories,
  };
  const authMw = deps.authMiddleware || authMiddleware;
  const storageClient = deps.storageClient;
  const docService = {
    upload: deps.uploadProtectedDocument || ((opts) => uploadProtectedDocument({ ...opts, storageClient })),
    download: deps.downloadProtectedDocument || ((opts) => downloadProtectedDocument({ ...opts, storageClient })),
    duplicate: deps.duplicateProtectedDocument || ((opts) => duplicateProtectedDocument({ ...opts, storageClient })),
    remove: deps.removeProtectedDocuments || ((paths, opts) => removeProtectedDocuments(paths, storageClient, opts)),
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
        assessmentSnapshot,
      ] = await Promise.all([
        safeQuery(() => repos.resumes.find({ userId }, { limit: 100 }), []),
        safeQuery(() => repos.coverLetters.findByUser(userId), []),
        safeQuery(() => repos.careerProfiles.findByUser(userId), null),
        safeQuery(() => repos.careerDocuments.listByUser(userId), []),
        safeQuery(() => repos.documentFolders.listByUser(userId), []),
        safeQuery(() => repos.jobApplications.listByUser(userId), []),
        safeQuery(() => repos.interviews.listByUser(userId), []),
        safeQuery(() => repos.careerActivities.listRecent(userId, 15), []),
        loadUserAssessmentSnapshot(userId, repos),
      ]);

      const resumesList = rawResumes.map((r) => ({
        ...r,
        payload: normalizeResumePayload(r.payload, r.templateId || 'ats'),
      }));

      const profile = normalizeCareerProfile(rawProfile || {}, rawProfile ? null : user);
      const profileCompleteness = computeCareerProfileCompleteness(profile);
      const skillEvidence = collectSkillEvidence({
        profile,
        requirements: assessmentSnapshot.requirements,
        results: assessmentSnapshot.results,
        catalog: assessmentSnapshot.catalog,
        categories: assessmentSnapshot.categories,
      });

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
        skillEvidence,
        assessmentResults: assessmentSnapshot.results,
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
          assessedSkillsCount: skillEvidence.summary.totalAssessed,
          pendingAssessmentsCount:
            skillEvidence.summary.totalPendingAssessment + skillEvidence.summary.totalFailedAssessment,
        },
        skillsOverview: {
          groups: profile.skills,
          totalSkills: allSkills.length,
          topSkills: allSkills.slice(0, 16),
          assessedCount: skillEvidence.summary.totalAssessed,
          pendingAssessmentCount: skillEvidence.summary.totalPendingAssessment,
          failedAssessmentCount: skillEvidence.summary.totalFailedAssessment,
          selfReportedCount: skillEvidence.summary.totalSelfReported,
          projectSupportedCount: skillEvidence.summary.totalProjectSupported,
          experienceSupportedCount: skillEvidence.summary.totalExperienceSupported,
        },
        skillEvidence,
        upcomingInterviews: upcomingInterviews.slice(0, 5),
        dueFollowUps: dueFollowUps.slice(0, 5),
        recentActivities: rawActivities,
        recommendations,
      });
    })
  );

  router.get(
    '/recommendations',
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const user = req.dbUser || (await repos.users.findById(userId));
      const safe = async (fn, fallback) => {
        try {
          return await fn();
        } catch (err) {
          if (isMissingPhase5SchemaError(err)) return fallback;
          throw err;
        }
      };
      const [rawResumes, rawCoverLetters, rawProfile, rawDocuments, rawApplications, rawInterviews, assessmentSnapshot] =
        await Promise.all([
          safe(() => repos.resumes.find({ userId }, { limit: 100 }), []),
          safe(() => repos.coverLetters.findByUser(userId), []),
          safe(() => repos.careerProfiles.findByUser(userId), null),
          safe(() => repos.careerDocuments.listByUser(userId), []),
          safe(() => repos.jobApplications.listByUser(userId), []),
          safe(() => repos.interviews.listByUser(userId), []),
          loadUserAssessmentSnapshot(userId, repos),
        ]);
      const resumesList = rawResumes.map((r) => ({
        ...r,
        payload: normalizeResumePayload(r.payload, r.templateId || 'ats'),
      }));
      const profile = normalizeCareerProfile(rawProfile || {}, rawProfile ? null : user);
      const skillEvidence = collectSkillEvidence({
        profile,
        requirements: assessmentSnapshot.requirements,
        results: assessmentSnapshot.results,
        catalog: assessmentSnapshot.catalog,
        categories: assessmentSnapshot.categories,
      });
      const recommendations = generateCareerRecommendations({
        profile,
        resumes: resumesList,
        coverLetters: rawCoverLetters,
        documents: rawDocuments,
        applications: rawApplications,
        interviews: rawInterviews,
        skillEvidence,
        assessmentResults: assessmentSnapshot.results,
      });
      res.json({ ok: true, recommendations, skillEvidence });
    })
  );

  // ==================== 2. CAREER PROFILE ====================
  const sectionSchemas = {
    experience: experienceItemSchema,
    education: educationItemSchema,
    projects: careerProjectItemSchema,
    certifications: careerCertificationItemSchema,
    achievements: achievementItemSchema,
    languages: languageItemSchema,
  };

  const sectionParamSchema = z.object({
    section: z.enum(PROFILE_ARRAY_SECTIONS),
  });

  const sectionItemParamSchema = z.object({
    section: z.enum(PROFILE_ARRAY_SECTIONS),
    itemId: z.string().trim().min(1).max(80),
  });

  const preferencesUpdateSchema = z.object({
    careerObjective: z.string().trim().max(2000).optional(),
    primaryTargetRole: z.string().trim().max(150).optional(),
    educationLevel: z.string().trim().max(100).optional(),
    experienceLevel: z.string().trim().max(100).optional(),
    targetRoles: z.array(z.string().trim().min(1).max(100)).max(12).optional(),
    careerInterests: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    preferredLocations: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
    workMode: z.enum(WORK_MODES).optional(),
    yearsExperience: z.number().int().min(0).max(60).nullable().optional(),
  });

  const skillsUpdateSchema = z.object({
    skills: z.array(skillGroupSchema).max(15),
  });

  const importPreviewRequestSchema = z.object({
    mode: z.enum(['merge', 'replace']).optional().default('merge'),
    sections: z.array(z.string().trim().min(1).max(40)).max(15).optional(),
    previewOnly: z.boolean().optional().default(false),
  });

  const payloadPreviewRequestSchema = z.object({
    payload: z.record(z.string(), z.unknown()),
    mode: z.enum(['merge', 'replace']).optional().default('merge'),
    sections: z.array(z.string().trim().min(1).max(40)).max(15).optional(),
  });

  async function saveProfileForUser(userId, candidateProfile, activityTitle, metadata = {}) {
    let existing = null;
    try {
      existing = await repos.careerProfiles.findByUser(userId);
    } catch (err) {
      if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
      existing = null;
    }
    const normalized = normalizeCareerProfile(
      {
        ...candidateProfile,
        careerObjective: candidateProfile?.careerObjective ?? existing?.careerObjective ?? '',
        primaryTargetRole: candidateProfile?.primaryTargetRole ?? existing?.primaryTargetRole ?? '',
        educationLevel: candidateProfile?.educationLevel ?? existing?.educationLevel ?? '',
        experienceLevel: candidateProfile?.experienceLevel ?? existing?.experienceLevel ?? '',
        // Onboarding & resume-unlock timestamps are server-managed exclusively by assessments routes.
        onboardingCompletedAt: existing?.onboardingCompletedAt ?? null,
        firstResumeUnlockedAt: existing?.firstResumeUnlockedAt ?? null,
      },
      null
    );
    try {
      const saved = await repos.careerProfiles.upsert(userId, normalized);
      await safeRecordActivity(repos.careerActivities, {
        userId,
        activityType: 'profile_updated',
        entityType: 'career_profile',
        entityId: saved.id,
        title: activityTitle,
        metadata,
      });
      return saved;
    } catch (err) {
      if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
      throw err;
    }
  }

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
      const assessmentSnapshot = await loadUserAssessmentSnapshot(req.user.id, repos);
      const state = buildUnifiedProfileState({
        storedProfile: stored,
        user,
        migrationRequired,
        assessmentSnapshot,
      });
      res.json({
        ok: true,
        ...state,
      });
    })
  );

  const handleSaveProfile = asyncHandler(async (req, res) => {
    const user = req.dbUser || (await repos.users.findById(req.user.id));
    const saved = await saveProfileForUser(
      req.user.id,
      req.body,
      'Updated Career Profile',
      {
        experienceCount: req.body.experience?.length || 0,
        educationCount: req.body.education?.length || 0,
        projectsCount: req.body.projects?.length || 0,
      }
    );
    const assessmentSnapshot = await loadUserAssessmentSnapshot(req.user.id, repos);
    const state = buildUnifiedProfileState({
      storedProfile: saved,
      user,
      migrationRequired: false,
      assessmentSnapshot,
    });
    res.json({
      ok: true,
      hasSavedProfile: true,
      migration007Required: Boolean(saved?._migration007Required),
      migration010Required: state.migration010Required,
      account: sanitizeAccountSummary(user),
      profile: saved,
      completeness: state.completeness,
      skillEvidence: state.skillEvidence,
      assessmentResults: state.assessmentResults,
    });
  });

  router.post('/profile', validateBody(careerProfileInputSchema), handleSaveProfile);
  router.put('/profile', validateBody(careerProfileInputSchema), handleSaveProfile);

  // Update career preferences independently without touching other sections
  router.patch(
    '/profile/preferences',
    validateBody(preferencesUpdateSchema),
    asyncHandler(async (req, res) => {
      const user = req.dbUser || (await repos.users.findById(req.user.id));
      let existing = null;
      try {
        existing = await repos.careerProfiles.findByUser(req.user.id);
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
      const base = normalizeCareerProfile(existing || {}, null);
      const merged = {
        ...base,
        ...(req.body.careerObjective !== undefined ? { careerObjective: req.body.careerObjective } : {}),
        ...(req.body.primaryTargetRole !== undefined ? { primaryTargetRole: req.body.primaryTargetRole } : {}),
        ...(req.body.educationLevel !== undefined ? { educationLevel: req.body.educationLevel } : {}),
        ...(req.body.experienceLevel !== undefined ? { experienceLevel: req.body.experienceLevel } : {}),
        ...(req.body.targetRoles !== undefined ? { targetRoles: req.body.targetRoles } : {}),
        ...(req.body.careerInterests !== undefined ? { careerInterests: req.body.careerInterests } : {}),
        ...(req.body.preferredLocations !== undefined ? { preferredLocations: req.body.preferredLocations } : {}),
        ...(req.body.workMode !== undefined ? { workMode: req.body.workMode } : {}),
        ...(req.body.yearsExperience !== undefined ? { yearsExperience: req.body.yearsExperience } : {}),
      };
      const saved = await saveProfileForUser(req.user.id, merged, 'Updated Career Preferences');
      const assessmentSnapshot = await loadUserAssessmentSnapshot(req.user.id, repos);
      const state = buildUnifiedProfileState({
        storedProfile: saved,
        user,
        migrationRequired: false,
        assessmentSnapshot,
      });
      res.json({
        ok: true,
        hasSavedProfile: true,
        migration007Required: Boolean(saved?._migration007Required),
        account: sanitizeAccountSummary(user),
        profile: saved,
        completeness: state.completeness,
        skillEvidence: state.skillEvidence,
      });
    })
  );

  // Update skills groups cleanly
  router.put(
    '/profile/skills',
    validateBody(skillsUpdateSchema),
    asyncHandler(async (req, res) => {
      let existing = null;
      try {
        existing = await repos.careerProfiles.findByUser(req.user.id);
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
      const base = normalizeCareerProfile(existing || {}, null);
      const saved = await saveProfileForUser(
        req.user.id,
        { ...base, skills: req.body.skills },
        'Updated Career Profile Skills'
      );
      const assessmentSnapshot = await loadUserAssessmentSnapshot(req.user.id, repos);
      const state = buildUnifiedProfileState({
        storedProfile: saved,
        user: null,
        migrationRequired: false,
        assessmentSnapshot,
      });
      res.json({
        ok: true,
        migration007Required: Boolean(saved?._migration007Required),
        profile: saved,
        completeness: state.completeness,
        skillEvidence: state.skillEvidence,
      });
    })
  );

  // Granular add/edit/remove for experience, education, projects, certifications, achievements, languages
  router.post(
    '/profile/sections/:section',
    validateParams(sectionParamSchema),
    asyncHandler(async (req, res) => {
      const { section } = req.params;
      const parsed = sectionSchemas[section].safeParse(req.body || {});
      if (!parsed.success) {
        throw new AppError({
          statusCode: 422,
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues?.[0]?.message || `Invalid ${section} entry`,
          expose: true,
          details: parsed.error.flatten(),
        });
      }

      let existing = null;
      try {
        existing = await repos.careerProfiles.findByUser(req.user.id);
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
      const base = normalizeCareerProfile(existing || {}, null);
      const nextItems = [...(base[section] || []), parsed.data];
      const saved = await saveProfileForUser(
        req.user.id,
        { ...base, [section]: nextItems },
        `Added ${section} entry`
      );
      res.status(201).json({
        ok: true,
        migration007Required: Boolean(saved?._migration007Required),
        profile: saved,
        completeness: computeCareerProfileCompleteness(saved),
      });
    })
  );

  router.put(
    '/profile/sections/:section/:itemId',
    validateParams(sectionItemParamSchema),
    asyncHandler(async (req, res) => {
      const { section, itemId } = req.params;
      const parsed = sectionSchemas[section].safeParse({ ...(req.body || {}), id: itemId });
      if (!parsed.success) {
        throw new AppError({
          statusCode: 422,
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues?.[0]?.message || `Invalid ${section} entry`,
          expose: true,
          details: parsed.error.flatten(),
        });
      }

      let existing = null;
      try {
        existing = await repos.careerProfiles.findByUser(req.user.id);
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
      const base = normalizeCareerProfile(existing || {}, null);
      const list = base[section] || [];
      if (!list.some((item) => item.id === itemId)) {
        throw new AppError({
          statusCode: 404,
          code: 'PROFILE_ENTRY_NOT_FOUND',
          message: `${section} entry not found.`,
          expose: true,
        });
      }
      const nextItems = list.map((item) => (item.id === itemId ? parsed.data : item));
      const saved = await saveProfileForUser(
        req.user.id,
        { ...base, [section]: nextItems },
        `Updated ${section} entry`
      );
      res.json({
        ok: true,
        migration007Required: Boolean(saved?._migration007Required),
        profile: saved,
        completeness: computeCareerProfileCompleteness(saved),
      });
    })
  );

  router.delete(
    '/profile/sections/:section/:itemId',
    validateParams(sectionItemParamSchema),
    asyncHandler(async (req, res) => {
      const { section, itemId } = req.params;
      let existing = null;
      try {
        existing = await repos.careerProfiles.findByUser(req.user.id);
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
      const base = normalizeCareerProfile(existing || {}, null);
      const list = base[section] || [];
      if (!list.some((item) => item.id === itemId)) {
        throw new AppError({
          statusCode: 404,
          code: 'PROFILE_ENTRY_NOT_FOUND',
          message: `${section} entry not found.`,
          expose: true,
        });
      }
      const nextItems = list.filter((item) => item.id !== itemId);
      const saved = await saveProfileForUser(
        req.user.id,
        { ...base, [section]: nextItems },
        `Removed ${section} entry`
      );
      res.json({
        ok: true,
        migration007Required: Boolean(saved?._migration007Required),
        profile: saved,
        completeness: computeCareerProfileCompleteness(saved),
      });
    })
  );

  // Non-mutating import preview from parsed PDF/DOCX or custom payload
  router.post(
    '/profile/import-preview',
    validateBody(payloadPreviewRequestSchema),
    asyncHandler(async (req, res) => {
      let existing = null;
      try {
        existing = await repos.careerProfiles.findByUser(req.user.id);
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) {
          existing = null;
        } else {
          throw err;
        }
      }
      const preview = buildResumeImportPreview({
        existingProfile: existing,
        resumePayload: req.body.payload,
        mode: req.body.mode,
        sections: req.body.sections,
      });
      res.json({
        ok: true,
        previewOnly: true,
        ...preview,
      });
    })
  );

  // Import/seed Career Profile from an existing user-owned resume (supports non-mutating previewOnly)
  router.post(
    '/profile/import-from-resume/:id',
    validateParams(uuidParamSchema),
    validateBody(importPreviewRequestSchema),
    asyncHandler(async (req, res) => {
      const resume = await verifyResumeOwnership(req.params.id, req.user.id);

      let existing = null;
      try {
        existing = await repos.careerProfiles.findByUser(req.user.id);
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) {
          if (req.body.previewOnly) {
            existing = null;
          } else {
            throwMigrationRequiredError();
          }
        } else {
          throw err;
        }
      }

      const preview = buildResumeImportPreview({
        existingProfile: existing,
        resumePayload: resume.payload,
        mode: req.body.mode,
        sections: req.body.sections,
      });

      if (req.body.previewOnly) {
        return res.json({
          ok: true,
          previewOnly: true,
          sourceResumeId: resume.id,
          sourceResumeTitle: resume.title || 'Untitled Resume',
          ...preview,
        });
      }

      try {
        const safeProfile = normalizeCareerProfile(
          {
            ...preview.profile,
            onboardingCompletedAt: existing?.onboardingCompletedAt ?? null,
            firstResumeUnlockedAt: existing?.firstResumeUnlockedAt ?? null,
          },
          null
        );
        const saved = await repos.careerProfiles.upsert(req.user.id, safeProfile);
        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'profile_seeded_from_resume',
          entityType: 'career_profile',
          entityId: saved.id,
          title: `Imported profile details from "${resume.title || 'Resume'}"`,
        });
        res.json({
          ok: true,
          hasSavedProfile: true,
          migration007Required: Boolean(saved?._migration007Required),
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

        const existingVersions = await repos.documentVersions.listByEntity(
          req.user.id,
          'cover_letter',
          existing.id,
          { limit: null }
        );
        const alreadyBackedUp = (existingVersions || []).some((v) =>
          coverLetterSnapshotMatches(existing, v.snapshot)
        );
        if (!alreadyBackedUp) {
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
        }

        const snap = version.snapshot || {};
        const updated = await repos.coverLetters.update(existing.id, req.user.id, {
          title: snap.title ?? existing.title,
          targetRole: snap.targetRole ?? existing.targetRole,
          companyName: snap.companyName ?? existing.companyName,
          tone: snap.tone ?? existing.tone,
          subject: snap.subject ?? existing.subject,
          greeting: snap.greeting ?? existing.greeting,
          body: snap.body ?? existing.body,
          signOff: snap.signOff ?? existing.signOff,
          highlightsUsed: Array.isArray(snap.highlightsUsed)
            ? snap.highlightsUsed
            : (existing.highlightsUsed || []),
        });
        if (!updated) {
          throw new AppError({
            statusCode: 404,
            code: 'COVER_LETTER_NOT_FOUND',
            message: 'Cover letter not found.',
            expose: true,
          });
        }

        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'cover_letter_version_restored',
          entityType: 'cover_letter',
          entityId: existing.id,
          title: `Restored cover letter "${existing.title}" to v${version.versionNumber}`,
        });

        res.json({ ok: true, coverLetter: updated });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  async function enforceDocumentStorageQuota({ userId, incomingBytes = 0, isNewDocument = false }) {
    if (typeof repos.careerDocuments?.getStorageUsageByUser !== 'function') return;
    const [usage, user] = await Promise.all([
      repos.careerDocuments.getStorageUsageByUser(userId),
      repos.users?.findById ? repos.users.findById(userId).catch(() => null) : null,
    ]);
    const isPro = isActivePremium(user);
    const maxDocs = isPro ? 100 : 15;
    const maxBytes = isPro ? 250 * 1024 * 1024 : 25 * 1024 * 1024;
    if ((isNewDocument && usage.documentCount >= maxDocs) || usage.totalBytes + incomingBytes > maxBytes) {
      throw new AppError({
        statusCode: 413,
        code: 'STORAGE_QUOTA_EXCEEDED',
        message: isPro
          ? 'Document storage quota reached (100 documents / 250 MB).'
          : 'Free document storage limit reached (15 documents / 25 MB). Upgrade to Pro for higher storage.',
        expose: true,
      });
    }
  }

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

      await enforceDocumentStorageQuota({
        userId: req.user.id,
        incomingBytes: req.file.buffer.length,
        isNewDocument: true,
      });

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

      let created = null;
      try {
        created = await repos.careerDocuments.create({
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
        if (created?.id) {
          await repos.careerDocuments.delete(created.id, req.user.id).catch(() => {});
        }
        await docService.remove([{ bucket: storedFile.bucket, path: storedFile.storagePath }]);
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  async function purgeTombstonedDocument(userId, tombstone) {
    const paths = Array.isArray(tombstone.cleanupPaths) ? tombstone.cleanupPaths : [];
    const removal = await docService.remove(paths, { throwOnError: false });
    const failedPaths = Array.isArray(removal?.failedPaths) ? removal.failedPaths : [];

    if (failedPaths.length > 0) {
      const errSummary = failedPaths
        .map((f) => `${f.bucket}:${f.path} (${f.error || 'Storage error'})`)
        .slice(0, 5)
        .join('; ');
      if (typeof repos.careerDocuments.markStorageCleanupResult === 'function') {
        await repos.careerDocuments
          .markStorageCleanupResult(tombstone.id, userId, {
            status: 'storage_failed',
            remainingPaths: failedPaths.map(({ bucket, path }) => ({ bucket, path })),
            errorMessage: errSummary,
            attempts: (tombstone.cleanupAttempts || 0) + 1,
          })
          .catch(() => {});
      }
      return {
        purged: false,
        cleanupPending: true,
        failedCount: failedPaths.length,
        failedPaths,
      };
    }

    try {
      await repos.careerDocuments.finalizeDelete(tombstone.id, userId);
      return {
        purged: true,
        cleanupPending: false,
        failedCount: 0,
        failedPaths: [],
      };
    } catch (finalizeErr) {
      if (typeof repos.careerDocuments.markStorageCleanupResult === 'function') {
        await repos.careerDocuments
          .markStorageCleanupResult(tombstone.id, userId, {
            status: 'storage_cleared',
            remainingPaths: [],
            errorMessage: finalizeErr?.message || 'Finalize DB delete failed',
            attempts: (tombstone.cleanupAttempts || 0) + 1,
          })
          .catch(() => {});
      }
      return {
        purged: false,
        cleanupPending: true,
        failedCount: 0,
        failedPaths: [],
      };
    }
  }

  router.post(
    '/documents/cleanup-pending',
    asyncHandler(async (req, res) => {
      try {
        if (
          typeof repos.careerDocuments.listPendingCleanups !== 'function' ||
          typeof repos.careerDocuments.finalizeDelete !== 'function'
        ) {
          return res.json({ ok: true, processed: 0, finalized: 0, pending: 0 });
        }
        const pendingItems = await repos.careerDocuments.listPendingCleanups(req.user.id, { limit: 50 });
        let finalized = 0;
        let pending = 0;
        for (const item of pendingItems) {
          const outcome = await purgeTombstonedDocument(req.user.id, item);
          if (outcome.purged) finalized += 1;
          else pending += 1;
        }
        res.json({ ok: true, processed: pendingItems.length, finalized, pending });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  async function serveDocumentFile(req, res, { versioned = false, inline = false } = {}) {
    let doc = null;
    let version = null;
    try {
      doc = await repos.careerDocuments.findById(req.params.id, req.user.id);
      if (!doc) {
        throw new AppError({ statusCode: 404, code: 'DOCUMENT_NOT_FOUND', message: 'Document not found.', expose: true });
      }
      if (versioned) {
        version = await repos.documentVersions.findById(
          req.params.versionId,
          req.user.id,
          'career_document',
          doc.id
        );
      }
    } catch (err) {
      if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
      throw err;
    }

    if (versioned && (!version || !version.snapshot?.storagePath)) {
      throw new AppError({ statusCode: 404, code: 'VERSION_NOT_FOUND', message: 'Document version not found.', expose: true });
    }

    const snap = versioned ? version.snapshot : doc;
    const fileName = snap.fileName || doc.fileName;
    const mimeType = snap.mimeType || doc.mimeType;
    const storageBucket = snap.storageBucket || doc.storageBucket;
    const storagePath = snap.storagePath;

    if (inline) {
      assertPreviewableMimeType(mimeType);
    }

    const buffer = await docService.download({
      bucket: storageBucket,
      storagePath,
    });

    sendProtectedDocumentResponse(res, { buffer, fileName, mimeType, inline });
  }

  router.get(
    '/documents/:id/download',
    validateParams(uuidParamSchema),
    asyncHandler(async (req, res) => {
      await serveDocumentFile(req, res, { versioned: false, inline: false });
    })
  );

  router.get(
    '/documents/:id/preview',
    validateParams(uuidParamSchema),
    asyncHandler(async (req, res) => {
      await serveDocumentFile(req, res, { versioned: false, inline: true });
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
      let copied = null;
      let created = null;
      try {
        const existing = await repos.careerDocuments.findById(req.params.id, req.user.id);
        if (!existing) {
          throw new AppError({ statusCode: 404, code: 'DOCUMENT_NOT_FOUND', message: 'Document not found.', expose: true });
        }
        const ext = resolveDocumentExtension(existing.fileName, existing.mimeType);
        copied = await docService.duplicate({
          userId: req.user.id,
          sourceBucket: existing.storageBucket,
          sourcePath: existing.storagePath,
          ext,
          mimeType: existing.mimeType,
        });

        created = await repos.careerDocuments.create({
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

        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'document_duplicated',
          entityType: 'career_document',
          entityId: created.id,
          title: `Duplicated document "${existing.title}"`,
        });

        res.status(201).json({ ok: true, document: created });
      } catch (err) {
        if (created?.id) {
          await repos.careerDocuments.delete(created.id, req.user.id).catch(() => {});
        }
        if (copied?.storagePath) {
          await docService.remove([{ bucket: copied.bucket, path: copied.storagePath }]);
        }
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
        if (
          typeof repos.careerDocuments.softDelete !== 'function' ||
          typeof repos.careerDocuments.finalizeDelete !== 'function'
        ) {
          throwMigrationRequiredError();
        }

        // DB-first tombstone preserves versions and blocks broken active UI reads before any Storage delete.
        const tombstone = await repos.careerDocuments.softDelete(req.params.id, req.user.id);
        if (!tombstone) {
          throw new AppError({ statusCode: 404, code: 'DOCUMENT_NOT_FOUND', message: 'Document not found.', expose: true });
        }

        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'document_deleted',
          entityType: 'career_document',
          entityId: tombstone.id,
          title: `Deleted document "${tombstone.title}"`,
        });

        const cleanupResult = await purgeTombstonedDocument(req.user.id, tombstone);

        res.json({
          ok: true,
          message: cleanupResult.cleanupPending
            ? 'Document deleted; storage cleanup pending retry.'
            : 'Document deleted',
          cleanupPending: cleanupResult.cleanupPending,
          failedCount: cleanupResult.failedCount,
        });
      } catch (err) {
        if (err instanceof AppError) throw err;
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

      await enforceDocumentStorageQuota({
        userId: req.user.id,
        incomingBytes: req.file.buffer.length,
        isNewDocument: false,
      });

      const storedFile = await docService.upload({
        userId: req.user.id,
        buffer: req.file.buffer,
        originalName: req.file.originalname,
        mimetype: req.file.mimetype,
      });

      const label = String(req.body?.label || '').trim().slice(0, 120);
      let createdVersion = null;
      try {
        let updated = null;
        let superseded = false;

        if (typeof repos.careerDocuments.createVersionAtomic === 'function') {
          const result = await repos.careerDocuments.createVersionAtomic({
            userId: req.user.id,
            docId: existing.id,
            label,
            labelPrefix: 'Upload v',
            title: existing.title,
            fileName: storedFile.fileName,
            mimeType: storedFile.mimeType,
            sizeBytes: storedFile.sizeBytes,
            storageBucket: storedFile.bucket,
            storagePath: storedFile.storagePath,
          });
          if (!result) {
            throw new AppError({
              statusCode: 404,
              code: 'DOCUMENT_NOT_FOUND',
              message: 'Document not found.',
              expose: true,
            });
          }
          createdVersion = result.version;
          updated = result.document;
          superseded = Boolean(result.superseded);
        } else {
          createdVersion = await repos.documentVersions.create({
            userId: req.user.id,
            entityType: 'career_document',
            entityId: existing.id,
            label,
            labelPrefix: 'Upload v',
            snapshot: {
              title: existing.title,
              fileName: storedFile.fileName,
              mimeType: storedFile.mimeType,
              sizeBytes: storedFile.sizeBytes,
              storageBucket: storedFile.bucket,
              storagePath: storedFile.storagePath,
            },
          });

          if (typeof repos.careerDocuments.updateActiveVersionIfNewer === 'function') {
            const pointerRes = await repos.careerDocuments.updateActiveVersionIfNewer(existing.id, req.user.id, {
              fileName: storedFile.fileName,
              mimeType: storedFile.mimeType,
              sizeBytes: storedFile.sizeBytes,
              storageBucket: storedFile.bucket,
              storagePath: storedFile.storagePath,
              versionNumber: createdVersion.versionNumber,
            });
            updated = pointerRes.updated;
            superseded = Boolean(pointerRes.superseded);
          } else {
            updated = await repos.careerDocuments.update(existing.id, req.user.id, {
              fileName: storedFile.fileName,
              mimeType: storedFile.mimeType,
              sizeBytes: storedFile.sizeBytes,
              storageBucket: storedFile.bucket,
              storagePath: storedFile.storagePath,
              versionNumber: createdVersion.versionNumber,
            });
          }
        }

        if (!updated) {
          throw new AppError({
            statusCode: 404,
            code: 'DOCUMENT_NOT_FOUND',
            message: 'Document not found.',
            expose: true,
          });
        }

        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'document_version_uploaded',
          entityType: 'career_document',
          entityId: existing.id,
          title: `Uploaded ${createdVersion.label || `v${createdVersion.versionNumber}`} of "${existing.title}"`,
        });

        res.status(201).json({ ok: true, document: updated, version: createdVersion, superseded });
      } catch (err) {
        if (createdVersion?.id && typeof repos.documentVersions.deleteById === 'function') {
          await repos.documentVersions.deleteById(createdVersion.id, req.user.id).catch(() => {});
        }
        await docService.remove([{ bucket: storedFile.bucket, path: storedFile.storagePath }]);
        if (err instanceof AppError) throw err;
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
    })
  );

  router.get(
    '/documents/:id/versions/:versionId/download',
    validateParams(versionParamSchema),
    asyncHandler(async (req, res) => {
      await serveDocumentFile(req, res, { versioned: true, inline: false });
    })
  );

  router.get(
    '/documents/:id/versions/:versionId/preview',
    validateParams(versionParamSchema),
    asyncHandler(async (req, res) => {
      await serveDocumentFile(req, res, { versioned: true, inline: true });
    })
  );

  router.post(
    '/documents/:id/versions/:versionId/restore',
    validateParams(versionParamSchema),
    asyncHandler(async (req, res) => {
      try {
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
        if (!version) {
          throw new AppError({ statusCode: 404, code: 'VERSION_NOT_FOUND', message: 'Document version not found.', expose: true });
        }
        if (!version.snapshot?.storagePath) {
          throw new AppError({
            statusCode: 400,
            code: 'INVALID_VERSION_SNAPSHOT',
            message: 'Document version snapshot is missing file storage metadata.',
            expose: true,
          });
        }

        const existingVersions = await repos.documentVersions.listByEntity(
          req.user.id,
          'career_document',
          existing.id,
          { limit: null }
        );
        const currentBackedUp =
          !existing.storagePath ||
          (existingVersions || []).some((v) => v.snapshot?.storagePath === existing.storagePath);
        if (!currentBackedUp) {
          await repos.documentVersions.create({
            userId: req.user.id,
            entityType: 'career_document',
            entityId: existing.id,
            label: 'Pre-restore backup',
            snapshot: {
              title: existing.title,
              fileName: existing.fileName,
              mimeType: existing.mimeType,
              sizeBytes: existing.sizeBytes,
              storageBucket: existing.storageBucket,
              storagePath: existing.storagePath,
            },
          });
        }

        const updated = await repos.careerDocuments.update(existing.id, req.user.id, {
          fileName: version.snapshot.fileName || existing.fileName,
          mimeType: version.snapshot.mimeType || existing.mimeType,
          sizeBytes: version.snapshot.sizeBytes ?? existing.sizeBytes,
          storageBucket: version.snapshot.storageBucket || existing.storageBucket,
          storagePath: version.snapshot.storagePath,
          versionNumber: version.versionNumber,
        });
        if (!updated) {
          throw new AppError({
            statusCode: 404,
            code: 'DOCUMENT_NOT_FOUND',
            message: 'Document not found or was deleted.',
            expose: true,
          });
        }

        await safeRecordActivity(repos.careerActivities, {
          userId: req.user.id,
          activityType: 'document_version_restored',
          entityType: 'career_document',
          entityId: existing.id,
          title: `Restored "${existing.title}" to v${version.versionNumber}`,
        });

        res.json({ ok: true, document: updated });
      } catch (err) {
        if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
        throw err;
      }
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
        let app = null;
        try {
          app = await repos.jobApplications.findById(req.body.applicationId, req.user.id);
        } catch (err) {
          if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
          throw err;
        }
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

      const [resumesList, rawProfile, assessmentSnapshot] = await Promise.all([
        repos.resumes.find({ userId: req.user.id }, { limit: 100 }),
        repos.careerProfiles.findByUser(req.user.id).catch(() => null),
        loadUserAssessmentSnapshot(req.user.id, repos),
      ]);
      const skillEvidence = collectSkillEvidence({
        profile: rawProfile ? normalizeCareerProfile(rawProfile, null) : null,
        requirements: assessmentSnapshot.requirements,
        results: assessmentSnapshot.results,
        catalog: assessmentSnapshot.catalog,
        categories: assessmentSnapshot.categories,
      });
      const result = recommendResumesForJob(resumesList, {
        jobDescription,
        targetRole,
        company,
        skillEvidence,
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
    allowFallback: z.boolean().optional(),
  });

  // AI Interview Prep + Honest Skill & Experience Gaps (Phase 4 quota-enforced; deterministic fallback when allowFallback=true)
  router.post(
    '/assistance/interview-prep',
    aiLimiter,
    validateBody(interviewPrepRequestSchema),
    asyncHandler(async (req, res) => {
      const configured = aiHelpers.isConfigured();
      if (!configured && req.body?.allowFallback !== true) {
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
        let app = null;
        try {
          app = await repos.jobApplications.findById(req.body.applicationId, req.user.id);
        } catch (err) {
          if (isMissingPhase5SchemaError(err)) throwMigrationRequiredError();
          throw err;
        }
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

      if (!configured && req.body?.allowFallback === true) {
        const det = generateInterviewPrepDeterministic(resumePayload, {
          jobDescription,
          company,
          position,
          stage: req.body.stage,
        });
        return res.json({
          ok: true,
          resumeId: resumeRow?.id || null,
          resumeTitle: resumeRow?.title || 'Career Profile Baseline',
          ...det,
          source: 'deterministic',
          llmAvailable: false,
          aiUsage: null,
        });
      }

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
          source: 'ai',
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
