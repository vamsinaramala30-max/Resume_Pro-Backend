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

export const careerProfileSchema = z.object({
  headline: z.string().trim().max(180).default(''),
  summary: z.string().trim().max(3000).default(''),
  phone: z.string().trim().max(50).default(''),
  location: z.string().trim().max(140).default(''),
  website: z.string().trim().max(500).default(''),
  linkedin: z.string().trim().max(500).default(''),
  github: z.string().trim().max(500).default(''),
  links: z.array(linkSchema).max(10).default([]),
  targetRoles: z.array(z.string().trim().min(1).max(100)).max(12).default([]),
  yearsExperience: z.number().int().min(0).max(60).nullable().optional().default(null),
  experience: z.array(experienceItemSchema).max(30).default([]),
  education: z.array(educationItemSchema).max(20).default([]),
  skills: z.array(skillGroupSchema).max(15).default([]),
  projects: z.array(projectItemSchema).max(30).default([]),
  certifications: z.array(certificationItemSchema).max(30).default([]),
  achievements: z.array(achievementItemSchema).max(30).default([]),
  languages: z.array(languageItemSchema).max(20).default([]),
});

export function normalizeCareerProfile(raw = {}, fallbackUser = null) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const candidate = {
    headline: clean(source.headline || fallbackUser?.profession, 180),
    summary: clean(source.summary || fallbackUser?.bio, 3000),
    phone: clean(source.phone || fallbackUser?.phone, 50),
    location: clean(source.location || fallbackUser?.location, 140),
    website: clean(source.website, 500),
    linkedin: clean(source.linkedin, 500),
    github: clean(source.github, 500),
    links: Array.isArray(source.links)
      ? source.links.slice(0, 10).map((l) => ({
          id: clean(l?.id, 80) || uuidv4(),
          label: clean(l?.label, 60),
          url: clean(l?.url, 500),
        }))
      : [],
    targetRoles: Array.isArray(source.targetRoles)
      ? source.targetRoles.slice(0, 12).map((r) => clean(r, 100)).filter(Boolean)
      : [],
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
        ? source.skills.slice(0, 15).map((g) => ({
            id: clean(g?.id, 80) || uuidv4(),
            category: clean(g?.category, 80) || 'Skills',
            items: Array.isArray(g?.items)
              ? g.items.slice(0, 50).map((i) => clean(i, 100)).filter(Boolean)
              : [],
          }))
        : [
            { id: 'technical', category: 'Technical Skills', items: [] },
            { id: 'tools', category: 'Tools & Platforms', items: [] },
            { id: 'soft', category: 'Soft Skills', items: [] },
          ],
    projects: Array.isArray(source.projects)
      ? source.projects.slice(0, 30).map((p) => ({
          id: clean(p?.id, 80) || uuidv4(),
          name: clean(p?.name, 150),
          role: clean(p?.role, 120),
          url: clean(p?.url, 500),
          repoUrl: clean(p?.repoUrl, 500),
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
          credentialUrl: clean(c?.credentialUrl, 500),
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
  const checks = [
    { key: 'headline', label: 'Professional Headline', done: Boolean(p.headline) },
    { key: 'summary', label: 'Career Summary', done: Boolean(p.summary && p.summary.length >= 25) },
    { key: 'contact', label: 'Contact & Links', done: Boolean(p.phone || p.location || p.linkedin || p.github || p.website) },
    { key: 'experience', label: 'Work Experience', done: p.experience.length > 0 },
    { key: 'education', label: 'Education', done: p.education.length > 0 },
    { key: 'skills', label: 'Skills', done: p.skills.some((g) => (g.items || []).length > 0) },
    { key: 'projects', label: 'Projects', done: p.projects.length > 0 },
  ];
  const completed = checks.filter((c) => c.done).length;
  const percent = Math.round((completed / checks.length) * 100);
  const missing = checks.filter((c) => !c.done).map((c) => c.label);
  return { percent, completed, total: checks.length, missing };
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
