import { v4 as uuidv4 } from 'uuid';
import { normalizeResumePayload } from '../schemas/resume.schema.js';
import {
  analyzeResumeDeterministic,
  extractJobKeywords,
  flattenResumeText,
} from './atsAnalyzer.service.js';
import { textMentionsSkill, cleanSkillText } from './skillEvidence.service.js';
import { industryKeywords } from './prompt.service.js';

const REQUIREMENT_LINE_REGEX =
  /(required|must have|minimum|experience with|proficiency in|proficient in|familiarity with|strong background|years of|bachelor|master|knowledge of|expertise in)/i;

const WEAK_LEAD_REPLACEMENTS = [
  [/^was responsible for\s+/i, 'Led '],
  [/^responsible for\s+/i, 'Directed '],
  [/^worked on\s+/i, 'Developed '],
  [/^helped with\s+/i, 'Collaborated on '],
  [/^helped to\s+/i, 'Supported '],
  [/^helped\s+/i, 'Contributed to '],
  [/^assisted with\s+/i, 'Supported '],
  [/^assisted in\s+/i, 'Supported '],
  [/^did\s+/i, 'Executed '],
  [/^made\s+/i, 'Built '],
  [/^used\s+/i, 'Leveraged '],
  [/^handled\s+/i, 'Managed '],
  [/^worked with\s+/i, 'Partnered with '],
];

const FILLER_PHRASES = [
  [/\bin order to\b/gi, 'to'],
  [/\bon a daily basis\b/gi, 'daily'],
  [/\bfor the purpose of\b/gi, 'for'],
  [/\bdue to the fact that\b/gi, 'because'],
  [/\bwith the help of\b/gi, 'using'],
  [/\bsuccessfully\s+/gi, ''],
  [/\beffectively\s+/gi, ''],
  [/\bvarious\s+/gi, 'multiple '],
];

const STRONG_VERB_START_RE =
  /^(accelerated|achieved|architected|automated|built|championed|collaborated|contributed|created|decreased|delivered|designed|developed|directed|drove|engineered|established|executed|expanded|generated|implemented|improved|increased|initiated|launched|led|leveraged|managed|mentored|migrated|modernized|optimized|orchestrated|owned|partnered|pioneered|reduced|refactored|scaled|shipped|simplified|spearheaded|streamlined|supported|transformed)\b/i;

function extractRequirements(jd = '') {
  const lines = String(jd || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^[•\-*\d.)\s]+/, '').trim())
    .filter((l) => l.length >= 12 && l.length <= 240);
  const reqs = lines.filter((l) => REQUIREMENT_LINE_REGEX.test(l));
  return Array.from(new Set(reqs.length > 0 ? reqs : lines)).slice(0, 8);
}

function cleanLine(text = '') {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
}

function capitalizeFirst(str = '') {
  if (!str) return '';
  return str.charAt(0).toUpperCase() + str.slice(1);
}

function stripFirstPersonPronouns(text = '') {
  return String(text || '')
    .replace(/\bI am\b/gi, '')
    .replace(/\bI have\b/gi, 'Experienced with')
    .replace(/\bI\b/g, '')
    .replace(/\bmy\b/gi, 'the')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function generateSummaryDeterministic(userProfile = {}) {
  const role = cleanLine(
    userProfile.targetRole ||
      userProfile.primaryTargetRole ||
      userProfile.headline ||
      userProfile.profession ||
      ''
  );
  const exp = Array.isArray(userProfile.experience) ? userProfile.experience.filter((e) => e?.role || e?.company) : [];
  const projects = Array.isArray(userProfile.projects) ? userProfile.projects.filter((p) => p?.name) : [];
  const edu = Array.isArray(userProfile.education) ? userProfile.education.filter((e) => e?.degree || e?.institution) : [];
  const skills = Array.isArray(userProfile.skills)
    ? userProfile.skills
        .flatMap((g) => (typeof g === 'string' ? [g] : Array.isArray(g?.items) ? g.items : []))
        .filter(Boolean)
    : [];
  const uniqueSkills = Array.from(new Set(skills)).slice(0, 6);
  const assessed = Array.isArray(userProfile.assessedSkills)
    ? userProfile.assessedSkills.map((s) => s?.name).filter(Boolean).slice(0, 4)
    : [];

  const sentences = [];
  if (exp.length > 0) {
    const latest = exp[0];
    const roleLabel = role || latest.role || 'Professional';
    const companyText = latest.company ? ` with experience at ${latest.company}` : '';
    sentences.push(
      `${capitalizeFirst(roleLabel)}${companyText}${uniqueSkills.length ? ` specializing in ${uniqueSkills.slice(0, 4).join(', ')}` : ''}.`
    );
    const topBullet = exp.flatMap((e) => e.bullets || []).find((b) => b && b.trim().length > 12);
    if (topBullet) {
      const cleaned = cleanLine(topBullet.replace(/\.+$/, ''));
      sentences.push(`${capitalizeFirst(cleaned)}.`);
    }
  } else if (projects.length > 0 || edu.length > 0) {
    const degree = edu[0]?.degree ? `${edu[0].degree}${edu[0].fieldOfStudy ? ` in ${edu[0].fieldOfStudy}` : ''}` : '';
    const lead = role || (degree ? `${degree} graduate` : 'Entry-level candidate');
    const skillsClause = uniqueSkills.length ? ` skilled in ${uniqueSkills.slice(0, 5).join(', ')}` : '';
    sentences.push(`${capitalizeFirst(lead)}${skillsClause}.`);
    if (projects.length > 0) {
      const projNames = projects.slice(0, 2).map((p) => p.name).join(' and ');
      sentences.push(`Built hands-on projects including ${projNames} focused on clean execution and reliable delivery.`);
    }
  } else {
    const lead = role || 'Motivated candidate';
    const skillsClause = uniqueSkills.length ? ` with foundational skills in ${uniqueSkills.slice(0, 5).join(', ')}` : '';
    sentences.push(`${capitalizeFirst(lead)}${skillsClause}.`);
  }

  if (assessed.length > 0) {
    sentences.push(`Demonstrated verified assessment proficiency in ${assessed.join(', ')}.`);
  } else if (uniqueSkills.length > 4 && sentences.length < 3) {
    sentences.push(`Core toolkit includes ${uniqueSkills.slice(0, 6).join(', ')}.`);
  }

  const summary = sentences.join(' ').trim();
  return {
    content: summary,
    rationale:
      'Composed deterministically using only your entered roles, projects, education, and skills (zero fabricated experience or metrics).',
    mode: 'deterministic',
    model: 'deterministic-engine-v1',
    usage: { promptTokens: 0, completionTokens: 0 },
    limitation: 'Generated via rule-based structuring because no external LLM is configured. Edit phrasing to match your voice.',
  };
}

export function improveContentDeterministic(content, section = 'other', context = {}, { mode = 'rewrite' } = {}) {
  const raw = String(content || '').trim();
  const isLineList = section === 'experience' || section === 'projects' || raw.includes('\n');
  const lines = isLineList
    ? raw.split(/\r?\n/).map((l) => l.replace(/^[•\-*]\s*/, '').trim()).filter(Boolean)
    : [raw];

  const changes = [];
  let tightenedCount = 0;
  let upgradedVerbCount = 0;
  let fixedPronounCount = 0;
  let punctuationFixes = 0;

  const transformed = lines.map((line) => {
    let next = cleanLine(line);
    if (next !== line) punctuationFixes += 1;

    if (section === 'summary' || mode === 'grammar' || mode === 'rewrite') {
      const noPronoun = stripFirstPersonPronouns(next);
      if (noPronoun !== next && section !== 'other') {
        next = noPronoun;
        fixedPronounCount += 1;
      }
    }

    if (mode === 'concise' || mode === 'rewrite' || mode === 'impact') {
      for (const [pattern, repl] of FILLER_PHRASES) {
        const updated = next.replace(pattern, repl);
        if (updated !== next) {
          next = cleanLine(updated);
          tightenedCount += 1;
        }
      }
    }

    if ((mode === 'impact' || mode === 'rewrite') && (section === 'experience' || section === 'projects' || isLineList)) {
      let replaced = false;
      for (const [pattern, repl] of WEAK_LEAD_REPLACEMENTS) {
        if (pattern.test(next)) {
          next = next.replace(pattern, repl);
          upgradedVerbCount += 1;
          replaced = true;
          break;
        }
      }
      if (!replaced && !STRONG_VERB_START_RE.test(next) && next.length > 8) {
        next = capitalizeFirst(next);
      }
    } else {
      next = capitalizeFirst(next);
    }

    // Ensure clean terminal punctuation for prose/bullets
    if (next && !/[.!?]$/.test(next) && section !== 'skills') {
      next = `${next}.`;
    }
    return next;
  });

  if (punctuationFixes > 0) changes.push(`Normalized spacing and punctuation across ${punctuationFixes} line(s).`);
  if (fixedPronounCount > 0) changes.push('Removed first-person pronouns for standard ATS style.');
  if (tightenedCount > 0) changes.push(`Tightened ${tightenedCount} verbose filler phrase(s) for scannability.`);
  if (upgradedVerbCount > 0) changes.push(`Upgraded ${upgradedVerbCount} weak opening phrase(s) to stronger action verbs.`);
  if (mode === 'impact' && !/\d+%|\$\d+|₹\d+|\d+\+/.test(raw)) {
    changes.push('No metrics detected — add your verified numbers (e.g., [X%], [N users], [T hrs saved]) where accurate.');
  }
  if (changes.length === 0) {
    changes.push('Standardized capitalization, punctuation, and clean bullet formatting without altering your facts.');
  }

  return {
    content: transformed.join('\n'),
    explanation:
      'Refined deterministically using rule-based grammar, filler reduction, and action-verb normalization. All facts remain unchanged.',
    changes,
    mode: 'deterministic',
    model: 'deterministic-engine-v1',
    usage: { promptTokens: 0, completionTokens: 0 },
    limitation: 'Rule-based text refinement active (no external LLM configured). For deep creative paraphrasing, review and customize manually.',
  };
}

export function suggestSkillsDeterministic(
  resumeData,
  { targetRole = '', jobDescription = '', skillEvidence = null } = {}
) {
  const normalized = normalizeResumePayload(resumeData);
  const existingSkills = normalized.skills.flatMap((g) => g.items || []).filter(Boolean);
  const existingLower = new Set(existingSkills.map((s) => s.toLowerCase()));

  const groups = [];

  // 1. Assessed skills not yet listed
  const assessedMatches = (skillEvidence?.assessed || [])
    .filter((s) => s?.name && !existingLower.has(s.name.toLowerCase()))
    .slice(0, 10)
    .map((s) => ({
      name: s.name,
      reason: `Verified via Skill Assessment (${s.bestScorePercent ?? 'passed'}% — quiz proficiency only).`,
    }));
  if (assessedMatches.length > 0) {
    groups.push({ category: 'Verified via Assessments', skills: assessedMatches });
  }

  // 2. Evidenced in Experience & Projects
  const evidenced = [
    ...(skillEvidence?.experienceSupported || []).map((s) => ({ name: s.name, source: 'Work Experience' })),
    ...(skillEvidence?.projectSupported || []).map((s) => ({ name: s.name, source: 'Projects' })),
  ].filter((s) => s?.name && !existingLower.has(s.name.toLowerCase()));

  const dedupEvidenced = [];
  const seenEv = new Set(assessedMatches.map((m) => m.name.toLowerCase()));
  for (const item of evidenced) {
    const k = item.name.toLowerCase();
    if (!seenEv.has(k)) {
      seenEv.add(k);
      dedupEvidenced.push({ name: item.name, reason: `Mentioned in your ${item.source} entries.` });
    }
  }
  if (dedupEvidenced.length > 0) {
    groups.push({ category: 'Evidenced in Experience & Projects', skills: dedupEvidenced.slice(0, 10) });
  }

  // 3. JD Keywords or Role Taxonomy
  const jdKeywords = extractJobKeywords(jobDescription)
    .filter((kw) => !existingLower.has(kw.toLowerCase()) && !seenEv.has(kw.toLowerCase()))
    .slice(0, 10);

  if (jdKeywords.length > 0) {
    groups.push({
      category: 'Requested in Job Description (Confirm Proficiency)',
      skills: jdKeywords.map((kw) => ({
        name: kw,
        reason: 'Appears in target job description — add only if you genuinely have experience with it.',
      })),
    });
  } else if (groups.length === 0) {
    const roleLower = String(targetRole || normalized.meta?.targetRole || normalized.basics?.headline || '').toLowerCase();
    let roleKey = 'default';
    if (/data|ml|ai|machine learning|scientist/.test(roleLower)) roleKey = 'data-scientist';
    else if (/product|pm/.test(roleLower)) roleKey = 'product-manager';
    else if (/design|ux|ui/.test(roleLower)) roleKey = 'designer';
    else if (/market|seo|growth/.test(roleLower)) roleKey = 'marketing';
    else if (/engineer|developer|software|backend|frontend|full|devops/.test(roleLower)) roleKey = 'software-engineer';

    const candidates = (industryKeywords[roleKey] || industryKeywords.default)
      .filter((k) => !existingLower.has(k.toLowerCase()))
      .slice(0, 8);
    groups.push({
      category: 'Role-Aligned Candidates (Confirm Only If Known)',
      skills: candidates.map((name) => ({
        name,
        reason: 'Commonly expected for this role track — select only skills you can demonstrate.',
      })),
    });
  }

  return {
    groups,
    note: 'Generated deterministically from your skill assessments, resume text, and job keywords. Only add skills you genuinely know.',
    mode: 'deterministic',
    model: 'deterministic-engine-v1',
    usage: { promptTokens: 0, completionTokens: 0 },
    limitation: 'Deterministic skill extraction active (no external LLM configured).',
  };
}

export function tailorResumeDeterministic(
  resumeData,
  jobDescription,
  { targetRole = '', skillEvidence = null } = {}
) {
  const normalized = normalizeResumePayload(resumeData);
  const baseline = analyzeResumeDeterministic(normalized, jobDescription, { skillEvidence, targetRole });
  const requirements = extractRequirements(jobDescription);
  const jdKeywords = extractJobKeywords(jobDescription);

  const detectedTitle =
    cleanLine(targetRole) ||
    cleanLine(normalized.meta?.targetRole) ||
    cleanLine(normalized.basics?.headline) ||
    'Target Role';

  const seniorityMatch = String(jobDescription || '').match(/\b(senior|lead|staff|principal|junior|entry[- ]level|mid[- ]level|intern)\b/i);
  const seniority = seniorityMatch ? capitalizeFirst(seniorityMatch[1]) : 'Not specified';

  const suggestedChanges = [];

  // 1. Summary tailoring suggestion if summary is missing or misses top matched/target keywords
  const currentSummary = normalized.summary?.content || '';
  if (!currentSummary) {
    const gen = generateSummaryDeterministic({
      ...normalized,
      targetRole: detectedTitle,
      assessedSkills: skillEvidence?.assessed || [],
    });
    suggestedChanges.push({
      id: 'det-summary-create',
      targetSection: 'summary',
      targetIndex: null,
      label: 'Create role-aligned professional summary',
      originalText: '',
      suggestedText: gen.content,
      reason: `Adds an ATS-ready summary aligned with ${detectedTitle} using only your existing background.`,
    });
  } else if (baseline.matchedKeywords.length > 0) {
    const unmentionedMatched = baseline.matchedKeywords.filter((kw) => !textMentionsSkill(currentSummary, kw)).slice(0, 4);
    if (unmentionedMatched.length > 0) {
      suggestedChanges.push({
        id: 'det-summary-keywords',
        targetSection: 'summary',
        targetIndex: null,
        label: 'Highlight verified JD strengths in Summary',
        originalText: currentSummary,
        suggestedText: `${currentSummary.replace(/\.+$/, '')}. Core strengths include ${unmentionedMatched.join(', ')}.`,
        reason: 'Surfaces verified keywords from your resume right at the top for fast recruiter and ATS scanning.',
      });
    }
  }

  // 2. Experience bullet verb/conciseness refinement
  (normalized.experience || []).slice(0, 3).forEach((exp, idx) => {
    const bullets = (exp.bullets || []).filter(Boolean);
    if (bullets.length === 0) return;
    const joined = bullets.join('\n');
    const improved = improveContentDeterministic(joined, 'experience', { role: exp.role, company: exp.company }, { mode: 'impact' });
    if (improved.content && improved.content !== joined) {
      suggestedChanges.push({
        id: `det-exp-${idx}`,
        targetSection: 'experience',
        targetIndex: idx,
        label: `Strengthen bullets — ${exp.role || `Experience #${idx + 1}`}`,
        originalText: joined,
        suggestedText: improved.content,
        reason: 'Upgrades weak action openings and normalizes bullet phrasing without inventing facts.',
      });
    }
  });

  // 3. Assessed skills matching JD not yet on resume
  if (baseline.assessedNotOnResumeMatches.length > 0) {
    const items = baseline.assessedNotOnResumeMatches.map((m) => m.skillName || m.keyword);
    suggestedChanges.push({
      id: 'det-skills-assessed',
      targetSection: 'skills',
      targetIndex: null,
      label: 'Add JD-matching assessed skills',
      originalText: normalized.skills.flatMap((g) => g.items || []).join(', '),
      suggestedText: `Add verified assessed skills: ${items.join(', ')}`,
      suggestedItems: items,
      reason: 'You already passed Skill Assessments for these JD keywords; adding them helps ATS keyword matching.',
    });
  }

  return {
    roleSummary: {
      detectedTitle,
      seniority,
      keyRequirements: requirements,
      coreSkills: jdKeywords.slice(0, 12),
    },
    matchedStrengths: {
      matchingSkills: baseline.matchedKeywords,
      relevantExperience: (baseline.relevantExperience || []).map(
        (e) => `${e.role}${e.company ? ` @ ${e.company}` : ''} (${(e.matchedTerms || []).join(', ')})`
      ),
      alignmentNotes: baseline.scoreExplanation,
    },
    missingKeywords: baseline.missingKeywords,
    suggestedChanges,
    baselineMatchScore: baseline.keywordMatchScore,
    keywordCoverage: baseline.keywordCoverage,
    relevantProjects: baseline.relevantProjects,
    relevantExperience: baseline.relevantExperience,
    assessedNotOnResumeMatches: baseline.assessedNotOnResumeMatches,
    missingInformation: baseline.missingInformation,
    disclaimer: baseline.disclaimer,
    mode: 'deterministic',
    model: 'deterministic-engine-v1',
    limitation: 'Rule-based tailoring active (no external LLM configured). Suggestions strictly preserve your verified resume facts.',
  };
}

export function generateCoverLetterDeterministic(
  resumeData,
  {
    jobDescription = '',
    targetRole = '',
    companyName = '',
    hiringManager = '',
    tone = 'professional',
    additionalNotes = '',
  } = {}
) {
  const normalized = normalizeResumePayload(resumeData);
  const candidateName = normalized.basics?.fullName || 'Candidate';
  const role = cleanLine(targetRole || normalized.meta?.targetRole || normalized.basics?.headline || 'this position');
  const company = cleanLine(companyName || 'your organization');
  const greeting = hiringManager ? `Dear ${cleanLine(hiringManager)},` : 'Dear Hiring Manager,';

  const baseline = analyzeResumeDeterministic(normalized, jobDescription);
  const topExp = normalized.experience?.[0] || null;
  const topProj = normalized.projects?.[0] || null;
  const topEdu = normalized.education?.[0] || null;
  const matchedSkills = baseline.matchedKeywords.slice(0, 5);
  const listedSkills = normalized.skills.flatMap((g) => g.items || []).filter(Boolean).slice(0, 6);
  const skillsToHighlight = matchedSkills.length > 0 ? matchedSkills : listedSkills;

  const openerByTone = {
    enthusiastic: `I am excited to apply for the ${role} role at ${company}.`,
    concise: `I am writing to express my interest in the ${role} position at ${company}.`,
    executive: `With a track record of delivering measurable technical and operational outcomes, I am writing to apply for the ${role} role at ${company}.`,
    professional: `I am writing to apply for the ${role} position at ${company}.`,
  };
  const opener = openerByTone[tone] || openerByTone.professional;

  const highlightsUsed = [];
  const paragraphs = [];

  const introSkills = skillsToHighlight.length
    ? ` My background includes hands-on work with ${skillsToHighlight.join(', ')}.`
    : '';
  paragraphs.push(`${opener}${introSkills}`);

  if (topExp) {
    const bullet = (topExp.bullets || []).find(Boolean) || topExp.summary || '';
    const expHighlight = `${topExp.role || 'Recent role'}${topExp.company ? ` at ${topExp.company}` : ''}`;
    highlightsUsed.push(expHighlight);
    paragraphs.push(
      `In my role as ${expHighlight}, ${bullet ? cleanLine(bullet).replace(/^[A-Z]/, (c) => c.toLowerCase()) : 'I contributed to core delivery and cross-functional execution.'}`
    );
  } else if (topProj) {
    const projStack = topProj.techStack?.length ? ` using ${topProj.techStack.slice(0, 4).join(', ')}` : '';
    highlightsUsed.push(topProj.name || 'Key Project');
    paragraphs.push(
      `Through my project ${topProj.name || 'work'}${projStack}, ${topProj.description ? cleanLine(topProj.description).replace(/^[A-Z]/, (c) => c.toLowerCase()) : 'I designed and delivered practical solutions end-to-end.'}`
    );
  } else if (topEdu) {
    const eduText = `${topEdu.degree || 'academic program'}${topEdu.institution ? ` at ${topEdu.institution}` : ''}`;
    highlightsUsed.push(eduText);
    paragraphs.push(`My academic training in ${eduText} equipped me with a strong foundation for ${role}.`);
  }

  if (topProj && topExp) {
    highlightsUsed.push(topProj.name || 'Project');
    paragraphs.push(
      `Additionally, my project ${topProj.name}${topProj.techStack?.length ? ` (${topProj.techStack.slice(0, 4).join(', ')})` : ''} demonstrates my ability to translate technical skills into working software.`
    );
  }

  const notesClause = additionalNotes ? ` ${cleanLine(additionalNotes)}` : '';
  paragraphs.push(
    `I would welcome the opportunity to discuss how my background aligns with ${company}'s goals.${notesClause} Thank you for your time and consideration.`
  );

  return {
    subject: `Application for ${role} — ${candidateName}`,
    greeting,
    body: paragraphs.join('\n\n'),
    signOff: `Sincerely,\n${candidateName}`,
    highlightsUsed: highlightsUsed.slice(0, 5),
    mode: 'deterministic',
    model: 'deterministic-engine-v1',
    limitation: 'Structured deterministic cover letter draft (no external LLM configured). Personalize before sending.',
  };
}

export function suggestMetricsDeterministic(role = 'Professional', industry = 'technology') {
  const cleanRole = cleanLine(role) || 'Professional';
  const cleanInd = cleanLine(industry) || 'technology';
  const lines = [
    `- Reduced [process/latency/error rate] by [X%] across ${cleanRole} workflows in ${cleanInd} by [specific action].`,
    `- Delivered [project/feature/initiative] serving [N] users/clients with [X%] reliability/uptime.`,
    `- Automated [manual task] saving [T hours/week] for a team of [N] colleagues.`,
    `- Improved [conversion/throughput/delivery speed] by [X%] through [tool or method].`,
    `- Collaborated with [N] cross-functional stakeholders to ship [deliverable] ahead of [schedule/milestone].`,
  ];
  return {
    content: lines.join('\n'),
    mode: 'deterministic',
    model: 'deterministic-engine-v1',
    usage: { promptTokens: 0, completionTokens: 0 },
    limitation: 'Deterministic metric templates (fill in only your real verified numbers).',
  };
}

export function generateInterviewPrepDeterministic(
  resumeData,
  { jobDescription = '', company = '', position = '', stage = 'technical', skillEvidence = null } = {}
) {
  const normalized = normalizeResumePayload(resumeData);
  const baseline = analyzeResumeDeterministic(normalized, jobDescription, { skillEvidence });
  const requirements = extractRequirements(jobDescription);
  const fullTextLower = flattenResumeText(normalized).toLowerCase();
  const posLabel = cleanLine(position || normalized.meta?.targetRole || 'this role');
  const compLabel = cleanLine(company || 'the company');

  const experienceGaps = requirements
    .filter((req) => {
      const kws = extractJobKeywords(req);
      return kws.length > 0 && kws.every((k) => !fullTextLower.includes(k.toLowerCase()));
    })
    .slice(0, 4)
    .map((req) => ({
      requirement: req,
      gapSummary: 'Not directly evidenced in your current resume text.',
      truthfulMitigation: 'Reference adjacent projects or fundamentals you have practiced, and share how you are ramping up.',
    }));

  const questions = [];
  const topExp = normalized.experience?.[0];
  const topProj = normalized.projects?.[0];

  if (topExp) {
    questions.push({
      id: uuidv4(),
      question: `Walk me through your work as ${topExp.role || 'a team member'}${topExp.company ? ` at ${topExp.company}` : ''} and the toughest problem you solved there.`,
      category: 'experience',
      focusArea: topExp.role || 'Work Experience',
      suggestedTalkingPoints: (topExp.bullets || []).slice(0, 2),
      userAnswerNotes: '',
    });
  }

  if (topProj) {
    questions.push({
      id: uuidv4(),
      question: `Tell me about the architecture, trade-offs, and outcomes of your project "${topProj.name}".`,
      category: 'technical',
      focusArea: topProj.techStack?.slice(0, 3).join(', ') || topProj.name,
      suggestedTalkingPoints: [
        topProj.description || '',
        ...(topProj.bullets || []).slice(0, 1),
      ].filter(Boolean),
      userAnswerNotes: '',
    });
  }

  for (const kw of baseline.matchedKeywords.slice(0, 2)) {
    questions.push({
      id: uuidv4(),
      question: `How have you applied ${kw} in production or project work, and what edge cases did you handle?`,
      category: stage === 'behavioral' ? 'role_specific' : 'technical',
      focusArea: kw,
      suggestedTalkingPoints: [`Cite real usage of ${kw} from your ${topExp ? 'experience' : 'projects'}.`],
      userAnswerNotes: '',
    });
  }

  if (baseline.missingKeywords.length > 0) {
    const gapKw = baseline.missingKeywords.slice(0, 2).join(', ');
    questions.push({
      id: uuidv4(),
      question: `This ${posLabel} role mentions ${gapKw}. How does your existing experience translate to picking this up quickly?`,
      category: 'gap_probe',
      focusArea: gapKw,
      suggestedTalkingPoints: [
        'Acknowledge your current level honestly without overclaiming.',
        'Bridge from related tools/concepts already on your resume.',
      ],
      userAnswerNotes: '',
    });
  }

  questions.push({
    id: uuidv4(),
    question: `Why are you interested in the ${posLabel} role at ${compLabel}, and how do you handle competing priorities under tight deadlines?`,
    category: 'behavioral',
    focusArea: 'Motivation & Execution (STAR)',
    suggestedTalkingPoints: ['Structure your answer using Situation, Task, Action, and measurable Result.'],
    userAnswerNotes: '',
  });

  const preparationTips = [
    baseline.matchedKeywords.length
      ? `Prepare concrete examples for your matched skills: ${baseline.matchedKeywords.slice(0, 5).join(', ')}.`
      : 'Review core fundamentals for your target role and prepare 2 STAR stories.',
    baseline.missingKeywords.length
      ? `Review basics of missing JD topics (${baseline.missingKeywords.slice(0, 4).join(', ')}) so you can discuss adjacent concepts honestly.`
      : 'Keep answers concise (1–2 minutes) and grounded in real project decisions.',
    'Do not claim tools or metrics you have not personally worked with.',
  ];

  return {
    missingSkills: baseline.missingKeywords.slice(0, 15),
    experienceGaps,
    questions: questions.slice(0, 8),
    preparationTips,
    matchedKeywords: baseline.matchedKeywords,
    keywordMatchScore: baseline.keywordMatchScore,
    mode: 'deterministic',
    model: 'deterministic-engine-v1',
    limitation: 'Generated deterministically from your resume and JD keywords (no external LLM configured).',
  };
}

export function cleanSkillLabel(val) {
  return cleanSkillText(val);
}

export default {
  generateSummaryDeterministic,
  improveContentDeterministic,
  suggestSkillsDeterministic,
  tailorResumeDeterministic,
  generateCoverLetterDeterministic,
  suggestMetricsDeterministic,
  generateInterviewPrepDeterministic,
};
