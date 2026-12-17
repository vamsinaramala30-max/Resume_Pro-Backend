import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import {
  linkSchema,
  experienceItemSchema,
  educationItemSchema,
  projectItemSchema,
  skillGroupSchema,
  certificationItemSchema,
  achievementItemSchema,
  languageItemSchema,
  unescapeLegacyEntities,
} from './resume.schema.js';

function clean(val, maxLen = 2000) {
  if (val === null || val === undefined) return '';
  return unescapeLegacyEntities(String(val)).trim().slice(0, maxLen);
}

export const APPLICATION_STATUSES = [
  'saved',
  'applied',
  'screening',
  'interview',
  'offer',
  'rejected',
  'withdrawn',
];

export const INTERVIEW_STAGES = [
  'recruiter_screen',
  'phone_screen',
  'technical',
  'system_design',
  'behavioral',
  'hiring_manager',
  'onsite',
  'final',
  'other',
];

export const INTERVIEW_STATUSES = [
  'scheduled',
  'completed',
  'rescheduled',
  'cancelled',
];

export const DOC_TYPES = [
  'resume',
  'cover_letter',
  'certificate',
  'transcript',
  'portfolio',
  'other',
];

export const tagsArraySchema = z
  .array(z.string().trim().min(1).max(40))
  .max(20)
  .default([]);

export const WORK_MODES = ['remote', 'hybrid', 'onsite', 'flexible', 'unspecified'];
export const SKILL_LEVELS = ['', 'beginner', 'intermediate', 'advanced', 'expert'];

export function isValidOptionalWebUrl(val) {
  const s = unescapeLegacyEntities(String(val ?? '')).trim();
  if (!s) return true;
  if (/[\s\u0000-\u001F\u007F]/.test(s)) return false;
  if (/^(javascript|data|vbscript|file):/i.test(s)) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^https?:\/\//i.test(s)) {
    return false;
  }
  const withScheme = /^https?:\/\//i.test(s) ? s : `https://${s}`;
  try {
    const parsed = new URL(withScheme);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    if (!parsed.hostname) return false;
    if (!/^https?:\/\//i.test(s) && !parsed.hostname.includes('.')) return false;
    return true;
  } catch {
    return false;
  }
}

const optionalWebUrlSchema = z
  .string()
  .trim()
  .max(500)
  .default('')
  .refine(isValidOptionalWebUrl, { message: 'Enter a valid web URL (http:// or https://)' });

export const careerLinkSchema = linkSchema.extend({
  url: optionalWebUrlSchema,
});

export const careerProjectItemSchema = projectItemSchema.extend({
  url: optionalWebUrlSchema,
  repoUrl: optionalWebUrlSchema,
});

export const careerCertificationItemSchema = certificationItemSchema.extend({
  credentialUrl: optionalWebUrlSchema,
});

function cleanSafeUrl(val, maxLen = 500) {
  const s = clean(val, maxLen);
  if (!s || !isValidOptionalWebUrl(s)) return '';
  return s;
}

function normalizeSkillGroup(g = {}) {
  const category = clean(g?.category, 80) || 'Skills';
  const rawItems = Array.isArray(g?.items) ? g.items.map((i) => clean(i, 100)).filter(Boolean) : [];
  const rawEntries = Array.isArray(g?.entries) ? g.entries : [];

  const entryByKey = new Map();
  for (const entry of rawEntries) {
    const name = clean(entry?.name, 100);
    if (!name) continue;
    const key = name.toLowerCase();
    if (!entryByKey.has(key)) {
      const level = SKILL_LEVELS.includes(entry?.level) ? entry.level : '';
      const yearsRaw = entry?.yearsOfExperience;
      const yearsOfExperience =
        yearsRaw !== null && yearsRaw !== undefined && yearsRaw !== ''
          ? Math.min(60, Math.max(0, Math.round(Number(yearsRaw) * 10) / 10))
          : null;
      entryByKey.set(key, { name, level, yearsOfExperience: Number.isFinite(yearsOfExperience) ? yearsOfExperience : null });
    }
  }

  for (const itemName of rawItems) {
    const key = itemName.toLowerCase();
    if (!entryByKey.has(key)) {
      entryByKey.set(key, { name: itemName, level: '', yearsOfExperience: null });
    }
  }

  const entries = Array.from(entryByKey.values()).slice(0, 50);
  const items = entries.map((e) => e.name);
  return {
    id: clean(g?.id, 80) || uuidv4(),
    category,
    items,
    entries,
  };
}

export const careerProfileSchema = z.object({
  headline: z.string().trim().max(180).default(''),
  summary: z.string().trim().max(3000).default(''),
  careerObjective: z.string().trim().max(2000).optional().default(''),
  primaryTargetRole: z.string().trim().max(150).optional().default(''),
  educationLevel: z.string().trim().max(100).optional().default(''),
  experienceLevel: z.string().trim().max(100).optional().default(''),
  preferredDifficulty: z.enum(['', 'beginner', 'intermediate', 'advanced', 'comprehensive']).optional().default(''),
  discoveryStatus: z.enum(['not_started', 'in_progress', 'skipped', 'completed']).optional().default('not_started'),
  onboardingCompletedAt: z.string().nullable().optional().default(null),
  onboardingSkippedAt: z.string().nullable().optional().default(null),
  firstResumeUnlockedAt: z.string().nullable().optional().default(null),
  phone: z.string().trim().max(50).default(''),
  location: z.string().trim().max(140).default(''),
  website: optionalWebUrlSchema,
  linkedin: optionalWebUrlSchema,
  github: optionalWebUrlSchema,
  links: z.array(careerLinkSchema).max(10).default([]),
  targetRoles: z.array(z.string().trim().min(1).max(100)).max(12).default([]),
  careerInterests: z.array(z.string().trim().min(1).max(100)).max(20).optional().default([]),
  preferredLocations: z.array(z.string().trim().min(1).max(120)).max(12).optional().default([]),
  workMode: z.enum(WORK_MODES).optional().default('unspecified'),
  yearsExperience: z.number().int().min(0).max(60).nullable().optional().default(null),
  experience: z.array(experienceItemSchema).max(30).default([]),
  education: z.array(educationItemSchema).max(20).default([]),
  skills: z.array(skillGroupSchema).max(15).default([]),
  projects: z.array(careerProjectItemSchema).max(30).default([]),
  certifications: z.array(careerCertificationItemSchema).max(30).default([]),
  achievements: z.array(achievementItemSchema).max(30).default([]),
  languages: z.array(languageItemSchema).max(20).default([]),
});

export const careerProfileInputSchema = careerProfileSchema
  .omit({
    discoveryStatus: true,
    onboardingCompletedAt: true,
    onboardingSkippedAt: true,
    firstResumeUnlockedAt: true,
  })
  .extend({
    careerObjective: z.string().trim().max(2000).optional(),
    primaryTargetRole: z.string().trim().max(150).optional(),
    educationLevel: z.string().trim().max(100).optional(),
    experienceLevel: z.string().trim().max(100).optional(),
    preferredDifficulty: z.enum(['', 'beginner', 'intermediate', 'advanced', 'comprehensive']).optional(),
  });

export function extractLegacyProfileDefaults(user = null) {
  if (!user || typeof user !== 'object') {
    return { headline: '', summary: '', phone: '', location: '', hasLegacyData: false };
  }
  const headline = clean(user.profession, 180);
  const summary = clean(user.bio, 3000);
  const phone = clean(user.phone, 50);
  const location = clean(user.location, 140);
  return {
    headline,
    summary,
    phone,
    location,
    hasLegacyData: Boolean(headline || summary || phone || location),
  };
}

export function normalizeCareerProfile(raw = {}, fallbackUser = null) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const candidate = {
    headline: clean(source.headline || fallbackUser?.profession, 180),
    summary: clean(source.summary || fallbackUser?.bio, 3000),
    careerObjective: clean(source.careerObjective, 2000),
    primaryTargetRole: clean(source.primaryTargetRole || source.targetRoles?.[0], 150),
    educationLevel: clean(source.educationLevel, 100),
    experienceLevel: clean(source.experienceLevel, 100),
    preferredDifficulty: ['beginner', 'intermediate', 'advanced', 'comprehensive'].includes(source.preferredDifficulty)
      ? source.preferredDifficulty
      : '',
    discoveryStatus: ['not_started', 'in_progress', 'skipped', 'completed'].includes(source.discoveryStatus)
      ? source.discoveryStatus
      : source.onboardingCompletedAt
        ? 'completed'
        : source.onboardingSkippedAt
          ? 'skipped'
          : 'not_started',
    onboardingCompletedAt: source.onboardingCompletedAt || null,
    onboardingSkippedAt: source.onboardingSkippedAt || null,
    firstResumeUnlockedAt: source.firstResumeUnlockedAt || null,
    phone: clean(source.phone || fallbackUser?.phone, 50),
    location: clean(source.location || fallbackUser?.location, 140),
    website: cleanSafeUrl(source.website, 500),
    linkedin: cleanSafeUrl(source.linkedin, 500),
    github: cleanSafeUrl(source.github, 500),
    links: Array.isArray(source.links)
      ? source.links.slice(0, 10).map((l) => ({
          id: clean(l?.id, 80) || uuidv4(),
          label: clean(l?.label, 60),
          url: cleanSafeUrl(l?.url, 500),
        }))
      : [],
    targetRoles: Array.isArray(source.targetRoles)
      ? Array.from(new Set(source.targetRoles.slice(0, 12).map((r) => clean(r, 100)).filter(Boolean)))
      : [],
    careerInterests: Array.isArray(source.careerInterests)
      ? Array.from(new Set(source.careerInterests.slice(0, 20).map((r) => clean(r, 100)).filter(Boolean)))
      : [],
    preferredLocations: Array.isArray(source.preferredLocations)
      ? Array.from(new Set(source.preferredLocations.slice(0, 12).map((r) => clean(r, 120)).filter(Boolean)))
      : [],
    workMode: WORK_MODES.includes(source.workMode) ? source.workMode : 'unspecified',
    yearsExperience:
      source.yearsExperience !== null && source.yearsExperience !== undefined && source.yearsExperience !== ''
        ? Math.min(60, Math.max(0, Math.round(Number(source.yearsExperience) || 0)))
        : null,
    experience: Array.isArray(source.experience)
      ? source.experience.slice(0, 30).map((e) => ({
          id: clean(e?.id, 80) || uuidv4(),
          role: clean(e?.role, 150),
          company: clean(e?.company, 150),
          location: clean(e?.location, 120),
          employmentType: clean(e?.employmentType, 60),
          startDate: clean(e?.startDate, 40),
          endDate: clean(e?.endDate, 40),
          current: Boolean(e?.current),
          summary: clean(e?.summary, 2000),
          bullets: Array.isArray(e?.bullets)
            ? e.bullets.slice(0, 25).map((b) => clean(b, 500)).filter(Boolean)
            : [],
          achievements: Array.isArray(e?.achievements)
            ? e.achievements.slice(0, 20).map((a) => clean(a, 500)).filter(Boolean)
            : [],
        }))
      : [],
    education: Array.isArray(source.education)
      ? source.education.slice(0, 20).map((ed) => ({
          id: clean(ed?.id, 80) || uuidv4(),
          degree: clean(ed?.degree, 150),
          fieldOfStudy: clean(ed?.fieldOfStudy, 150),
          institution: clean(ed?.institution, 180),
          location: clean(ed?.location, 120),
          startDate: clean(ed?.startDate, 40),
          endDate: clean(ed?.endDate, 40),
          gradeType: clean(ed?.gradeType, 40),
          gradeValue: clean(ed?.gradeValue, 60),
          coursework: clean(ed?.coursework, 600),
          highlights: Array.isArray(ed?.highlights)
            ? ed.highlights.slice(0, 15).map((h) => clean(h, 400)).filter(Boolean)
            : [],
        }))
      : [],
    skills:
      Array.isArray(source.skills) && source.skills.length > 0
        ? source.skills.slice(0, 15).map(normalizeSkillGroup)
        : [
            { id: 'technical', category: 'Technical Skills', items: [], entries: [] },
            { id: 'tools', category: 'Tools & Platforms', items: [], entries: [] },
            { id: 'soft', category: 'Soft Skills', items: [], entries: [] },
          ],
    projects: Array.isArray(source.projects)
      ? source.projects.slice(0, 30).map((p) => ({
          id: clean(p?.id, 80) || uuidv4(),
          name: clean(p?.name, 150),
          role: clean(p?.role, 120),
          url: cleanSafeUrl(p?.url, 500),
          repoUrl: cleanSafeUrl(p?.repoUrl, 500),
          startDate: clean(p?.startDate, 40),
          endDate: clean(p?.endDate, 40),
          techStack: Array.isArray(p?.techStack)
            ? p.techStack.slice(0, 25).map((t) => clean(t, 80)).filter(Boolean)
            : [],
          description: clean(p?.description, 2000),
          bullets: Array.isArray(p?.bullets)
            ? p.bullets.slice(0, 20).map((b) => clean(b, 500)).filter(Boolean)
            : [],
        }))
      : [],
    certifications: Array.isArray(source.certifications)
      ? source.certifications.slice(0, 30).map((c) => ({
          id: clean(c?.id, 80) || uuidv4(),
          name: clean(c?.name, 180),
          issuer: clean(c?.issuer, 150),
          issueDate: clean(c?.issueDate, 40),
          expiryDate: clean(c?.expiryDate, 40),
          credentialId: clean(c?.credentialId, 120),
          credentialUrl: cleanSafeUrl(c?.credentialUrl, 500),
        }))
      : [],
    achievements: Array.isArray(source.achievements)
      ? source.achievements.slice(0, 30).map((a) => ({
          id: clean(a?.id, 80) || uuidv4(),
          title: clean(a?.title, 180),
          issuer: clean(a?.issuer, 150),
          date: clean(a?.date, 40),
          description: clean(a?.description, 600),
        }))
      : [],
    languages: Array.isArray(source.languages)
      ? source.languages.slice(0, 20).map((l) => ({
          id: clean(l?.id, 80) || uuidv4(),
          language: clean(l?.language, 80),
          proficiency: clean(l?.proficiency, 60),
        }))
      : [],
  };
  return careerProfileSchema.parse(candidate);
}

export function computeCareerProfileCompleteness(profile) {
  const p = normalizeCareerProfile(profile);
  const coreChecks = [
    { key: 'headline', label: 'Professional Headline', done: Boolean(p.headline), hint: 'Add your role title or career focus.' },
    { key: 'summary', label: 'Career Summary', done: Boolean(p.summary && p.summary.length >= 25), hint: 'Write a short summary (at least 25 characters).' },
    { key: 'contact', label: 'Contact & Links', done: Boolean(p.phone || p.location || p.linkedin || p.github || p.website), hint: 'Add phone, location, LinkedIn, GitHub, or website.' },
    { key: 'experience', label: 'Work Experience', done: p.experience.length > 0, hint: 'Add at least one work or internship entry.' },
    { key: 'education', label: 'Education', done: p.education.length > 0, hint: 'Add your degree or academic qualification.' },
    { key: 'skills', label: 'Skills', done: p.skills.some((g) => (g.items || []).length > 0), hint: 'Add technical or non-technical skills.' },
    { key: 'projects', label: 'Projects', done: p.projects.length > 0, hint: 'Add a project showing practical work.' },
  ];

  const extendedSections = [
    ...coreChecks,
    {
      key: 'certifications',
      label: 'Certifications',
      done: p.certifications.length > 0,
      optional: true,
      hint: 'Optional: add relevant certifications or credentials.',
    },
    {
      key: 'achievementsLanguages',
      label: 'Achievements & Languages',
      done: p.achievements.length > 0 || p.languages.length > 0,
      optional: true,
      hint: 'Optional: add notable achievements or spoken languages.',
    },
    {
      key: 'preferences',
      label: 'Career Objective & Preferences',
      done: Boolean(
        p.careerObjective ||
          p.primaryTargetRole ||
          p.targetRoles.length > 0 ||
          p.careerInterests.length > 0 ||
          p.preferredLocations.length > 0 ||
          p.workMode !== 'unspecified'
      ),
      optional: true,
      hint: 'Optional: set career objective, target roles, locations, work mode, or interests.',
    },
  ];

  const completed = coreChecks.filter((c) => c.done).length;
  const percent = Math.round((completed / coreChecks.length) * 100);
  const missing = coreChecks.filter((c) => !c.done).map((c) => c.label);
  const completedAll = extendedSections.filter((s) => s.done).length;

  return {
    percent,
    completed,
    total: coreChecks.length,
    missing,
    completedAll,
    totalAll: extendedSections.length,
    sections: extendedSections,
  };
}

export const folderCreateSchema = z.object({
  name: z.string().trim().min(1, 'Folder name is required').max(80),
  parentId: z.string().uuid('Invalid parent folder ID').nullable().optional(),
  color: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).optional().default('#c5a059'),
});

export const folderUpdateSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  parentId: z.string().uuid('Invalid parent folder ID').nullable().optional(),
  color: z.string().trim().regex(/^#[0-9a-fA-F]{3,8}$/).optional(),
});

export const organizeItemSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  folderId: z.string().uuid('Invalid folder ID').nullable().optional(),
  tags: tagsArraySchema.optional(),
  isFavorite: z.boolean().optional(),
});

export const careerDocUpdateSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  folderId: z.string().uuid('Invalid folder ID').nullable().optional(),
  docType: z.enum(['resume', 'cover_letter', 'certificate', 'transcript', 'portfolio', 'other']).optional(),
  tags: tagsArraySchema.optional(),
  isFavorite: z.boolean().optional(),
  notes: z.string().max(2000).optional(),
});

export const jobApplicationSchema = z.object({
  company: z.string().trim().min(1, 'Company name is required').max(150),
  position: z.string().trim().min(1, 'Position title is required').max(150),
  location: z.string().trim().max(140).default(''),
  workMode: z.enum(['remote', 'hybrid', 'onsite', 'unspecified']).default('unspecified'),
  jobUrl: z.string().trim().max(500).default(''),
  salaryRange: z.string().trim().max(120).default(''),
  jobDescription: z.string().max(12000).default(''),
  status: z.enum(['saved', 'applied', 'screening', 'interview', 'offer', 'rejected', 'withdrawn']).default('saved'),
  priority: z.enum(['low', 'medium', 'high']).default('medium'),
  resumeId: z.string().uuid().nullable().optional(),
  coverLetterId: z.string().uuid().nullable().optional(),
  appliedAt: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}/)).nullable().optional(),
  deadlineAt: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}/)).nullable().optional(),
  followUpAt: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}/)).nullable().optional(),
  notes: z.string().max(5000).default(''),
});

export const interviewSchema = z.object({
  applicationId: z.string().uuid().nullable().optional(),
  company: z.string().trim().min(1, 'Company name is required').max(150),
  position: z.string().trim().min(1, 'Position title is required').max(150),
  stage: z
    .enum([
      'recruiter_screen',
      'phone_screen',
      'technical',
      'system_design',
      'behavioral',
      'hiring_manager',
      'onsite',
      'final',
      'other',
    ])
    .default('phone_screen'),
  status: z.enum(['scheduled', 'completed', 'rescheduled', 'cancelled']).default('scheduled'),
  scheduledAt: z.string().min(1, 'Interview date and time are required'),
  durationMinutes: z.number().int().min(10).max(480).default(45),
  locationOrLink: z.string().trim().max(500).default(''),
  interviewerName: z.string().trim().max(150).default(''),
  notes: z.string().max(8000).default(''),
  prepQuestions: z
    .array(
      z.object({
        id: z.string().max(80).default(() => uuidv4()),
        question: z.string().trim().min(1).max(600),
        category: z.string().trim().max(60).default('general'),
        focusArea: z.string().trim().max(300).default(''),
        suggestedTalkingPoints: z.array(z.string().trim().max(350)).max(6).default([]),
        userAnswerNotes: z.string().max(2000).default(''),
      })
    )
    .max(25)
    .default([]),
  reminderMinutesBefore: z.number().int().min(0).max(10080).default(60),
});
