import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import AppError from '../shared/errors/AppError.js';
import { analyzeResumeDeterministic } from '../services/atsAnalyzer.service.js';

// Repair HTML entities previously injected by the legacy global sanitizeInput middleware
export function unescapeLegacyEntities(value) {
  if (typeof value !== 'string') return value;
  return value
    .replaceAll('&#x2F;', '/')
    .replaceAll('&#x27;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>');
}

function cleanText(value, maxLen = 5000) {
  if (value === null || value === undefined) return '';
  return unescapeLegacyEntities(String(value)).trim().slice(0, maxLen);
}

export function isValidSafeWebUrl(value) {
  const s = cleanText(value, 500);
  if (!s) return true;
  if (/^(javascript|data|vbscript|file):/i.test(s)) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^https?:\/\//i.test(s)) return false;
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

export function isSafePhotoUrl(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) return true;
  if (/^https?:\/\//i.test(s)) return true;
  if (/^data:image\/(jpeg|jpg|png|webp);base64,[a-z0-9+/=]+$/i.test(s)) return true;
  return false;
}

function cleanSafeWebUrl(value, maxLen = 500) {
  const s = cleanText(value, maxLen);
  return s && isValidSafeWebUrl(s) ? s : '';
}

function cleanSafePhotoUrl(value) {
  const s = typeof value === 'string' ? value.trim().slice(0, 120000) : '';
  return s && isSafePhotoUrl(s) ? s : '';
}

export function findUnsafeResumeUrl(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const checks = [
    ['basics.website', raw.basics?.website],
    ['basics.linkedin', raw.basics?.linkedin],
    ['basics.github', raw.basics?.github],
  ];
  for (const [field, val] of checks) {
    if (val && !isValidSafeWebUrl(val)) return field;
  }
  if (raw.basics?.photoUrl && !isSafePhotoUrl(raw.basics.photoUrl)) {
    return 'basics.photoUrl';
  }
  if (Array.isArray(raw.basics?.links)) {
    for (let i = 0; i < raw.basics.links.length; i += 1) {
      if (raw.basics.links[i]?.url && !isValidSafeWebUrl(raw.basics.links[i].url)) {
        return `basics.links[${i}].url`;
      }
    }
  }
  if (Array.isArray(raw.projects)) {
    for (let i = 0; i < raw.projects.length; i += 1) {
      if (raw.projects[i]?.url && !isValidSafeWebUrl(raw.projects[i].url)) {
        return `projects[${i}].url`;
      }
      if (raw.projects[i]?.repoUrl && !isValidSafeWebUrl(raw.projects[i].repoUrl)) {
        return `projects[${i}].repoUrl`;
      }
    }
  }
  if (Array.isArray(raw.certifications)) {
    for (let i = 0; i < raw.certifications.length; i += 1) {
      if (raw.certifications[i]?.credentialUrl && !isValidSafeWebUrl(raw.certifications[i].credentialUrl)) {
        return `certifications[${i}].credentialUrl`;
      }
    }
  }
  return null;
}

function splitDelimited(value) {
  const s = cleanText(value, 4000);
  if (!s) return [];
  return s
    .split(/\r?\n|,/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function splitBullets(value) {
  if (Array.isArray(value)) {
    return value.map((item) => cleanText(item, 500)).filter(Boolean);
  }
  const s = cleanText(value, 6000);
  if (!s) return [];
  return s
    .split(/\r?\n/)
    .map((line) => line.replace(/^[•\-*]\s*/, '').trim())
    .filter(Boolean);
}

export const linkSchema = z.object({
  id: z.string().min(1).max(80).default(() => uuidv4()),
  label: z.string().max(60).default(''),
  url: z.string().max(500).default(''),
});

export const experienceItemSchema = z.object({
  id: z.string().min(1).max(80).default(() => uuidv4()),
  role: z.string().max(150).default(''),
  company: z.string().max(150).default(''),
  location: z.string().max(120).default(''),
  employmentType: z.string().max(60).default(''),
  startDate: z.string().max(40).default(''),
  endDate: z.string().max(40).default(''),
  current: z.boolean().default(false),
  summary: z.string().max(2000).default(''),
  bullets: z.array(z.string().max(500)).max(25).default([]),
  achievements: z.array(z.string().max(500)).max(20).optional().default([]),
});

export const educationItemSchema = z.object({
  id: z.string().min(1).max(80).default(() => uuidv4()),
  degree: z.string().max(150).default(''),
  fieldOfStudy: z.string().max(150).default(''),
  institution: z.string().max(180).default(''),
  location: z.string().max(120).default(''),
  startDate: z.string().max(40).default(''),
  endDate: z.string().max(40).default(''),
  gradeType: z.string().max(40).default(''),
  gradeValue: z.string().max(60).default(''),
  coursework: z.string().max(600).default(''),
  highlights: z.array(z.string().max(400)).max(15).default([]),
});

export const projectItemSchema = z.object({
  id: z.string().min(1).max(80).default(() => uuidv4()),
  name: z.string().max(150).default(''),
  role: z.string().max(120).default(''),
  url: z.string().max(500).default(''),
  repoUrl: z.string().max(500).default(''),
  startDate: z.string().max(40).default(''),
  endDate: z.string().max(40).default(''),
  techStack: z.array(z.string().max(80)).max(25).default([]),
  description: z.string().max(2000).default(''),
  bullets: z.array(z.string().max(500)).max(20).default([]),
});

const SKILL_LEVELS = ['', 'beginner', 'intermediate', 'advanced', 'expert'];
const SKILL_LEVEL_SET = new Set(SKILL_LEVELS);

function normalizeSkillEntryYears(rawYears) {
  if (rawYears === null || rawYears === undefined || rawYears === '') return null;
  const num = Number(rawYears);
  if (!Number.isFinite(num)) return null;
  return Math.min(60, Math.max(0, Math.round(num * 10) / 10));
}

function normalizeResumeSkillGroup(g = {}) {
  const category = cleanText(g?.category, 80) || 'Skills';
  const rawItems = Array.isArray(g?.items)
    ? g.items.slice(0, 50).map((i) => cleanText(i, 100)).filter(Boolean)
    : [];
  const rawEntries = Array.isArray(g?.entries) ? g.entries.slice(0, 50) : [];

  if (rawEntries.length === 0) {
    return {
      id: cleanText(g?.id, 80) || uuidv4(),
      category,
      items: rawItems,
      entries: [],
    };
  }

  const entryByKey = new Map();
  for (const entry of rawEntries) {
    const name = cleanText(entry?.name, 100);
    if (!name) continue;
    const key = name.toLowerCase();
    if (!entryByKey.has(key)) {
      const rawLevel = cleanText(entry?.level, 30).toLowerCase();
      const level = SKILL_LEVEL_SET.has(rawLevel) ? rawLevel : '';
      entryByKey.set(key, {
        name,
        level,
        yearsOfExperience: normalizeSkillEntryYears(entry?.yearsOfExperience),
      });
    }
  }

  for (const itemName of rawItems) {
    const key = itemName.toLowerCase();
    if (!entryByKey.has(key)) {
      entryByKey.set(key, { name: itemName, level: '', yearsOfExperience: null });
    }
  }

  const entries = Array.from(entryByKey.values()).slice(0, 50);
  const seenItems = new Set();
  const orderedItems = [];
  for (const itemName of rawItems) {
    const key = itemName.toLowerCase();
    if (!seenItems.has(key) && entryByKey.has(key)) {
      seenItems.add(key);
      orderedItems.push(entryByKey.get(key).name);
    }
  }
  for (const entry of entries) {
    const key = entry.name.toLowerCase();
    if (!seenItems.has(key)) {
      seenItems.add(key);
      orderedItems.push(entry.name);
    }
  }

  return {
    id: cleanText(g?.id, 80) || uuidv4(),
    category,
    items: orderedItems.slice(0, 50),
    entries,
  };
}

export const skillEntrySchema = z.object({
  name: z.string().trim().min(1).max(100),
  level: z.enum(SKILL_LEVELS).default(''),
  yearsOfExperience: z.number().min(0).max(60).nullable().optional().default(null),
});

export const skillGroupSchema = z.object({
  id: z.string().min(1).max(80).default(() => uuidv4()),
  category: z.string().max(80).default('Skills'),
  items: z.array(z.string().max(100)).max(50).default([]),
  entries: z.array(skillEntrySchema).max(50).optional().default([]),
});

export const certificationItemSchema = z.object({
  id: z.string().min(1).max(80).default(() => uuidv4()),
  name: z.string().max(180).default(''),
  issuer: z.string().max(150).default(''),
  issueDate: z.string().max(40).default(''),
  expiryDate: z.string().max(40).default(''),
  credentialId: z.string().max(120).optional().default(''),
  credentialUrl: z.string().max(500).default(''),
});

export const achievementItemSchema = z.object({
  id: z.string().min(1).max(80).default(() => uuidv4()),
  title: z.string().max(180).default(''),
  issuer: z.string().max(150).default(''),
  date: z.string().max(40).default(''),
  description: z.string().max(600).default(''),
});

export const languageItemSchema = z.object({
  id: z.string().min(1).max(80).default(() => uuidv4()),
  language: z.string().max(80).default(''),
  proficiency: z.string().max(60).default(''),
});

export const customSectionSchema = z.object({
  id: z.string().min(1).max(80).default(() => uuidv4()),
  title: z.string().max(100).default('Additional'),
  layout: z.enum(['entries', 'list', 'tags']).default('entries'),
  items: z
    .array(
      z.object({
        id: z.string().min(1).max(80).default(() => uuidv4()),
        title: z.string().max(180).default(''),
        subtitle: z.string().max(180).default(''),
        date: z.string().max(40).default(''),
        description: z.string().max(1000).default(''),
        bullets: z.array(z.string().max(400)).max(15).default([]),
      })
    )
    .max(30)
    .default([]),
});

export const designConfigSchema = z.object({
  templateId: z.string().max(60).default('ats'),
  accentColor: z.string().max(40).default('#c5a059'),
  fontFamily: z.string().max(60).default('inter'),
  fontSizePt: z.number().min(8).max(14).default(10.5),
  lineHeight: z.number().min(1.1).max(2.0).default(1.45),
  pageSize: z.enum(['A4', 'LETTER']).default('A4'),
  density: z.enum(['compact', 'normal', 'spacious']).default('normal'),
});

export const resumeV2Schema = z.object({
  schemaVersion: z.literal(2).default(2),
  basics: z.object({
    fullName: z.string().max(150).default(''),
    headline: z.string().max(180).default(''),
    email: z.string().max(180).default(''),
    phone: z.string().max(50).default(''),
    location: z.string().max(140).default(''),
    website: z.string().max(500).default(''),
    linkedin: z.string().max(500).default(''),
    github: z.string().max(500).default(''),
    links: z.array(linkSchema).max(10).default([]),
    photoUrl: z.string().max(120000).default(''), // Supports Storage URL or legacy data URL until re-uploaded
    showPhoto: z.boolean().default(false),
  }),
  summary: z.object({
    content: z.string().max(3000).default(''),
  }),
  experience: z.array(experienceItemSchema).max(25).default([]),
  education: z.array(educationItemSchema).max(20).default([]),
  projects: z.array(projectItemSchema).max(25).default([]),
  skills: z.array(skillGroupSchema).max(15).default([]),
  certifications: z.array(certificationItemSchema).max(30).default([]),
  achievements: z.array(achievementItemSchema).max(30).default([]),
  languages: z.array(languageItemSchema).max(20).default([]),
  customSections: z.array(customSectionSchema).max(15).default([]),
  meta: z.object({
    sectionOrder: z
      .array(z.string().max(80))
      .max(25)
      .default([
        'summary',
        'experience',
        'projects',
        'education',
        'skills',
        'certifications',
        'achievements',
        'languages',
      ]),
    hiddenSections: z.array(z.string().max(80)).max(25).default([]),
    design: designConfigSchema.default({}),
    targetRole: z.string().max(150).default(''),
    targetJobDescription: z.string().max(8000).default(''),
  }),
});

export function createEmptyResumeV2(templateId = 'ats') {
  return resumeV2Schema.parse({
    schemaVersion: 2,
    basics: {},
    summary: {},
    experience: [],
    education: [],
    projects: [],
    skills: [
      { id: 'technical', category: 'Technical Skills', items: [], entries: [] },
      { id: 'tools', category: 'Tools & Platforms', items: [], entries: [] },
      { id: 'soft', category: 'Soft Skills', items: [], entries: [] },
    ],
    certifications: [],
    achievements: [],
    languages: [],
    customSections: [],
    meta: {
      design: { templateId },
    },
  });
}

function mapTemplateAlias(rawTemplate) {
  const id = cleanText(rawTemplate, 60).toLowerCase();
  if (!id) return 'ats';
  if (id === 'classic') return 'corporate';
  return id;
}

/**
 * Deterministically normalizes either a v2 payload or a legacy v1 flat payload into Schema v2.
 * Safe, idempotent, and never drops existing user data.
 */
export function normalizeResumePayload(raw, fallbackTemplateId = 'ats') {
  if (!raw || typeof raw !== 'object') {
    return createEmptyResumeV2(mapTemplateAlias(fallbackTemplateId));
  }

  const looksLikeV2 =
    raw.schemaVersion === 2 ||
    Boolean(raw.basics && typeof raw.basics === 'object') ||
    Array.isArray(raw.experience) ||
    Array.isArray(raw.projects) ||
    Array.isArray(raw.education);

  // Already v2 (or v2-shaped payload)
  if (looksLikeV2) {
    const candidate = {
      ...raw,
      schemaVersion: 2,
      basics: {
        ...(raw.basics || {}),
        fullName: cleanText(raw.basics?.fullName, 150),
        headline: cleanText(raw.basics?.headline, 180),
        email: cleanText(raw.basics?.email, 180),
        phone: cleanText(raw.basics?.phone, 50),
        location: cleanText(raw.basics?.location, 140),
        website: cleanSafeWebUrl(raw.basics?.website, 500),
        linkedin: cleanSafeWebUrl(raw.basics?.linkedin, 500),
        github: cleanSafeWebUrl(raw.basics?.github, 500),
        photoUrl: cleanSafePhotoUrl(raw.basics?.photoUrl),
        showPhoto: Boolean(raw.basics?.showPhoto),
        links: Array.isArray(raw.basics?.links)
          ? raw.basics.links.slice(0, 10).map((l) => ({
              id: cleanText(l?.id, 80) || uuidv4(),
              label: cleanText(l?.label, 60),
              url: cleanSafeWebUrl(l?.url, 500),
            }))
          : [],
      },
      summary: {
        content: cleanText(raw.summary?.content, 3000),
      },
      experience: Array.isArray(raw.experience)
        ? raw.experience.slice(0, 25).map((e) => ({
            id: cleanText(e?.id, 80) || uuidv4(),
            role: cleanText(e?.role, 150),
            company: cleanText(e?.company, 150),
            location: cleanText(e?.location, 120),
            employmentType: cleanText(e?.employmentType, 60),
            startDate: cleanText(e?.startDate, 40),
            endDate: cleanText(e?.endDate, 40),
            current: Boolean(e?.current),
            summary: cleanText(e?.summary, 2000),
            bullets: splitBullets(e?.bullets).slice(0, 25),
            achievements: splitBullets(e?.achievements).slice(0, 20),
          }))
        : [],
      education: Array.isArray(raw.education)
        ? raw.education.slice(0, 20).map((ed) => ({
            id: cleanText(ed?.id, 80) || uuidv4(),
            degree: cleanText(ed?.degree, 150),
            fieldOfStudy: cleanText(ed?.fieldOfStudy, 150),
            institution: cleanText(ed?.institution, 180),
            location: cleanText(ed?.location, 120),
            startDate: cleanText(ed?.startDate, 40),
            endDate: cleanText(ed?.endDate, 40),
            gradeType: cleanText(ed?.gradeType, 40),
            gradeValue: cleanText(ed?.gradeValue, 60),
            coursework: cleanText(ed?.coursework, 600),
            highlights: Array.isArray(ed?.highlights)
              ? ed.highlights.slice(0, 15).map((h) => cleanText(h, 400)).filter(Boolean)
              : [],
          }))
        : [],
      projects: Array.isArray(raw.projects)
        ? raw.projects.slice(0, 25).map((p) => ({
            id: cleanText(p?.id, 80) || uuidv4(),
            name: cleanText(p?.name, 150),
            role: cleanText(p?.role, 120),
            url: cleanSafeWebUrl(p?.url, 500),
            repoUrl: cleanSafeWebUrl(p?.repoUrl, 500),
            startDate: cleanText(p?.startDate, 40),
            endDate: cleanText(p?.endDate, 40),
            techStack: Array.isArray(p?.techStack)
              ? p.techStack.slice(0, 25).map((t) => cleanText(t, 80)).filter(Boolean)
              : [],
            description: cleanText(p?.description, 2000),
            bullets: splitBullets(p?.bullets).slice(0, 20),
          }))
        : [],
      skills: Array.isArray(raw.skills)
        ? raw.skills.slice(0, 15).map((g) => normalizeResumeSkillGroup(g))
        : [],
      certifications: Array.isArray(raw.certifications)
        ? raw.certifications.slice(0, 30).map((c) => ({
            id: cleanText(c?.id, 80) || uuidv4(),
            name: cleanText(c?.name, 180),
            issuer: cleanText(c?.issuer, 150),
            issueDate: cleanText(c?.issueDate, 40),
            expiryDate: cleanText(c?.expiryDate, 40),
            credentialId: cleanText(c?.credentialId, 120),
            credentialUrl: cleanSafeWebUrl(c?.credentialUrl, 500),
          }))
        : [],
      achievements: Array.isArray(raw.achievements)
        ? raw.achievements.slice(0, 30).map((a) => ({
            id: cleanText(a?.id, 80) || uuidv4(),
            title: cleanText(a?.title, 180),
            issuer: cleanText(a?.issuer, 150),
            date: cleanText(a?.date, 40),
            description: cleanText(a?.description, 600),
          }))
        : [],
      languages: Array.isArray(raw.languages)
        ? raw.languages.slice(0, 20).map((l) => ({
            id: cleanText(l?.id, 80) || uuidv4(),
            language: cleanText(l?.language, 80),
            proficiency: cleanText(l?.proficiency, 60),
          }))
        : [],
      customSections: Array.isArray(raw.customSections)
        ? raw.customSections.slice(0, 15).map((s) => ({
            id: cleanText(s?.id, 80) || uuidv4(),
            title: cleanText(s?.title, 100) || 'Additional',
            layout: ['entries', 'list', 'tags'].includes(s?.layout) ? s.layout : 'entries',
            items: Array.isArray(s?.items)
              ? s.items.slice(0, 30).map((it) => ({
                  id: cleanText(it?.id, 80) || uuidv4(),
                  title: cleanText(it?.title, 180),
                  subtitle: cleanText(it?.subtitle, 180),
                  date: cleanText(it?.date, 40),
                  description: cleanText(it?.description, 1000),
                  bullets: splitBullets(it?.bullets).slice(0, 15),
                }))
              : [],
          }))
        : [],
      meta: {
        sectionOrder:
          Array.isArray(raw.meta?.sectionOrder) && raw.meta.sectionOrder.length > 0
            ? raw.meta.sectionOrder.slice(0, 25).map((k) => cleanText(k, 80)).filter(Boolean)
            : undefined,
        hiddenSections: Array.isArray(raw.meta?.hiddenSections)
          ? raw.meta.hiddenSections.slice(0, 25).map((k) => cleanText(k, 80)).filter(Boolean)
          : [],
        design: {
          templateId: mapTemplateAlias(raw.meta?.design?.templateId || fallbackTemplateId),
          accentColor: cleanText(raw.meta?.design?.accentColor, 40) || '#c5a059',
          fontFamily: cleanText(raw.meta?.design?.fontFamily, 60) || 'inter',
          fontSizePt: Math.min(14, Math.max(8, Number(raw.meta?.design?.fontSizePt) || 10.5)),
          lineHeight: Math.min(2.0, Math.max(1.1, Number(raw.meta?.design?.lineHeight) || 1.45)),
          pageSize: raw.meta?.design?.pageSize === 'LETTER' ? 'LETTER' : 'A4',
          density: ['compact', 'normal', 'spacious'].includes(raw.meta?.design?.density)
            ? raw.meta.design.density
            : 'normal',
        },
        targetRole: cleanText(raw.meta?.targetRole, 150),
        targetJobDescription: cleanText(raw.meta?.targetJobDescription, 8000),
      },
    };
    const parsed = resumeV2Schema.safeParse(candidate);
    if (parsed.success) return parsed.data;
    // Repair field-by-field rather than wiping user data via createEmptyResumeV2
    const fallback = createEmptyResumeV2(mapTemplateAlias(fallbackTemplateId));
    return {
      ...fallback,
      basics: resumeV2Schema.shape.basics.safeParse(candidate.basics).data || fallback.basics,
      summary: resumeV2Schema.shape.summary.safeParse(candidate.summary).data || fallback.summary,
      experience: resumeV2Schema.shape.experience.safeParse(candidate.experience).data || fallback.experience,
      education: resumeV2Schema.shape.education.safeParse(candidate.education).data || fallback.education,
      projects: resumeV2Schema.shape.projects.safeParse(candidate.projects).data || fallback.projects,
      skills: resumeV2Schema.shape.skills.safeParse(candidate.skills).data || fallback.skills,
      certifications: resumeV2Schema.shape.certifications.safeParse(candidate.certifications).data || fallback.certifications,
      achievements: resumeV2Schema.shape.achievements.safeParse(candidate.achievements).data || fallback.achievements,
      languages: resumeV2Schema.shape.languages.safeParse(candidate.languages).data || fallback.languages,
      customSections: resumeV2Schema.shape.customSections.safeParse(candidate.customSections).data || fallback.customSections,
      meta: resumeV2Schema.shape.meta.safeParse(candidate.meta).data || fallback.meta,
    };
  }

  // Migrate legacy v1 flat structure
  const experience = [];
  const expRole = cleanText(raw.experienceRole, 150);
  const expCompany = cleanText(raw.experienceCompany, 150);
  const expDuration = cleanText(raw.experienceDuration, 80);
  const expDetails = cleanText(raw.experienceWorkDetails, 4000);
  if (expRole || expCompany || expDuration || expDetails) {
    experience.push({
      id: uuidv4(),
      role: expRole,
      company: expCompany,
      location: '',
      employmentType: '',
      startDate: expDuration,
      endDate: '',
      current: false,
      summary: '',
      bullets: splitBullets(expDetails),
      achievements: [],
    });
  }

  const education = [];
  const deg = cleanText(raw.educationDegree, 150);
  const col = cleanText(raw.educationCollege, 180);
  const yearCgpa = cleanText(raw.educationYearCgpa, 80);
  if (deg || col || yearCgpa) {
    education.push({
      id: uuidv4(),
      degree: deg,
      fieldOfStudy: '',
      institution: col,
      location: '',
      startDate: '',
      endDate: yearCgpa,
      gradeType: '',
      gradeValue: '',
      coursework: '',
      highlights: [],
    });
  }
  const inter = cleanText(raw.educationIntermediate, 200);
  if (inter) {
    education.push({
      id: uuidv4(),
      degree: 'Intermediate (Class XII)',
      fieldOfStudy: '',
      institution: inter,
      location: '',
      startDate: '',
      endDate: '',
      gradeType: '',
      gradeValue: '',
      coursework: '',
      highlights: [],
    });
  }
  const ssc = cleanText(raw.educationSSC, 200);
  if (ssc) {
    education.push({
      id: uuidv4(),
      degree: 'Secondary School (SSC / Class X)',
      fieldOfStudy: '',
      institution: ssc,
      location: '',
      startDate: '',
      endDate: '',
      gradeType: '',
      gradeValue: '',
      coursework: '',
      highlights: [],
    });
  }

  const rawProjects = Array.isArray(raw.projects) && raw.projects.length > 0
    ? raw.projects
    : [raw.projects1, raw.projects2, raw.projects3];
  const projects = rawProjects
    .map((p, idx) => {
      if (p && typeof p === 'object') {
        return {
          id: p.id || uuidv4(),
          name: cleanText(p.name, 150) || `Project ${idx + 1}`,
          role: cleanText(p.role, 120),
          url: cleanText(p.url, 500),
          repoUrl: cleanText(p.repoUrl, 500),
          startDate: cleanText(p.startDate, 40),
          endDate: cleanText(p.endDate, 40),
          techStack: Array.isArray(p.techStack) ? p.techStack.map((t) => cleanText(t, 80)).filter(Boolean) : [],
          description: cleanText(p.description, 2000),
          bullets: splitBullets(p.bullets),
        };
      }
      const text = cleanText(p, 2000);
      if (!text) return null;
      const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const firstLine = lines[0] || `Project ${idx + 1}`;
      const hasSeparateBody = lines.length > 1 && firstLine.length <= 90;
      return {
        id: uuidv4(),
        name: hasSeparateBody ? firstLine : `Project ${idx + 1}`,
        role: '',
        url: '',
        repoUrl: '',
        startDate: '',
        endDate: '',
        techStack: [],
        description: hasSeparateBody ? lines.slice(1).join('\n') : text,
        bullets: hasSeparateBody ? lines.slice(1) : [],
      };
    })
    .filter(Boolean);

  const skills = [
    { id: 'technical', category: 'Technical Skills', items: splitDelimited(raw.skillsTechnical), entries: [] },
    { id: 'tools', category: 'Tools & Platforms', items: splitDelimited(raw.skillsTools), entries: [] },
    { id: 'soft', category: 'Soft Skills', items: splitDelimited(raw.skillsSoft), entries: [] },
  ];

  const certifications = splitDelimited(raw.personalCertifications).map((name) => ({
    id: uuidv4(),
    name,
    issuer: '',
    issueDate: '',
    expiryDate: '',
    credentialId: '',
    credentialUrl: '',
  }));

  const achievements = splitDelimited(raw.personalAchievements).map((title) => ({
    id: uuidv4(),
    title,
    issuer: '',
    date: '',
    description: '',
  }));

  const languages = splitDelimited(raw.personalLanguages).map((language) => ({
    id: uuidv4(),
    language,
    proficiency: '',
  }));

  const customSections = [];
  const hobbies = cleanText(raw.personalHobbies, 500);
  const dob = cleanText(raw.personalDOB, 80);
  if (hobbies || dob) {
    const items = [];
    if (hobbies) {
      items.push({ id: uuidv4(), title: 'Interests & Hobbies', subtitle: '', date: '', description: hobbies, bullets: [] });
    }
    if (dob) {
      items.push({ id: uuidv4(), title: 'Date of Birth', subtitle: '', date: '', description: dob, bullets: [] });
    }
    customSections.push({
      id: uuidv4(),
      title: 'Personal Details',
      layout: 'list',
      items,
    });
  }

  const photo = typeof raw.profileImageDataUrl === 'string' ? raw.profileImageDataUrl.trim().slice(0, 120000) : '';

  return resumeV2Schema.parse({
    schemaVersion: 2,
    basics: {
      fullName: cleanText(raw.fullName, 150),
      headline: '',
      email: cleanText(raw.email, 180),
      phone: cleanText(raw.phone, 50),
      location: '',
      website: cleanText(raw.portfolio, 500),
      linkedin: cleanText(raw.linkedIn, 500),
      github: '',
      links: [],
      photoUrl: photo,
      showPhoto: Boolean(photo),
    },
    summary: {
      content: cleanText(raw.careerObjective, 3000),
    },
    experience,
    education,
    projects,
    skills,
    certifications,
    achievements,
    languages,
    customSections,
    meta: {
      design: {
        templateId: mapTemplateAlias(raw.templateId || fallbackTemplateId),
      },
    },
  });
}

export function validateResumeWriteInput(rawPayload) {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    throw new AppError({
      statusCode: 422,
      code: 'INVALID_RESUME_PAYLOAD',
      message: 'Resume payload must be a valid JSON object.',
      expose: true,
    });
  }

  const arraySections = [
    'experience',
    'education',
    'projects',
    'skills',
    'certifications',
    'achievements',
    'languages',
    'customSections',
  ];
  for (const key of arraySections) {
    if (rawPayload[key] !== undefined && !Array.isArray(rawPayload[key])) {
      throw new AppError({
        statusCode: 422,
        code: 'INVALID_RESUME_PAYLOAD',
        message: `Resume section "${key}" must be an array.`,
        expose: true,
      });
    }
  }

  if (rawPayload.basics !== undefined && (typeof rawPayload.basics !== 'object' || Array.isArray(rawPayload.basics) || rawPayload.basics === null)) {
    throw new AppError({
      statusCode: 422,
      code: 'INVALID_RESUME_PAYLOAD',
      message: 'Resume section "basics" must be an object.',
      expose: true,
    });
  }

  const unsafeField = findUnsafeResumeUrl(rawPayload);
  if (unsafeField) {
    throw new AppError({
      statusCode: 422,
      code: 'INVALID_URL',
      message: `Unsafe or invalid URL in ${unsafeField}. Only http:// and https:// URLs are allowed.`,
      expose: true,
    });
  }
}

export function computeResumeAtsHeuristic(v2) {
  if (!v2 || typeof v2 !== 'object') return 0;
  const report = analyzeResumeDeterministic(v2);
  return Number.isFinite(report?.atsScore) ? report.atsScore : 0;
}
