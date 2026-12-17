/**
 * Shared skill evidence & assessment classification service.
 * Keeps user-entered skills, assessed skills, project-supported skills,
 * and experience-supported skills explicitly separated and traceable.
 */

const SKILL_ALIASES = new Map([
  ['js', 'javascript'],
  ['ecmascript', 'javascript'],
  ['ts', 'typescript'],
  ['reactjs', 'react'],
  ['react.js', 'react'],
  ['nodejs', 'node.js'],
  ['node', 'node.js'],
  ['expressjs', 'express'],
  ['express.js', 'express'],
  ['nextjs', 'next.js'],
  ['vuejs', 'vue.js'],
  ['vue', 'vue.js'],
  ['postgres', 'postgresql'],
  ['mongo', 'mongodb'],
  ['k8s', 'kubernetes'],
  ['tailwind', 'tailwind css'],
  ['tailwindcss', 'tailwind css'],
  ['html5', 'html'],
  ['css3', 'css'],
  ['py', 'python'],
  ['rest api', 'rest apis'],
  ['restful apis', 'rest apis'],
  ['cicd', 'ci/cd'],
  ['ci cd', 'ci/cd'],
  ['amazon web services', 'aws'],
  ['google cloud platform', 'gcp'],
]);

export function cleanSkillText(value = '') {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeSkillKey(value = '') {
  const cleaned = cleanSkillText(value).toLowerCase();
  if (!cleaned) return '';
  const direct = SKILL_ALIASES.get(cleaned);
  if (direct) return direct;
  const compact = cleaned.replace(/[._-]/g, '');
  if (SKILL_ALIASES.has(compact)) return SKILL_ALIASES.get(compact);
  return cleaned;
}

function escapeRegex(value = '') {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Checks whether a target skill name (or a safe canonical alias) appears in free text.
 * Uses boundary matching so e.g. "java" does not falsely match "javascript" or "c" match "css".
 */
export function textMentionsSkill(text = '', skillName = '') {
  const haystack = String(text || '').toLowerCase();
  const canonical = normalizeSkillKey(skillName);
  const raw = cleanSkillText(skillName).toLowerCase();
  if (!haystack || (!canonical && !raw)) return false;

  const candidates = new Set([raw, canonical].filter(Boolean));
  for (const [alias, target] of SKILL_ALIASES.entries()) {
    if (target === canonical) candidates.add(alias);
  }

  for (const candidate of candidates) {
    if (!candidate) continue;
    const escaped = escapeRegex(candidate);
    const pattern = new RegExp(
      `(^|[^a-z0-9+#.])${escaped}(?=$|[^a-z0-9+#.]|\\.(?=\\s|$|[,;:!?)]))`,
      'i'
    );
    if (pattern.test(haystack)) {
      return true;
    }
  }
  return false;
}

function extractSkillNameFromEntry(entry) {
  if (!entry) return '';
  if (typeof entry === 'string') return cleanSkillText(entry);
  if (typeof entry === 'object') {
    return cleanSkillText(entry.name || entry.label || entry.skillName || entry.title || '');
  }
  return '';
}

function extractResumeSkillItems(resume = null) {
  if (!resume || !Array.isArray(resume.skills)) return [];
  const names = [];
  for (const group of resume.skills) {
    if (typeof group === 'string') {
      const cleaned = cleanSkillText(group);
      if (cleaned) names.push({ name: cleaned, category: 'Core' });
      continue;
    }
    if (group && Array.isArray(group.items)) {
      const category = cleanSkillText(group.category || 'Core');
      for (const item of group.items) {
        const cleaned = extractSkillNameFromEntry(item);
        if (cleaned) names.push({ name: cleaned, category });
      }
    }
  }
  return names;
}

function extractProfileSkillItems(profile = null) {
  if (!profile || !Array.isArray(profile.skills)) return [];
  const byKey = new Map();
  const pushEntry = (rawName, meta = {}) => {
    const name = cleanSkillText(rawName);
    const key = normalizeSkillKey(name);
    if (!key || byKey.has(key)) return;
    byKey.set(key, {
      name,
      category: cleanSkillText(meta.category || 'Core'),
      level: cleanSkillText(meta.level || ''),
      years:
        meta.yearsOfExperience !== undefined && meta.yearsOfExperience !== null && meta.yearsOfExperience !== ''
          ? Number(meta.yearsOfExperience)
          : Number.isFinite(Number(meta.years))
            ? Number(meta.years)
            : undefined,
      source: cleanSkillText(meta.source || 'user'),
    });
  };

  for (const groupOrItem of profile.skills) {
    if (typeof groupOrItem === 'string') {
      pushEntry(groupOrItem);
      continue;
    }
    if (groupOrItem && (Array.isArray(groupOrItem.entries) || Array.isArray(groupOrItem.items))) {
      const category = cleanSkillText(groupOrItem.category || 'Core');
      for (const entry of Array.isArray(groupOrItem.entries) ? groupOrItem.entries : []) {
        const name = extractSkillNameFromEntry(entry);
        if (name) pushEntry(name, { ...entry, category });
      }
      for (const item of Array.isArray(groupOrItem.items) ? groupOrItem.items : []) {
        const name = extractSkillNameFromEntry(item);
        if (name) pushEntry(name, { category });
      }
      continue;
    }
    const flatName = extractSkillNameFromEntry(groupOrItem);
    if (flatName) pushEntry(flatName, groupOrItem || {});
  }
  return Array.from(byKey.values());
}

function buildExperienceDocs(source = null) {
  const list = Array.isArray(source?.experience) ? source.experience : [];
  return list
    .map((exp) => {
      const role = cleanSkillText(exp?.role || exp?.title || '');
      const company = cleanSkillText(exp?.company || '');
      const summary = cleanSkillText(exp?.summary || exp?.description || '');
      const bullets = [
        ...(Array.isArray(exp?.bullets) ? exp.bullets : []),
        ...(Array.isArray(exp?.achievements) ? exp.achievements : []),
      ]
        .map(cleanSkillText)
        .filter(Boolean);
      const text = [role, company, summary, ...bullets].filter(Boolean).join(' ');
      if (!text) return null;
      return {
        label: [role, company].filter(Boolean).join(' @ ') || 'Experience',
        role,
        company,
        text,
      };
    })
    .filter(Boolean);
}

function buildProjectDocs(source = null) {
  const list = Array.isArray(source?.projects) ? source.projects : [];
  return list
    .map((proj) => {
      const title = cleanSkillText(proj?.name || proj?.title || '');
      const role = cleanSkillText(proj?.role || '');
      const description = cleanSkillText(proj?.description || '');
      const techStack = Array.isArray(proj?.techStack)
        ? proj.techStack.map(cleanSkillText).filter(Boolean)
        : [];
      const bullets = [
        ...(Array.isArray(proj?.bullets) ? proj.bullets : []),
        ...(Array.isArray(proj?.highlights) ? proj.highlights : []),
      ]
        .map(cleanSkillText)
        .filter(Boolean);
      const text = [title, role, description, techStack.join(' '), ...bullets].filter(Boolean).join(' ');
      if (!text) return null;
      return {
        label: title || 'Project',
        techStack,
        text,
      };
    })
    .filter(Boolean);
}

function splitTopics(topicBreakdown = [], strengths = [], weaknesses = []) {
  const strong = new Set(Array.isArray(strengths) ? strengths.map(cleanSkillText).filter(Boolean) : []);
  const weak = new Set(Array.isArray(weaknesses) ? weaknesses.map(cleanSkillText).filter(Boolean) : []);
  if (Array.isArray(topicBreakdown)) {
    for (const item of topicBreakdown) {
      const topicName = cleanSkillText(item?.topic || item?.name || '');
      if (!topicName) continue;
      const pct = Number(item?.percent ?? item?.scorePercent ?? 0);
      if (pct >= 75) strong.add(topicName);
      else if (pct < 60) weak.add(topicName);
    }
  }
  return {
    strongTopics: Array.from(strong),
    weakTopics: Array.from(weak),
  };
}

export function isUnconfiguredDbError(err) {
  const message = String(err?.message || '').toLowerCase();
  return message.includes('database is not configured') || message.includes('supabase_url');
}

export function isMissingAssessmentSchemaError(err) {
  const code = String(err?.code || '').toUpperCase();
  const message = String(err?.message || '').toLowerCase();
  return (
    code === 'ASSESSMENT_MIGRATION_REQUIRED' ||
    code === '42P01' ||
    code === '42703' ||
    code === 'PGRST205' ||
    code === 'PGRST204' ||
    message.includes('does not exist') ||
    message.includes('schema cache') ||
    message.includes('skill assessment engine database tables') ||
    message.includes('user_skill_requirements') ||
    message.includes('assessment_results')
  );
}

/**
 * Safely loads Skill Assessment Engine records for a user without crashing legacy
 * Supabase environments that have not applied migration 010 yet.
 */
export async function loadUserAssessmentSnapshot(userId, repos = {}) {
  const safeEmpty = {
    migration010Required: false,
    requirements: [],
    results: [],
    catalog: [],
    categories: [],
  };

  if (!userId) return safeEmpty;

  const {
    userSkillRequirements: reqRepo,
    assessmentResults: resRepo,
    skillCatalog: catalogRepo,
    skillCategories: catRepo,
  } = repos || {};

  if (!reqRepo && !resRepo && !catalogRepo && !catRepo) {
    return safeEmpty;
  }

  try {
    const [requirements, results, catalog, categories] = await Promise.all([
      reqRepo?.listByUser ? reqRepo.listByUser(userId) : [],
      resRepo?.listByUser ? resRepo.listByUser(userId, { limit: 100 }) : [],
      catalogRepo?.listActive ? catalogRepo.listActive() : [],
      catRepo?.listActive ? catRepo.listActive() : [],
    ]);
    return {
      migration010Required: false,
      requirements: Array.isArray(requirements) ? requirements : [],
      results: Array.isArray(results) ? results : [],
      catalog: Array.isArray(catalog) ? catalog : [],
      categories: Array.isArray(categories) ? categories : [],
    };
  } catch (err) {
    if (isMissingAssessmentSchemaError(err)) {
      return { ...safeEmpty, migration010Required: true };
    }
    if (isUnconfiguredDbError(err)) {
      return safeEmpty;
    }
    throw err;
  }
}

/**
 * Classifies and reconciles skills across assessments, projects, experience,
 * career profile entries, and resume entries without conflating evidence sources.
 */
export function collectSkillEvidence({
  profile = null,
  resume = null,
  requirements = [],
  results = [],
  catalog = [],
  categories = [],
} = {}) {
  const categoryById = new Map((Array.isArray(categories) ? categories : []).map((c) => [c.id, c]));
  const catalogById = new Map((Array.isArray(catalog) ? catalog : []).map((s) => [s.id, s]));
  const catalogByKey = new Map();
  for (const skill of Array.isArray(catalog) ? catalog : []) {
    const key = normalizeSkillKey(skill.name || skill.slug);
    if (key && !catalogByKey.has(key)) {
      catalogByKey.set(key, skill);
    }
  }

  // Group results by skillId preserving newest first
  const latestResultBySkillId = new Map();
  const bestPassedResultBySkillId = new Map();
  const sortedResults = [...(Array.isArray(results) ? results : [])].sort(
    (a, b) =>
      new Date(b.evaluatedAt || b.createdAt || 0).getTime() -
      new Date(a.evaluatedAt || a.createdAt || 0).getTime()
  );

  for (const res of sortedResults) {
    if (!res?.skillId) continue;
    if (!latestResultBySkillId.has(res.skillId)) {
      latestResultBySkillId.set(res.skillId, res);
    }
    if (res.passed) {
      const currentBest = bestPassedResultBySkillId.get(res.skillId);
      if (!currentBest || Number(res.scorePercent || 0) > Number(currentBest.scorePercent || 0)) {
        bestPassedResultBySkillId.set(res.skillId, res);
      }
    }
  }

  const profileSkills = extractProfileSkillItems(profile);
  const resumeSkills = extractResumeSkillItems(resume);
  const profileSkillKeys = new Set(profileSkills.map((s) => normalizeSkillKey(s.name)).filter(Boolean));
  const resumeSkillKeys = new Set(resumeSkills.map((s) => normalizeSkillKey(s.name)).filter(Boolean));

  const experienceDocs = [
    ...buildExperienceDocs(resume),
    ...(resume ? [] : buildExperienceDocs(profile)),
  ];
  const projectDocs = [
    ...buildProjectDocs(resume),
    ...(resume ? [] : buildProjectDocs(profile)),
  ];

  // If both resume and profile are passed, keep profile experience/projects as fallback context ONLY if resume didn't provide them
  const findSupportingExperience = (skillName) =>
    experienceDocs.filter((doc) => textMentionsSkill(doc.text, skillName)).map((doc) => doc.label);
  const findSupportingProjects = (skillName) =>
    projectDocs.filter((doc) => textMentionsSkill(doc.text, skillName)).map((doc) => doc.label);

  const skillMap = new Map();
  const ensureEntry = (name) => {
    const cleanedName = cleanSkillText(name);
    const key = normalizeSkillKey(cleanedName);
    if (!key) return null;
    if (!skillMap.has(key)) {
      const catSkill = catalogByKey.get(key) || null;
      const categoryName = catSkill
        ? categoryById.get(catSkill.categoryId)?.name || 'Skill'
        : 'Custom';
      skillMap.set(key, {
        key,
        name: catSkill?.name || cleanedName,
        skillId: catSkill?.id || null,
        skillSlug: catSkill?.slug || '',
        categoryName,
        isAssessed: false,
        verificationStatus: 'self_reported',
        isRequired: false,
        bestScorePercent: null,
        latestScorePercent: null,
        proficiencyBand: null,
        attemptsCount: 0,
        passedAt: null,
        lastAttemptAt: null,
        strongTopics: [],
        weakTopics: [],
        recommendationSummary: '',
        supportingProjects: findSupportingProjects(catSkill?.name || cleanedName),
        supportingExperience: findSupportingExperience(catSkill?.name || cleanedName),
        onResume: resumeSkillKeys.has(key),
        onProfile: profileSkillKeys.has(key),
        isSelfReported: false,
        source: null,
        userLevel: '',
        userYears: undefined,
      });
    }
    return skillMap.get(key);
  };

  // 1. Authoritative assessment requirements & results
  for (const req of Array.isArray(requirements) ? requirements : []) {
    const catSkill = catalogById.get(req.skillId) || null;
    const skillName = catSkill?.name || req.skillName || '';
    const entry = ensureEntry(skillName);
    if (!entry) continue;

    const latestResult = latestResultBySkillId.get(req.skillId) || null;
    const bestPassed = bestPassedResultBySkillId.get(req.skillId) || null;
    const isCompleted = req.status === 'completed';

    entry.skillId = req.skillId;
    entry.skillSlug = catSkill?.slug || entry.skillSlug;
    entry.categoryName = categoryById.get(catSkill?.categoryId)?.name || entry.categoryName;
    entry.isRequired = Boolean(req.isRequired);
    entry.attemptsCount = Math.max(entry.attemptsCount, Number(req.attemptsCount || 0));
    entry.source = req.source || entry.source;
    entry.lastAttemptAt =
      req.lastAttemptAt || latestResult?.evaluatedAt || latestResult?.createdAt || req.updatedAt || entry.lastAttemptAt;

    if (isCompleted) {
      entry.isAssessed = true;
      entry.verificationStatus = 'assessed';
      entry.bestScorePercent =
        req.bestScorePercent ?? bestPassed?.scorePercent ?? latestResult?.scorePercent ?? null;
      entry.latestScorePercent =
        req.latestScorePercent ?? latestResult?.scorePercent ?? req.bestScorePercent ?? null;
      entry.proficiencyBand =
        req.bestProficiencyLevel ||
        req.proficiencyBand ||
        bestPassed?.proficiencyLevel ||
        bestPassed?.proficiencyBand ||
        latestResult?.proficiencyLevel ||
        latestResult?.proficiencyBand ||
        null;
      entry.passedAt =
        req.completedAt || req.passedAt || bestPassed?.evaluatedAt || bestPassed?.createdAt || null;
    } else {
      entry.isAssessed = false;
      entry.verificationStatus = req.status === 'failed' ? 'needs_retake' : 'pending_assessment';
      entry.latestScorePercent = req.latestScorePercent ?? latestResult?.scorePercent ?? null;
      entry.bestScorePercent = req.bestScorePercent ?? null;
      entry.proficiencyBand =
        req.latestProficiencyLevel ||
        req.proficiencyBand ||
        latestResult?.proficiencyLevel ||
        latestResult?.proficiencyBand ||
        null;
    }

    const activeResult = bestPassed || latestResult;
    if (activeResult) {
      const topics = splitTopics(
        activeResult.topicBreakdown,
        activeResult.strengths,
        activeResult.improvementAreas || activeResult.weaknesses
      );
      entry.strongTopics = topics.strongTopics;
      entry.weakTopics = topics.weakTopics;
      const recText =
        activeResult.recommendationSummary ||
        (Array.isArray(activeResult.recommendations) ? activeResult.recommendations.join(' ') : '');
      entry.recommendationSummary = cleanSkillText(recText);
    }
  }

  // Fallback: if assessmentResults exists without requirement row
  for (const res of sortedResults) {
    const catSkill = catalogById.get(res.skillId);
    if (!catSkill) continue;
    const entry = ensureEntry(catSkill.name);
    if (!entry || entry.skillId) continue;
    entry.skillId = catSkill.id;
    if (res.passed) {
      entry.isAssessed = true;
      entry.verificationStatus = 'assessed';
      entry.bestScorePercent = res.scorePercent;
      entry.latestScorePercent = res.scorePercent;
      entry.proficiencyBand = res.proficiencyLevel || res.proficiencyBand || null;
      entry.passedAt = res.evaluatedAt || res.createdAt || null;
    }
  }

  // 2. Profile & Resume user-entered skills
  for (const item of profileSkills) {
    const entry = ensureEntry(item.name);
    if (!entry) continue;
    entry.onProfile = true;
    entry.isSelfReported = !entry.isAssessed;
    if (item.level && !entry.userLevel) entry.userLevel = item.level;
    if (item.years !== undefined && entry.userYears === undefined) entry.userYears = item.years;
  }

  for (const item of resumeSkills) {
    const entry = ensureEntry(item.name);
    if (!entry) continue;
    entry.onResume = true;
    if (!entry.isAssessed) entry.isSelfReported = true;
  }

  // 3. Tech stack tags explicitly declared on projects
  for (const proj of projectDocs) {
    for (const tech of proj.techStack) {
      const entry = ensureEntry(tech);
      if (!entry) continue;
      if (!entry.supportingProjects.includes(proj.label)) {
        entry.supportingProjects.push(proj.label);
      }
    }
  }

  // 4. Catalog and common industry skills clearly evidenced inside experience or project descriptions
  const COMMON_EVIDENCE_SKILLS = [
    'Docker', 'Kubernetes', 'PostgreSQL', 'MySQL', 'MongoDB', 'Redis',
    'AWS', 'GCP', 'Azure', 'GraphQL', 'REST APIs', 'CI/CD', 'Linux',
    'Terraform', 'Next.js', 'FastAPI', 'Django', 'Express', 'Tailwind CSS', 'Git',
  ];
  const evidenceCandidateNames = [
    ...(Array.isArray(catalog) ? catalog.map((c) => c.name).filter(Boolean) : []),
    ...COMMON_EVIDENCE_SKILLS,
  ];
  for (const skillName of evidenceCandidateNames) {
    const expSupport = findSupportingExperience(skillName);
    const projSupport = findSupportingProjects(skillName);
    if (expSupport.length > 0 || projSupport.length > 0) {
      const entry = ensureEntry(skillName);
      if (entry) {
        for (const label of expSupport) {
          if (!entry.supportingExperience.includes(label)) entry.supportingExperience.push(label);
        }
        for (const label of projSupport) {
          if (!entry.supportingProjects.includes(label)) entry.supportingProjects.push(label);
        }
      }
    }
  }

  // Finalize classification badges per skill
  const classifiedSkills = Array.from(skillMap.values()).map((entry) => {
    const isProjectSupported = entry.supportingProjects.length > 0;
    const isExperienceSupported = entry.supportingExperience.length > 0;
    const isPendingAssessment = entry.verificationStatus === 'pending_assessment';
    const isFailedAssessment = entry.verificationStatus === 'needs_retake';

    let primaryOrigin = 'self_reported';
    if (entry.isAssessed) primaryOrigin = 'assessed';
    else if (isExperienceSupported) primaryOrigin = 'experience_supported';
    else if (isProjectSupported) primaryOrigin = 'project_supported';
    else if (isPendingAssessment || isFailedAssessment) primaryOrigin = 'pending_assessment';

    const evidenceLabels = [];
    if (entry.isAssessed) {
      const pct = entry.bestScorePercent ?? entry.latestScorePercent;
      const band = entry.proficiencyBand ? ` (${entry.proficiencyBand})` : '';
      evidenceLabels.push(pct !== null ? `Assessed ${pct}%${band}` : 'Assessed');
    } else if (isFailedAssessment) {
      evidenceLabels.push(
        entry.latestScorePercent !== null
          ? `Assessment Retake Needed (${entry.latestScorePercent}%)`
          : 'Assessment Retake Needed'
      );
    } else if (isPendingAssessment) {
      evidenceLabels.push('Assessment Pending');
    }

    if (isExperienceSupported) {
      evidenceLabels.push(`Experience-Supported (${entry.supportingExperience.length})`);
    }
    if (isProjectSupported) {
      evidenceLabels.push(`Project-Supported (${entry.supportingProjects.length})`);
    }
    if (!entry.isAssessed && (entry.onProfile || entry.onResume) && !isPendingAssessment && !isFailedAssessment) {
      evidenceLabels.push('Self-Reported');
    }

    return {
      ...entry,
      isProjectSupported,
      isExperienceSupported,
      isPendingAssessment,
      isFailedAssessment,
      primaryOrigin,
      evidenceLabels,
    };
  });

  const assessed = classifiedSkills
    .filter((s) => s.isAssessed)
    .sort((a, b) => Number(b.bestScorePercent || 0) - Number(a.bestScorePercent || 0));
  const pendingAssessment = classifiedSkills.filter(
    (s) => s.isPendingAssessment || s.isFailedAssessment
  );
  const projectSupported = classifiedSkills.filter((s) => s.isProjectSupported);
  const experienceSupported = classifiedSkills.filter((s) => s.isExperienceSupported);
  const selfReported = classifiedSkills.filter(
    (s) => !s.isAssessed && (s.isSelfReported || s.onProfile || s.onResume)
  );

  return {
    assessed,
    pendingAssessment,
    projectSupported,
    experienceSupported,
    selfReported,
    classifiedSkills,
    summary: {
      totalAssessed: assessed.length,
      totalPendingAssessment: classifiedSkills.filter((s) => s.isPendingAssessment).length,
      totalFailedAssessment: classifiedSkills.filter((s) => s.isFailedAssessment).length,
      totalSelfReported: selfReported.length,
      totalProjectSupported: projectSupported.length,
      totalExperienceSupported: experienceSupported.length,
      totalUniqueSkills: classifiedSkills.length,
      assessedNotYetOnResume: assessed.filter((s) => !s.onResume).map((s) => s.name),
      catalogUnassessedMatches: classifiedSkills
        .filter((s) => !s.isAssessed && s.skillId && (s.onProfile || s.onResume || s.isProjectSupported || s.isExperienceSupported))
        .map((s) => ({ skillId: s.skillId, name: s.name, status: s.verificationStatus })),
    },
    nonFabricationNotice:
      'Assessed skills verify test proficiency only and never imply professional work experience unless separately documented in experience history.',
  };
}
