import { normalizeResumePayload } from '../schemas/resume.schema.js';
import { cleanSkillText, textMentionsSkill } from './skillEvidence.service.js';
import { buildCanonicalAtsReport } from './atsContract.js';

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'by', 'can', 'could',
  'do', 'does', 'for', 'from', 'had', 'has', 'have', 'he', 'her', 'here', 'his',
  'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'may', 'might', 'more', 'most',
  'must', 'my', 'no', 'not', 'of', 'on', 'or', 'our', 'out', 'over', 'per', 'should',
  'so', 'some', 'such', 'than', 'that', 'the', 'their', 'them', 'then', 'there',
  'these', 'they', 'this', 'those', 'through', 'to', 'under', 'up', 'us', 'use',
  'using', 'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who',
  'will', 'with', 'would', 'you', 'your', 'about', 'above', 'across', 'after',
  'all', 'also', 'am', 'among', 'any', 'around', 'because', 'before', 'between',
  'both', 'but', 'each', 'etc', 'even', 'every', 'few', 'get', 'good', 'great',
  'high', 'including', 'job', 'just', 'like', 'looking', 'make', 'many', 'much',
  'need', 'new', 'only', 'other', 'own', 'part', 'plus', 'preferred', 'required',
  'requirements', 'responsibilities', 'role', 'same', 'see', 'several', 'similar',
  'strong', 'team', 'work', 'working', 'year', 'years', 'experience', 'ability',
  'skills', 'knowledge', 'understanding', 'excellent', 'proven', 'well', 'within',
  'without', 'while', 'build', 'building', 'help', 'ensure', 'support', 'join',
  'company', 'candidate', 'position', 'opportunity', 'based', 'full', 'time', 'hybrid',
  'remote', 'minimum', 'bachelor', 'degree', 'related', 'field', 'equivalent',
]);

const KNOWN_MULTIWORD_TERMS = [
  'machine learning', 'deep learning', 'natural language processing', 'data science',
  'data analysis', 'data engineering', 'distributed systems', 'system design',
  'microservices', 'rest api', 'restful apis', 'graphql', 'ci/cd', 'node.js',
  'next.js', 'react.js', 'vue.js', 'angular', 'typescript', 'javascript', 'python',
  'java', 'c++', 'c#', 'golang', 'rust', 'ruby', 'php', 'swift', 'kotlin',
  'postgresql', 'mysql', 'mongodb', 'redis', 'elasticsearch', 'dynamodb', 'supabase',
  'firebase', 'aws', 'amazon web services', 'google cloud', 'gcp', 'azure', 'docker',
  'kubernetes', 'terraform', 'jenkins', 'github actions', 'linux', 'git',
  'tailwind css', 'html5', 'css3', 'unit testing', 'integration testing', 'end-to-end testing',
  'playwright', 'cypress', 'jest', 'vitest', 'agile', 'scrum', 'product management',
  'project management', 'stakeholder management', 'user research', 'ui/ux', 'figma',
  'design systems', 'seo', 'google analytics', 'power bi', 'tableau', 'sql', 'nosql',
  'oauth', 'jwt', 'security', 'performance optimization', 'accessibility', 'wcag',
  'spring boot', 'fastapi', 'scikit-learn', 'pytorch', 'tensorflow',
  'data visualization', 'financial modeling', 'business analysis', 'redis', 'kafka',
];

const ACTION_VERB_REGEX = /^(accelerated|achieved|architected|automated|built|championed|collaborated|created|decreased|delivered|designed|developed|directed|drove|engineered|established|executed|expanded|generated|implemented|improved|increased|initiated|launched|led|managed|mentored|migrated|modernized|optimized|orchestrated|owned|pioneered|reduced|refactored|scaled|shipped|simplified|spearheaded|streamlined|transformed)/i;

const METRIC_REGEX = /(\d+%|\$\s?\d+|₹\s?\d+|\d+\+|\d+x\b|\b\d{2,}\s*(ms|s|sec|mins|hours|days|users|customers|requests|rpm|qps|engineers|teams|clients|projects)\b)/i;

const TWO_COLUMN_TEMPLATES = new Set(['modern', 'royal', 'luxury', 'creative', 'sleek']);

function countWords(text) {
  if (!text || typeof text !== 'string') return 0;
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export function flattenResumeText(resumeData, { includeHidden = false } = {}) {
  const data = normalizeResumePayload(resumeData);
  const hidden = includeHidden ? new Set() : new Set(data.meta?.hiddenSections || []);
  const customSections = (data.customSections || []).filter((s) => !hidden.has(`custom:${s.id}`));
  const parts = [
    data.basics.fullName,
    data.basics.headline,
    data.basics.location,
    hidden.has('summary') ? '' : data.summary.content,
    ...(hidden.has('experience')
      ? []
      : (data.experience || []).flatMap((e) => [
          e.role,
          e.company,
          e.summary,
          ...(e.bullets || []),
          ...(e.achievements || []),
        ])),
    ...(hidden.has('projects')
      ? []
      : (data.projects || []).flatMap((p) => [
          p.name,
          p.role,
          ...(p.techStack || []),
          p.description,
          ...(p.bullets || []),
        ])),
    ...(hidden.has('education')
      ? []
      : (data.education || []).flatMap((ed) => [
          ed.degree,
          ed.fieldOfStudy,
          ed.institution,
          ed.coursework,
          ...(ed.highlights || []),
        ])),
    ...(hidden.has('skills') ? [] : (data.skills || []).flatMap((g) => (g.items?.length ? [g.category, ...(g.items || [])] : []))),
    ...(hidden.has('certifications') ? [] : (data.certifications || []).flatMap((c) => [c.name, c.issuer])),
    ...(hidden.has('achievements')
      ? []
      : (data.achievements || []).flatMap((a) => [a.title, a.issuer, a.description])),
    ...(hidden.has('languages')
      ? []
      : (data.languages || []).map((l) => `${l.language} ${l.proficiency}`)),
    ...customSections.flatMap((s) => [
      s.title,
      ...(s.items || []).flatMap((it) => [it.title, it.subtitle, it.description, ...(it.bullets || [])]),
    ]),
  ];
  return parts.filter(Boolean).join('\n');
}

export function extractJobKeywords(jobDescription) {
  const jd = String(jobDescription || '').trim();
  if (!jd) return [];

  const lower = jd.toLowerCase();
  const found = [];
  const seenLower = new Set();

  for (const term of KNOWN_MULTIWORD_TERMS) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i');
    if (regex.test(lower) && !seenLower.has(term)) {
      seenLower.add(term);
      found.push(term);
    }
  }

  // Also capture capitalized acronyms / tech tokens and frequent domain words from JD
  const tokenFreq = new Map();
  const rawTokens = jd.match(/[A-Za-z][A-Za-z0-9+#./-]{1,28}/g) || [];
  for (const raw of rawTokens) {
    const cleaned = raw.replace(/^[./-]+|[.,;:!?()[\]{}]+$/g, '');
    if (cleaned.length < 2) continue;
    const norm = cleaned.toLowerCase();
    if (STOP_WORDS.has(norm) || seenLower.has(norm)) continue;
    const prev = tokenFreq.get(norm) || { label: cleaned, count: 0 };
    prev.count += 1;
    // Prefer mixed-case or uppercase forms (e.g. React, AWS, PostgreSQL)
    if (/[A-Z]/.test(cleaned) && !/[A-Z]/.test(prev.label)) {
      prev.label = cleaned;
    }
    tokenFreq.set(norm, prev);
  }

  const extra = Array.from(tokenFreq.entries())
    .filter(([, v]) => v.count >= 2 || /^[A-Z0-9+#.]{2,}$/.test(v.label))
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, Math.max(0, 22 - found.length))
    .map(([, v]) => v.label);

  const normalizedKnown = [];
  for (const k of found) {
    // Keep clean display casing
    const mapSpecial = {
      'ci/cd': 'CI/CD',
      'rest api': 'REST API',
      'restful apis': 'RESTful APIs',
      'graphql': 'GraphQL',
      'node.js': 'Node.js',
      'next.js': 'Next.js',
      'react.js': 'React.js',
      'vue.js': 'Vue.js',
      'typescript': 'TypeScript',
      'javascript': 'JavaScript',
      'postgresql': 'PostgreSQL',
      'mysql': 'MySQL',
      'mongodb': 'MongoDB',
      'dynamodb': 'DynamoDB',
      'aws': 'AWS',
      'gcp': 'GCP',
      'sql': 'SQL',
      'nosql': 'NoSQL',
      'oauth': 'OAuth',
      'jwt': 'JWT',
      'ui/ux': 'UI/UX',
      'seo': 'SEO',
      'wcag': 'WCAG',
      'c++': 'C++',
      'c#': 'C#',
      'html5': 'HTML5',
      'css3': 'CSS3',
      'tailwind css': 'Tailwind CSS',
      'github actions': 'GitHub Actions',
      'power bi': 'Power BI',
      'spring boot': 'Spring Boot',
      'fastapi': 'FastAPI',
      'scikit-learn': 'scikit-learn',
      'pytorch': 'PyTorch',
      'tensorflow': 'TensorFlow',
    };
    const key = k.toLowerCase();
    normalizedKnown.push(mapSpecial[key] || k.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()));
  }

  const deduped = [];
  const dedupeSeen = new Set();
  for (const label of [...normalizedKnown, ...extra]) {
    const k = String(label || '').trim().toLowerCase();
    if (!k || dedupeSeen.has(k)) continue;
    dedupeSeen.add(k);
    deduped.push(label);
    if (deduped.length >= 24) break;
  }
  return deduped;
}

export function analyzeResumeDeterministic(resumeData, jobDescription = '', options = {}) {
  const data = normalizeResumePayload(resumeData);
  const fullText = flattenResumeText(data);
  const lowerText = fullText.toLowerCase();
  const hidden = new Set(data.meta?.hiddenSections || []);
  const design = data.meta?.design || {};
  const templateId = design.templateId || 'ats';
  const skillEvidence = options?.skillEvidence || null;

  const sectionIssues = [];
  const formattingIssues = [];
  const improvementSteps = [];
  const missingInformation = [];
  let formattingDeductions = 0;

  // 1. Contact & Header completeness (15 pts)
  let contactPts = 0;
  if (data.basics.fullName) contactPts += 4;
  else {
    sectionIssues.push({ section: 'basics', status: 'missing', message: 'Full name is missing.', fix: 'Add your full name in Basics.' });
    missingInformation.push({ section: 'basics', field: 'fullName', severity: 'high', message: 'Full name missing' });
  }

  if (data.basics.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.basics.email)) contactPts += 4;
  else {
    sectionIssues.push({ section: 'basics', status: 'missing', message: 'Valid email address is missing.', fix: 'Add a professional email address.' });
    missingInformation.push({ section: 'basics', field: 'email', severity: 'high', message: 'Email address missing or invalid' });
  }

  if (data.basics.phone) contactPts += 3;
  else {
    sectionIssues.push({ section: 'basics', status: 'warning', message: 'Phone number is missing.', fix: 'Include a reachable phone number.' });
    missingInformation.push({ section: 'basics', field: 'phone', severity: 'medium', message: 'Phone number missing' });
  }

  if (data.basics.linkedin || data.basics.github || data.basics.website || (data.basics.links || []).length > 0) contactPts += 4;
  else {
    sectionIssues.push({ section: 'basics', status: 'warning', message: 'No LinkedIn, GitHub, or portfolio link provided.', fix: 'Add at least one professional profile URL.' });
    missingInformation.push({ section: 'basics', field: 'links', severity: 'low', message: 'No LinkedIn/GitHub/portfolio URL provided' });
  }

  // 2. Summary (15 pts)
  const summaryWords = countWords(data.summary.content);
  let summaryPts = 0;
  if (hidden.has('summary')) {
    sectionIssues.push({ section: 'summary', status: 'warning', message: 'Summary section is currently hidden.', fix: 'Unhide Summary in the Order tab for recruiter context.' });
  } else if (summaryWords >= 20 && summaryWords <= 110) {
    summaryPts = 15;
  } else if (summaryWords >= 12) {
    summaryPts = 10;
    sectionIssues.push({ section: 'summary', status: 'warning', message: `Summary is ${summaryWords} words (aim for 20–90 words).`, fix: 'Expand slightly with your core domain, years of experience, and impact.' });
  } else if (summaryWords > 0) {
    summaryPts = 5;
    sectionIssues.push({ section: 'summary', status: 'warning', message: 'Professional summary is too brief.', fix: 'Write 2–4 concise sentences summarizing your experience and strengths.' });
  } else {
    sectionIssues.push({ section: 'summary', status: 'missing', message: 'No professional summary provided.', fix: 'Use AI Generate Summary or write a concise 2–4 sentence intro.' });
  }

  if (/\b(I|me|my|mine)\b/.test(data.summary.content || '')) {
    formattingDeductions += 5;
    formattingIssues.push({
      severity: 'low',
      section: 'summary',
      issue: 'First-person pronouns ("I", "my") detected in summary.',
      fix: 'Remove first-person pronouns for standard concise ATS phrasing.',
    });
  }

  // 3. Experience (25 pts for experienced; entry-level weighting shifts to Projects/Education when 0 experience)
  let expPts = 0;
  const expEntries = hidden.has('experience') ? [] : (data.experience || []);
  const allExpBullets = expEntries.flatMap((e) => e.bullets || []).filter(Boolean);
  const allExpText = expEntries.flatMap((e) => [e.summary, ...(e.bullets || []), ...(e.achievements || [])]).filter(Boolean);
  const isEntryLevelMode =
    !hidden.has('experience') &&
    expEntries.length === 0 &&
    ((!hidden.has('projects') && data.projects.length > 0) || (!hidden.has('education') && data.education.length > 0));

  if (hidden.has('experience')) {
    sectionIssues.push({ section: 'experience', status: 'warning', message: 'Experience section is hidden.', fix: 'Unhide Experience in the Order tab.' });
  } else if (expEntries.length > 0) {
    expPts += 9;
    if (allExpBullets.length >= 4) expPts += 6;
    else if (allExpBullets.length >= 1) {
      expPts += 3;
      sectionIssues.push({ section: 'experience', status: 'warning', message: 'Few experience bullet points found.', fix: 'Aim for 3–5 achievement bullets per role.' });
    } else {
      sectionIssues.push({ section: 'experience', status: 'warning', message: 'Work experience entries lack bullet points.', fix: 'Add action-oriented bullet points describing your impact.' });
    }

    const actionBulletCount = allExpBullets.filter((b) => ACTION_VERB_REGEX.test(b.trim())).length;
    if (allExpBullets.length > 0 && actionBulletCount / allExpBullets.length >= 0.5) {
      expPts += 5;
    } else if (allExpBullets.length > 0) {
      expPts += 2;
      formattingIssues.push({
        severity: 'medium',
        section: 'experience',
        issue: 'Many experience bullets do not start with strong action verbs.',
        fix: 'Begin bullets with verbs like Built, Led, Reduced, Architected, or Automated.',
      });
    }

    const metricBullets = allExpText.filter((t) => METRIC_REGEX.test(t)).length;
    if (metricBullets >= 2) expPts += 5;
    else if (metricBullets === 1) expPts += 3;
    else {
      sectionIssues.push({ section: 'experience', status: 'warning', message: 'No quantifiable metrics detected in experience.', fix: 'Add measurable outcomes (%, $, time saved, scale) where true.' });
    }

    const missingDates = expEntries.some((e) => !e.startDate && !e.endDate && !e.current);
    if (missingDates) {
      formattingDeductions += 8;
      missingInformation.push({ section: 'experience', field: 'dates', severity: 'medium', message: 'One or more work experience entries lack start/end dates' });
      formattingIssues.push({
        severity: 'medium',
        section: 'experience',
        issue: 'One or more experience entries are missing dates.',
        fix: 'Add start and end dates (or mark Current) so ATS timelines parse accurately.',
      });
    }
  } else {
    missingInformation.push({ section: 'experience', field: 'entries', severity: isEntryLevelMode ? 'low' : 'high', message: 'No work experience entries listed' });
    sectionIssues.push({
      section: 'experience',
      status: isEntryLevelMode ? 'warning' : 'missing',
      message: isEntryLevelMode
        ? 'No formal work experience listed; Projects and Education weighted for entry-level readiness.'
        : 'No work experience entries listed.',
      fix: 'Add full-time roles, internships, or relevant freelance experience when available.',
    });
  }

  // 4. Projects (15 pts standard, up to 30 pts in entry-level mode)
  const visibleProjects = hidden.has('projects') ? [] : (data.projects || []);
  const projBullets = visibleProjects.flatMap((p) => p.bullets || []).filter(Boolean);
  const projText = visibleProjects.flatMap((p) => [p.description, ...(p.bullets || [])]).filter(Boolean);
  let projPts = 0;
  if (!hidden.has('projects')) {
    if (visibleProjects.length >= 2) projPts = 15;
    else if (visibleProjects.length === 1) projPts = 9;
    else {
      missingInformation.push({ section: 'projects', field: 'entries', severity: 'medium', message: 'No practical projects documented' });
      sectionIssues.push({ section: 'projects', status: 'warning', message: 'No projects listed.', fix: 'Add 1–3 relevant projects with tech stack and outcomes.' });
    }
    if (isEntryLevelMode && visibleProjects.length > 0) {
      if (projBullets.length >= 2 || projText.length >= 2) projPts += 7;
      else if (projBullets.length >= 1 || projText.length >= 1) projPts += 4;
      if (visibleProjects.some((p) => (p.techStack || []).length >= 2)) projPts += 4;
      if (projText.some((t) => METRIC_REGEX.test(t))) projPts += 4;
      projPts = Math.min(30, projPts);
    }
  }

  // 5. Education (10 pts standard, up to 15 pts in entry-level mode)
  const visibleEducation = hidden.has('education') ? [] : (data.education || []);
  let eduPts = 0;
  if (!hidden.has('education') && visibleEducation.length > 0) {
    eduPts = 10;
    if (isEntryLevelMode) {
      const hasDetails = visibleEducation.some((ed) => ed.coursework || ed.gradeValue || (ed.highlights || []).length > 0);
      if (hasDetails) eduPts += 5;
    }
    const missingEduDates = visibleEducation.some((ed) => !ed.startDate && !ed.endDate && !ed.current);
    if (missingEduDates) {
      formattingDeductions += 4;
      missingInformation.push({ section: 'education', field: 'dates', severity: 'low', message: 'Education entry missing graduation or attendance dates' });
    }
  } else if (hidden.has('education')) {
    sectionIssues.push({ section: 'education', status: 'warning', message: 'Education section is hidden.', fix: 'Unhide Education if applying to roles requiring degree verification.' });
  } else {
    missingInformation.push({ section: 'education', field: 'entries', severity: 'medium', message: 'No education entries added' });
    sectionIssues.push({ section: 'education', status: 'missing', message: 'No education entries added.', fix: 'Add your degree, institution, and graduation year.' });
  }

  // 6. Skills (15 pts)
  const allListedSkills = hidden.has('skills') ? [] : (data.skills || []).flatMap((g) => g.items || []).filter(Boolean);
  const totalSkills = allListedSkills.length;
  let skillsPts = 0;
  if (hidden.has('skills')) {
    sectionIssues.push({ section: 'skills', status: 'warning', message: 'Skills section is hidden.', fix: 'Unhide Skills—ATS keyword scanners rely heavily on dedicated Skills sections.' });
  } else if (totalSkills >= 10) skillsPts = 15;
  else if (totalSkills >= 5) skillsPts = 10;
  else if (totalSkills >= 1) skillsPts = 5;
  else {
    missingInformation.push({ section: 'skills', field: 'items', severity: 'high', message: 'No skills listed in Skills section' });
    sectionIssues.push({ section: 'skills', status: 'missing', message: 'No skills listed.', fix: 'Add core technical, tool, and domain skills.' });
  }

  const hasExtras =
    (!hidden.has('certifications') && (data.certifications || []).length > 0) ||
    (!hidden.has('achievements') && (data.achievements || []).length > 0);
  const extrasPts = hasExtras ? (isEntryLevelMode ? 10 : 5) : 0;

  // Formatting & Readability diagnostics
  let readabilityDeductions = 0;
  const longBullets = allExpBullets.filter((b) => countWords(b) > 42);
  if (longBullets.length > 0) {
    readabilityDeductions += 8;
    formattingDeductions += 10;
    formattingIssues.push({
      severity: 'medium',
      section: 'experience',
      issue: `${longBullets.length} bullet point(s) exceed 42 words and may look dense.`,
      fix: 'Trim long bullets to 1–2 crisp lines (12–30 words) focused on action and outcome.',
    });
  }

  const shortBullets = allExpBullets.filter((b) => countWords(b) < 5);
  if (shortBullets.length > 0) {
    readabilityDeductions += 5;
    formattingDeductions += 6;
    formattingIssues.push({
      severity: 'low',
      section: 'experience',
      issue: `${shortBullets.length} bullet point(s) are under 5 words and lack context.`,
      fix: 'Expand short bullets to describe what you built, how, and the result.',
    });
  }

  if (design.fontSizePt && (design.fontSizePt < 9 || design.fontSizePt > 12.5)) {
    readabilityDeductions += 5;
    formattingDeductions += 8;
    formattingIssues.push({
      severity: 'low',
      section: 'design',
      issue: `Base font size (${design.fontSizePt}pt) is outside the optimal 9.5pt–12pt resume range.`,
      fix: 'Set font size between 9.5pt and 11.5pt for clean readability and page fit.',
    });
  }

  if (design.lineHeight && design.lineHeight < 1.25) {
    readabilityDeductions += 4;
    formattingDeductions += 6;
    formattingIssues.push({
      severity: 'low',
      section: 'design',
      issue: `Line height (${design.lineHeight}) is tight and may reduce skimmability.`,
      fix: 'Increase line height to 1.35–1.55 in the Design tab.',
    });
  }

  if (TWO_COLUMN_TEMPLATES.has(templateId)) {
    formattingDeductions += 8;
    formattingIssues.push({
      severity: 'low',
      section: 'design',
      issue: `Template "${templateId}" uses a two-column layout.`,
      fix: 'Most modern ATS parse our selectable-text PDFs fine, but for strict legacy ATS portals consider "ats", "corporate", or "minimal".',
    });
  }

  if (data.basics.showPhoto && templateId !== 'ats') {
    formattingDeductions += 6;
    formattingIssues.push({
      severity: 'low',
      section: 'basics',
      issue: 'Profile photo visibility is enabled.',
      fix: 'For US/UK/ATS-first applications, disabling photos avoids bias filters and parser clutter.',
    });
  }

  const totalWords = countWords(fullText);
  const effectiveBullets = allExpBullets.length > 0 ? allExpBullets : projBullets;
  const effectiveImpactText = allExpText.length > 0 ? allExpText : projText;
  const totalBulletsCount = effectiveBullets.length;
  const avgBulletWords = totalBulletsCount
    ? Math.round(effectiveBullets.reduce((sum, b) => sum + countWords(b), 0) / totalBulletsCount)
    : 0;
  const actionVerbBulletsCount = effectiveBullets.filter((b) => ACTION_VERB_REGEX.test(b.trim())).length;
  const quantifiedBulletsCount = effectiveImpactText.filter((t) => METRIC_REGEX.test(t)).length;
  const quantifiedRatioPercent = effectiveImpactText.length
    ? Math.round((quantifiedBulletsCount / effectiveImpactText.length) * 100)
    : 0;

  const structureScore = Math.min(
    100,
    Math.max(0, contactPts + summaryPts + expPts + projPts + eduPts + skillsPts + extrasPts)
  );
  const sectionCompletenessScore = Math.round(
    (([
      Boolean(data.basics.fullName && data.basics.email),
      summaryWords >= 12 && !hidden.has('summary'),
      (expEntries.length > 0 && !hidden.has('experience')) || isEntryLevelMode,
      visibleEducation.length > 0 && !hidden.has('education'),
      totalSkills >= 3 && !hidden.has('skills'),
      visibleProjects.length > 0 && !hidden.has('projects'),
    ].filter(Boolean).length) /
      6) *
      100
  );
  const formattingScore = totalWords === 0 ? 0 : Math.min(100, Math.max(30, 100 - formattingDeductions));
  const readabilityScore =
    totalWords === 0
      ? 0
      : Math.min(100, Math.max(25, structureScore - readabilityDeductions + (summaryWords >= 20 && !hidden.has('summary') ? 5 : 0)));

  // Contextual skill backing ratio when no JD is supplied
  const expAndProjText = [
    ...allExpText,
    ...(hidden.has('projects')
      ? []
      : visibleProjects.flatMap((p) => [p.name, p.description, ...(p.techStack || []), ...(p.bullets || [])])),
  ]
    .filter(Boolean)
    .join(' ');
  const backedSkillsCount = allListedSkills.filter((skill) => textMentionsSkill(expAndProjText, skill)).length;
  const selfKeywordRelevance =
    totalSkills > 0 ? Math.min(100, Math.round((backedSkillsCount / totalSkills) * 75 + (totalSkills >= 5 ? 25 : totalSkills * 5))) : 0;

  // Job Description keyword & evidence matching
  const jdKeywords = extractJobKeywords(jobDescription);
  const matchedKeywords = [];
  const missingKeywords = [];
  for (const kw of jdKeywords) {
    if (textMentionsSkill(fullText, kw) || textMentionsSkill(lowerText, kw)) {
      matchedKeywords.push(kw);
    } else {
      missingKeywords.push(kw);
    }
  }

  const keywordMatchScore =
    jdKeywords.length > 0 ? Math.round((matchedKeywords.length / jdKeywords.length) * 100) : null;
  const keywordRelevanceScore = keywordMatchScore !== null ? keywordMatchScore : selfKeywordRelevance;

  // Relevant experience & projects matching JD keywords
  const matchTermsForDoc = (docText = '') => {
    const terms = [];
    for (const kw of jdKeywords) {
      if (textMentionsSkill(docText, kw)) terms.push(kw);
    }
    return terms;
  };

  const relevantProjects =
    jdKeywords.length > 0
      ? visibleProjects
          .map((proj) => {
            const docText = [proj.name, proj.role, proj.description, ...(proj.techStack || []), ...(proj.bullets || [])]
              .filter(Boolean)
              .join(' ');
            const matchedTerms = matchTermsForDoc(docText);
            return {
              id: proj.id,
              name: cleanSkillText(proj.name) || 'Untitled Project',
              matchedTerms,
              relevanceScore: Math.round((matchedTerms.length / Math.max(1, jdKeywords.length)) * 100),
              reason:
                matchedTerms.length > 0
                  ? `Demonstrates ${matchedTerms.slice(0, 5).join(', ')}`
                  : '',
            };
          })
          .filter((p) => p.matchedTerms.length > 0)
          .sort((a, b) => b.matchedTerms.length - a.matchedTerms.length)
      : [];

  const relevantExperience =
    jdKeywords.length > 0
      ? expEntries
          .map((exp) => {
            const docText = [exp.role, exp.company, exp.summary, ...(exp.bullets || []), ...(exp.achievements || [])]
              .filter(Boolean)
              .join(' ');
            const matchedTerms = matchTermsForDoc(docText);
            return {
              id: exp.id,
              role: cleanSkillText(exp.role) || 'Role',
              company: cleanSkillText(exp.company) || '',
              matchedTerms,
              relevanceScore: Math.round((matchedTerms.length / Math.max(1, jdKeywords.length)) * 100),
              reason:
                matchedTerms.length > 0
                  ? `Aligns on ${matchedTerms.slice(0, 5).join(', ')}`
                  : '',
            };
          })
          .filter((e) => e.matchedTerms.length > 0)
          .sort((a, b) => b.matchedTerms.length - a.matchedTerms.length)
      : [];

  const assessedSkillsList = Array.isArray(skillEvidence?.assessed) ? skillEvidence.assessed : [];
  const assessedNotOnResumeMatches = missingKeywords
    .map((kw) => {
      const match = assessedSkillsList.find((s) => textMentionsSkill(s.name, kw) || textMentionsSkill(kw, s.name));
      return match
        ? {
            keyword: kw,
            skillName: match.name,
            scorePercent: match.bestScorePercent,
            proficiencyBand: match.proficiencyBand,
          }
        : null;
    })
    .filter(Boolean);

  const keywordCoverage = {
    matchedCount: matchedKeywords.length,
    totalCount: jdKeywords.length,
    percent: keywordMatchScore ?? keywordRelevanceScore,
  };

  const overallScore =
    keywordMatchScore !== null
      ? Math.round(structureScore * 0.45 + readabilityScore * 0.2 + keywordMatchScore * 0.35)
      : Math.round(structureScore * 0.65 + readabilityScore * 0.35);

  if (missingKeywords.length > 0) {
    improvementSteps.push({
      priority: 'high',
      title: `Address ${missingKeywords.length} missing job keyword(s)`,
      reason: 'ATS filters rank resumes higher when required terminology from the job posting appears naturally in skills and experience.',
      action: `Add truthful mentions of relevant keywords you actually possess: ${missingKeywords.slice(0, 6).join(', ')}.`,
    });
  }

  for (const issue of sectionIssues.filter((s) => s.status === 'missing').slice(0, 3)) {
    improvementSteps.push({
      priority: 'high',
      title: issue.message,
      reason: 'Missing core sections significantly reduce ATS completeness and recruiter confidence.',
      action: issue.fix,
    });
  }

  for (const fmt of formattingIssues.filter((f) => f.severity !== 'low').slice(0, 3)) {
    improvementSteps.push({
      priority: 'medium',
      title: fmt.issue,
      reason: 'Clear, scannable formatting helps both automated parsers and hiring managers.',
      action: fmt.fix,
    });
  }

  const scoreExplanation =
    keywordMatchScore !== null
      ? `Estimated score combines Structure & Completeness (${structureScore}%, weight 45%), Readability (${readabilityScore}%, weight 20%), and Job Keyword Match (${keywordMatchScore}% — ${matchedKeywords.length}/${jdKeywords.length} JD keywords found, weight 35%).${isEntryLevelMode ? ' Entry-level weighting applied (Projects & Education emphasized).' : ''}`
      : `Estimated score combines Structure & Completeness (${structureScore}%, weight 65%) and Readability & Formatting (${readabilityScore}%, weight 35%).${isEntryLevelMode ? ' Entry-level weighting applied (Projects & Education emphasized).' : ''} Paste a target job description to include keyword-match scoring.`;

  const criteriaBreakdown = [
    {
      id: 'structure',
      label: 'Resume Structure',
      score: structureScore,
      maxScore: 100,
      weightPercent: keywordMatchScore !== null ? 45 : 65,
      explanation: isEntryLevelMode
        ? `Contact (${contactPts}/15), Summary (${summaryPts}/15), Projects (${projPts}/30), Education (${eduPts}/15), Skills (${skillsPts}/15), Extras (${extrasPts}/10).`
        : `Contact (${contactPts}/15), Summary (${summaryPts}/15), Experience (${expPts}/25), Projects (${projPts}/15), Education (${eduPts}/10), Skills (${skillsPts}/15), Extras (${extrasPts}/5).`,
    },
    {
      id: 'completeness',
      label: 'Section Completeness',
      score: sectionCompletenessScore,
      maxScore: 100,
      explanation: `${missingInformation.length === 0 ? 'All core resume sections present.' : `${missingInformation.length} item(s) missing or incomplete.`}`,
    },
    {
      id: 'keywords',
      label: keywordMatchScore !== null ? 'JD Keyword Coverage' : 'Keyword & Skill Backing',
      score: keywordRelevanceScore,
      maxScore: 100,
      weightPercent: keywordMatchScore !== null ? 35 : 0,
      explanation:
        keywordMatchScore !== null
          ? `${matchedKeywords.length}/${jdKeywords.length} extracted JD keywords appear in your resume.`
          : `${backedSkillsCount}/${totalSkills} listed skill(s) appear inside experience or project descriptions.`,
    },
    {
      id: 'formatting',
      label: 'Formatting Compatibility',
      score: formattingScore,
      maxScore: 100,
      explanation: `${formattingIssues.length === 0 ? 'Clean ATS-friendly layout, typography, and bullet formatting.' : `${formattingIssues.length} formatting check(s) flagged.`}`,
    },
    {
      id: 'readability',
      label: 'Readability & Impact',
      score: readabilityScore,
      maxScore: 100,
      weightPercent: keywordMatchScore !== null ? 20 : 35,
      explanation: `${actionVerbBulletsCount}/${totalBulletsCount || 0} action-verb bullets, ${quantifiedBulletsCount} quantified bullet(s), avg ${avgBulletWords || 0} words/bullet.`,
    },
  ];

  const disclaimer =
    'Scores and matching feedback are calculated transparently from your resume content and extracted keywords. They do not guarantee interviews, employment, or passage through third-party ATS systems.';

  return buildCanonicalAtsReport(
    {
      atsScore: overallScore,
      structureScore,
      sectionCompletenessScore,
      formattingScore,
      readabilityScore,
      keywordRelevanceScore,
      keywordMatchScore,
      scoreExplanation,
      matchedKeywords,
      missingKeywords,
      assessedNotOnResumeMatches,
      relevantProjects,
      relevantExperience,
      keywordCoverage,
      missingInformation,
      formattingIssues,
      sectionIssues,
      suggestions: improvementSteps,
      criteriaBreakdown,
      readabilityMetrics: {
        totalWords,
        totalBulletsCount,
        avgBulletWords,
        actionVerbBulletsCount,
        quantifiedBulletsCount,
        quantifiedRatioPercent,
        backedSkillsCount,
        totalListedSkills: totalSkills,
      },
      breakdown: {
        contact: { score: contactPts, max: 15 },
        summary: { score: summaryPts, max: 15 },
        experience: { score: expPts, max: isEntryLevelMode ? 0 : 25 },
        projects: { score: projPts, max: isEntryLevelMode ? 30 : 15 },
        education: { score: eduPts, max: isEntryLevelMode ? 15 : 10 },
        skills: { score: skillsPts, max: 15 },
        extras: { score: extrasPts, max: isEntryLevelMode ? 10 : 5 },
      },
      disclaimer,
    },
    { source: 'deterministic' }
  );
}

export default {
  flattenResumeText,
  extractJobKeywords,
  analyzeResumeDeterministic,
};
