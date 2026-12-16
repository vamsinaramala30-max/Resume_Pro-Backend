import { v4 as uuidv4 } from 'uuid';
import {
  normalizeCareerProfile,
  computeCareerProfileCompleteness,
  extractLegacyProfileDefaults,
} from '../schemas/career.schema.js';
import { normalizeResumePayload } from '../schemas/resume.schema.js';
import { collectSkillEvidence } from './skillEvidence.service.js';

export const PROFILE_ARRAY_SECTIONS = [
  'experience',
  'education',
  'projects',
  'certifications',
  'achievements',
  'languages',
];

export function sanitizeAccountSummary(user = null) {
  if (!user || typeof user !== 'object') {
    return { fullName: '', email: '', avatar: null };
  }
  return {
    fullName: String(user.name || '').trim(),
    email: String(user.email || '').trim(),
    avatar: user.avatar || null,
  };
}

function formatAssessmentResultsSummary(results = [], catalog = []) {
  const catalogById = new Map((Array.isArray(catalog) ? catalog : []).map((s) => [s.id, s]));
  return [...(Array.isArray(results) ? results : [])]
    .sort(
      (a, b) =>
        new Date(b.evaluatedAt || b.createdAt || 0).getTime() -
        new Date(a.evaluatedAt || a.createdAt || 0).getTime()
    )
    .slice(0, 30)
    .map((r) => ({
      id: r.id,
      attemptId: r.attemptId,
      skillId: r.skillId,
      skillName: catalogById.get(r.skillId)?.name || 'Skill',
      scorePercent: Number(r.scorePercent || 0),
      correctCount: Number(r.correctQuestions ?? r.correctCount ?? 0),
      totalQuestions: Number(r.totalQuestions || 0),
      passed: Boolean(r.passed),
      proficiencyBand: r.proficiencyLevel || r.proficiencyBand || 'Foundation',
      strengths: Array.isArray(r.strengths) ? r.strengths : [],
      weaknesses: Array.isArray(r.improvementAreas)
        ? r.improvementAreas
        : Array.isArray(r.weaknesses)
          ? r.weaknesses
          : [],
      recommendationSummary:
        r.recommendationSummary ||
        (Array.isArray(r.recommendations) ? r.recommendations.join(' ') : ''),
      evaluatedAt: r.evaluatedAt || r.createdAt || null,
    }));
}

export function buildUnifiedProfileState({
  storedProfile = null,
  user = null,
  migrationRequired = false,
  assessmentSnapshot = null,
} = {}) {
  const hasSavedProfile = Boolean(storedProfile);
  const migration007Required = Boolean(storedProfile?._migration007Required);
  // Only fall back to legacy users.* scalar columns when no career_profiles row exists yet
  const profile = normalizeCareerProfile(storedProfile || {}, hasSavedProfile ? null : user);
  const completeness = computeCareerProfileCompleteness(profile);
  const snapshot = assessmentSnapshot || {};
  const skillEvidence = collectSkillEvidence({
    profile,
    requirements: snapshot.requirements || [],
    results: snapshot.results || [],
    catalog: snapshot.catalog || [],
    categories: snapshot.categories || [],
  });
  const assessmentResults = formatAssessmentResultsSummary(
    snapshot.results || [],
    snapshot.catalog || []
  );

  return {
    migrationRequired: Boolean(migrationRequired),
    migration007Required,
    migration010Required: Boolean(snapshot.migration010Required),
    hasSavedProfile,
    account: sanitizeAccountSummary(user),
    legacyDefaults: extractLegacyProfileDefaults(user),
    profile,
    completeness,
    skillEvidence,
    assessmentResults,
  };
}

function mergeByKey(existingArr = [], incomingArr = [], keyFn) {
  const seen = new Set((existingArr || []).map(keyFn));
  const next = [...(existingArr || [])];
  for (const item of incomingArr || []) {
    const k = keyFn(item);
    if (!seen.has(k)) {
      seen.add(k);
      next.push({ ...item, id: item?.id || uuidv4() });
    }
  }
  return next;
}

function extractSkillGroupEntries(g = {}) {
  const rawEntries = Array.isArray(g?.entries) ? g.entries : [];
  const byKey = new Map();
  for (const e of rawEntries) {
    const name = String(e?.name || '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (!byKey.has(key)) {
      byKey.set(key, {
        name,
        level: e?.level || '',
        yearsOfExperience: e?.yearsOfExperience ?? null,
      });
    }
  }
  for (const item of Array.isArray(g?.items) ? g.items : []) {
    const name = String(item || '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (!byKey.has(key)) {
      byKey.set(key, { name, level: '', yearsOfExperience: null });
    }
  }
  return Array.from(byKey.values());
}

function mergeSkillGroups(existingGroups = [], incomingGroups = []) {
  const map = new Map();
  for (const g of existingGroups || []) {
    const cat = String(g?.category || 'Skills').trim() || 'Skills';
    const key = cat.toLowerCase();
    const entries = extractSkillGroupEntries(g);
    map.set(key, {
      id: g?.id || uuidv4(),
      category: cat,
      items: entries.map((e) => e.name),
      entries,
    });
  }

  for (const g of incomingGroups || []) {
    const cat = String(g?.category || 'Skills').trim() || 'Skills';
    const key = cat.toLowerCase();
    const target = map.get(key) || { id: g?.id || uuidv4(), category: cat, items: [], entries: [] };
    const existingByKey = new Map(
      target.entries.map((e) => [String(e.name).toLowerCase(), e])
    );
    const incomingEntries = extractSkillGroupEntries(g);
    for (const entry of incomingEntries) {
      const entryKey = entry.name.toLowerCase();
      const prev = existingByKey.get(entryKey);
      if (!prev) {
        const nextEntry = { ...entry };
        existingByKey.set(entryKey, nextEntry);
        target.items.push(nextEntry.name);
        target.entries.push(nextEntry);
      } else {
        if (!prev.level && entry.level) prev.level = entry.level;
        if (
          (prev.yearsOfExperience === null || prev.yearsOfExperience === undefined) &&
          entry.yearsOfExperience !== null &&
          entry.yearsOfExperience !== undefined
        ) {
          prev.yearsOfExperience = entry.yearsOfExperience;
        }
      }
    }
    map.set(key, target);
  }
  return Array.from(map.values());
}

const ALL_IMPORT_SECTIONS = [
  'basics',
  'summary',
  'experience',
  'education',
  'projects',
  'skills',
  'certifications',
  'achievements',
  'languages',
  'targetRoles',
];

/**
 * Pure non-mutating builder that previews or prepares a Career Profile merge/replace
 * from a resume payload. Never writes to the database.
 */
export function buildResumeImportPreview({
  existingProfile = null,
  resumePayload = {},
  mode = 'merge',
  sections = null,
} = {}) {
  const importMode = mode === 'replace' ? 'replace' : 'merge';
  const base = existingProfile ? normalizeCareerProfile(existingProfile) : normalizeCareerProfile({});
  const looksV2 =
    resumePayload?.schemaVersion === 2 ||
    Boolean(resumePayload?.basics) ||
    Array.isArray(resumePayload?.skills) ||
    Array.isArray(resumePayload?.experience);
  const rPayload = normalizeResumePayload(
    looksV2 && (!resumePayload?.schemaVersion || !resumePayload?.basics)
      ? { schemaVersion: 2, basics: {}, ...resumePayload }
      : resumePayload,
    resumePayload?.meta?.design?.templateId || 'ats'
  );
  const chosen = new Set(
    Array.isArray(sections) && sections.length > 0 ? sections : ALL_IMPORT_SECTIONS
  );

  const next = structuredClone(base);

  if (chosen.has('basics')) {
    const pick = (existingVal, incomingVal) =>
      importMode === 'replace' ? incomingVal || existingVal : existingVal || incomingVal || '';
    next.headline = pick(next.headline, rPayload.basics?.headline || '');
    next.phone = pick(next.phone, rPayload.basics?.phone || '');
    next.location = pick(next.location, rPayload.basics?.location || '');
    next.website = pick(next.website, rPayload.basics?.website || '');
    next.linkedin = pick(next.linkedin, rPayload.basics?.linkedin || '');
    next.github = pick(next.github, rPayload.basics?.github || '');
    next.links =
      importMode === 'replace'
        ? structuredClone(rPayload.basics?.links || [])
        : mergeByKey(
            next.links,
            rPayload.basics?.links,
            (l) => `${l.label || ''}:${l.url || ''}`.toLowerCase()
          );
  }

  if (chosen.has('summary')) {
    const incomingSummary = rPayload.summary?.content || '';
    if (importMode === 'replace') {
      if (incomingSummary) next.summary = incomingSummary;
    } else if (!next.summary && incomingSummary) {
      next.summary = incomingSummary;
    }
  }

  if (chosen.has('targetRoles')) {
    const role = String(rPayload.meta?.targetRole || '').trim();
    if (role) {
      if (importMode === 'replace') {
        next.targetRoles = [role];
      } else if (!next.targetRoles.some((r) => r.toLowerCase() === role.toLowerCase())) {
        next.targetRoles = [...next.targetRoles, role];
      }
    }
  }

  if (chosen.has('experience')) {
    next.experience =
      importMode === 'replace'
        ? structuredClone(rPayload.experience || [])
        : mergeByKey(
            next.experience,
            rPayload.experience,
            (e) => `${e.role || ''}|${e.company || ''}|${e.startDate || ''}`.toLowerCase()
          );
  }

  if (chosen.has('education')) {
    next.education =
      importMode === 'replace'
        ? structuredClone(rPayload.education || [])
        : mergeByKey(
            next.education,
            rPayload.education,
            (ed) => `${ed.degree || ''}|${ed.institution || ''}`.toLowerCase()
          );
  }

  if (chosen.has('projects')) {
    next.projects =
      importMode === 'replace'
        ? structuredClone(rPayload.projects || [])
        : mergeByKey(next.projects, rPayload.projects, (p) => `${p.name || ''}`.toLowerCase());
  }

  if (chosen.has('skills')) {
    next.skills =
      importMode === 'replace'
        ? (rPayload.skills || []).map((g) => {
            const entries = extractSkillGroupEntries(g);
            return {
              id: g.id || uuidv4(),
              category: g.category || 'Skills',
              items: entries.map((e) => e.name),
              entries,
            };
          })
        : mergeSkillGroups(next.skills, rPayload.skills);
  }

  if (chosen.has('certifications')) {
    next.certifications =
      importMode === 'replace'
        ? structuredClone(rPayload.certifications || [])
        : mergeByKey(
            next.certifications,
            rPayload.certifications,
            (c) => `${c.name || ''}|${c.issuer || ''}`.toLowerCase()
          );
  }

  if (chosen.has('achievements')) {
    next.achievements =
      importMode === 'replace'
        ? structuredClone(rPayload.achievements || [])
        : mergeByKey(next.achievements, rPayload.achievements, (a) => `${a.title || ''}`.toLowerCase());
  }

  if (chosen.has('languages')) {
    next.languages =
      importMode === 'replace'
        ? structuredClone(rPayload.languages || [])
        : mergeByKey(next.languages, rPayload.languages, (l) => `${l.language || ''}`.toLowerCase());
  }

  const normalized = normalizeCareerProfile(next);
  return {
    profile: normalized,
    completeness: computeCareerProfileCompleteness(normalized),
  };
}
