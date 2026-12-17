import { evaluateQuestionResponse } from './assessmentScoring.service.js';

function normalizePromptText(text = '') {
  return String(text || '')
    .toLowerCase()
    .replace(/`[^`]+`/g, ' code ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeWords(text = '') {
  return new Set(
    normalizePromptText(text)
      .split(' ')
      .filter((w) => w.length >= 3)
  );
}

function jaccardSimilarity(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let intersection = 0;
  for (const w of setA) {
    if (setB.has(w)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function buildCommentStuffedCode(starterCode = '', language = '') {
  const lang = String(language || '').toLowerCase();
  const marker = 'return try except async await SELECT WHERE UNIQUE INDEX mutex lock';
  if (lang === 'python' || lang === 'py') {
    return `${starterCode}\n# ${marker}`;
  }
  if (lang === 'sql' || lang === 'postgres' || lang === 'postgresql') {
    return `${starterCode}\n-- ${marker}`;
  }
  return `${starterCode}\n// ${marker}`;
}

export function validateQuestionBank({
  categories = [],
  skills = [],
  topics = [],
  questions = [],
  now = new Date(),
  minCoreSkillQuestions = 30,
  minGeneralQuestions = 20,
} = {}) {
  const errors = [];
  const warnings = [];
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();

  const catById = new Map(categories.map((c) => [c.id, c]));
  const skillBySlug = new Map(skills.map((s) => [s.slug, s]));
  const topicByKey = new Map(topics.map((t) => [`${t.skillSlug}:${t.slug}`, t]));

  const seenIds = new Set();
  const seenKeys = new Set();
  const exactPromptsBySkill = new Map();
  const tokenPromptsBySkill = new Map();

  const positionCounts = { 0: 0, 1: 0, 2: 0, 3: 0 };
  let singleChoiceCount = 0;
  let longestIsCorrectCount = 0;

  const perSkillStats = new Map();
  for (const s of skills) {
    const cat = catById.get(s.categoryId);
    perSkillStats.set(s.slug, {
      slug: s.slug,
      name: s.name,
      track: s.track || cat?.track || 'skill',
      total: 0,
      beginner: 0,
      intermediate: 0,
      advanced: 0,
      topics: new Map((s.topics || []).map((t) => [t.slug, 0])),
      types: {},
    });
  }

  for (const q of questions) {
    if (!q.id || seenIds.has(q.id)) {
      errors.push(`Duplicate or missing question UUID: ${q.key} (${q.id})`);
    }
    seenIds.add(q.id);

    if (!q.key || seenKeys.has(q.key)) {
      errors.push(`Duplicate or missing question key: ${q.key}`);
    }
    seenKeys.add(q.key);

    if (!skillBySlug.has(q.skillSlug)) {
      errors.push(`Question ${q.key} references unknown skillSlug "${q.skillSlug}"`);
    }
    if (!topicByKey.has(`${q.skillSlug}:${q.topicSlug}`)) {
      errors.push(`Question ${q.key} references unknown topic "${q.skillSlug}:${q.topicSlug}"`);
    }

    if (!['beginner', 'intermediate', 'advanced'].includes(q.difficulty)) {
      errors.push(`Question ${q.key} has invalid difficulty "${q.difficulty}"`);
    }

    const promptText = String(q.prompt || '').trim();
    if (promptText.length < 15) {
      errors.push(`Question ${q.key} has too-short prompt`);
    }

    const explanation = String(q.explanation || '').trim();
    if (explanation.length < 20) {
      errors.push(`Question ${q.key} is missing a clear explanation (>= 20 chars)`);
    }

    if (!String(q.conceptSummary || '').trim()) {
      errors.push(`Question ${q.key} is missing conceptSummary`);
    }

    // Duplicate & near-duplicate prompt checks within the same skill
    const normPrompt = normalizePromptText(promptText);
    if (!exactPromptsBySkill.has(q.skillSlug)) exactPromptsBySkill.set(q.skillSlug, new Map());
    const skillPromptMap = exactPromptsBySkill.get(q.skillSlug);
    if (skillPromptMap.has(normPrompt)) {
      errors.push(`Duplicate prompt in ${q.skillSlug}: ${q.key} matches ${skillPromptMap.get(normPrompt)}`);
    } else {
      skillPromptMap.set(normPrompt, q.key);
    }

    const wordSet = tokenizeWords(promptText);
    if (!tokenPromptsBySkill.has(q.skillSlug)) tokenPromptsBySkill.set(q.skillSlug, []);
    const priorTokenPrompts = tokenPromptsBySkill.get(q.skillSlug);
    for (const prev of priorTokenPrompts) {
      if (wordSet.size >= 8 && prev.words.size >= 8) {
        const sim = jaccardSimilarity(wordSet, prev.words);
        if (sim >= 0.85) {
          errors.push(`Near-duplicate prompt (${Math.round(sim * 100)}% overlap) in ${q.skillSlug}: ${q.key} ~ ${prev.key}`);
        }
      }
    }
    priorTokenPrompts.push({ key: q.key, words: wordSet });

    // Option & AnswerKey validation
    if (q.questionType === 'mcq' || q.questionType === 'scenario') {
      const opts = Array.isArray(q.options) ? q.options : [];
      if (opts.length !== 4) {
        errors.push(`Question ${q.key} (${q.questionType}) should have 4 options, found ${opts.length}`);
      }
      const optIds = opts.map((o) => o.id);
      if (new Set(optIds).size !== optIds.length) {
        errors.push(`Question ${q.key} has duplicate option IDs`);
      }
      if (opts.some((o) => !String(o.text || '').trim())) {
        errors.push(`Question ${q.key} has an empty option text`);
      }
      const correctId = q.answerKey?.correctOptionId;
      const correctIdx = opts.findIndex((o) => o.id === correctId);
      if (correctIdx === -1) {
        errors.push(`Question ${q.key} has invalid correctOptionId "${correctId}"`);
      } else {
        singleChoiceCount += 1;
        positionCounts[correctIdx] = (positionCounts[correctIdx] || 0) + 1;
        const maxOtherLen = Math.max(
          ...opts.filter((_, i) => i !== correctIdx).map((o) => String(o.text || '').length)
        );
        if (String(opts[correctIdx].text || '').length > maxOtherLen) {
          longestIsCorrectCount += 1;
        }
        const evalRes = evaluateQuestionResponse(q, { selectedOptionId: correctId });
        if (!evalRes.isCorrect || evalRes.scoreRatio !== 1) {
          errors.push(`Question ${q.key} failed reference single-choice scoring`);
        }
        const wrongOpt = opts.find((o) => o.id !== correctId);
        if (wrongOpt) {
          const wrongRes = evaluateQuestionResponse(q, { selectedOptionId: wrongOpt.id });
          if (wrongRes.isCorrect || wrongRes.scoreRatio !== 0) {
            errors.push(`Question ${q.key} awarded credit for wrong option`);
          }
        }
      }
    } else if (q.questionType === 'multi_select') {
      const opts = Array.isArray(q.options) ? q.options : [];
      if (opts.length < 4) {
        errors.push(`Multi-select ${q.key} must have at least 4 options`);
      }
      const optIdSet = new Set(opts.map((o) => o.id));
      const correctIds = Array.isArray(q.answerKey?.correctOptionIds) ? q.answerKey.correctOptionIds : [];
      if (correctIds.length < 2 || correctIds.some((id) => !optIdSet.has(id))) {
        errors.push(`Multi-select ${q.key} has invalid correctOptionIds`);
      } else {
        const evalRes = evaluateQuestionResponse(q, { selectedOptionIds: correctIds });
        if (!evalRes.isCorrect || evalRes.scoreRatio !== 1) {
          errors.push(`Multi-select ${q.key} failed reference scoring`);
        }
      }
    } else if (['coding', 'debugging', 'conceptual'].includes(q.questionType)) {
      const checks = q.evaluationConfig?.rubricChecks || [];
      if (checks.length < 2) {
        errors.push(`Question ${q.key} (${q.questionType}) has weak rubric (< 2 checks)`);
      }
      for (const chk of checks) {
        const posCount = (chk.allPatterns?.length || 0) + (chk.anyPatterns?.length || 0);
        if (posCount === 0) {
          errors.push(`Question ${q.key} rubric check "${chk.id}" lacks positive allPatterns/anyPatterns`);
        }
      }
      if (q.questionType === 'conceptual') {
        const ref = q.answerKey?.referenceAnswer || '';
        const evalRes = evaluateQuestionResponse(q, { text: ref });
        if (!evalRes.isCorrect || evalRes.scoreRatio < 0.99) {
          errors.push(`Conceptual ${q.key} referenceAnswer failed its own rubric (ratio=${evalRes.scoreRatio})`);
        }
        const shortRes = evaluateQuestionResponse(q, { text: 'short text' });
        if (shortRes.scoreRatio !== 0) {
          errors.push(`Conceptual ${q.key} gave credit for trivial short text`);
        }
      } else {
        const refCode = q.answerKey?.referenceSolution || '';
        const starterCode = q.evaluationConfig?.starterCode ?? q.codeSnippet ?? '';
        const evalRes = evaluateQuestionResponse(q, { code: refCode });
        if (!evalRes.isCorrect || evalRes.scoreRatio < 0.99) {
          errors.push(`Practical ${q.key} referenceSolution failed its own rubric (ratio=${evalRes.scoreRatio})`);
        }
        const starterRes = evaluateQuestionResponse(q, { code: starterCode });
        if (starterRes.scoreRatio !== 0) {
          errors.push(`Practical ${q.key} awarded credit for unchanged starterCode`);
        }
        const commentStuffed = buildCommentStuffedCode(starterCode, q.language);
        const stuffedRes = evaluateQuestionResponse(q, { code: commentStuffed });
        if (stuffedRes.scoreRatio !== 0) {
          errors.push(`Practical ${q.key} awarded credit for comment-stuffed starterCode`);
        }
      }
    }

    // Time-sensitive metadata validation
    if (q.isTimeSensitive || q.skillSlug === 'current-affairs') {
      if (!q.isTimeSensitive) {
        errors.push(`Current affairs question ${q.key} must set isTimeSensitive: true`);
      }
      if (!String(q.sourceTitle || '').trim()) {
        errors.push(`Time-sensitive question ${q.key} missing sourceTitle`);
      }
      if (!/^https:\/\/.+/.test(String(q.sourceUrl || '').trim())) {
        errors.push(`Time-sensitive question ${q.key} missing valid https:// sourceUrl`);
      }
      if (!q.publishedAt || !q.verifiedAt || !q.expiresAt) {
        errors.push(`Time-sensitive question ${q.key} missing publishedAt/verifiedAt/expiresAt`);
      } else {
        const expMs = new Date(q.expiresAt).getTime();
        if (!Number.isFinite(expMs) || expMs <= nowMs) {
          errors.push(`Time-sensitive question ${q.key} is expired (${q.expiresAt})`);
        }
      }
    }

    // Update skill stats
    const stat = perSkillStats.get(q.skillSlug);
    if (stat) {
      stat.total += 1;
      stat[q.difficulty] = (stat[q.difficulty] || 0) + 1;
      if (stat.topics.has(q.topicSlug)) {
        stat.topics.set(q.topicSlug, stat.topics.get(q.topicSlug) + 1);
      }
      stat.types[q.questionType] = (stat.types[q.questionType] || 0) + 1;
    }
  }

  // Bias checks
  if (singleChoiceCount > 0) {
    for (let idx = 0; idx < 4; idx += 1) {
      const pct = (positionCounts[idx] || 0) / singleChoiceCount;
      if (pct > 0.36) {
        errors.push(`Correct-answer position bias: slot ${idx} has ${Math.round(pct * 100)}% (>36%)`);
      }
      if (pct < 0.14) {
        errors.push(`Correct-answer position bias: slot ${idx} has ${Math.round(pct * 100)}% (<14%)`);
      }
    }
    const longestPct = longestIsCorrectCount / singleChoiceCount;
    if (longestPct > 0.42) {
      errors.push(`Longest-option answer bias: ${longestIsCorrectCount}/${singleChoiceCount} (${Math.round(longestPct * 100)}%, >42%)`);
    }
  }

  // Coverage checks
  for (const stat of perSkillStats.values()) {
    const minTarget = stat.track === 'general' ? minGeneralQuestions : minCoreSkillQuestions;
    if (stat.total < minTarget) {
      errors.push(`Skill "${stat.slug}" (${stat.track}) has ${stat.total} questions, below target ${minTarget}`);
    }
    const perDiffMin = stat.track === 'general' ? Math.floor(minTarget / 3) : 10;
    for (const diff of ['beginner', 'intermediate', 'advanced']) {
      if ((stat[diff] || 0) < perDiffMin) {
        errors.push(`Skill "${stat.slug}" has only ${stat[diff] || 0} ${diff} questions (need >= ${perDiffMin})`);
      }
    }
    for (const [tSlug, count] of stat.topics.entries()) {
      if (count < 4) {
        errors.push(`Skill "${stat.slug}" topic "${tSlug}" has only ${count} questions (need >= 4)`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    totalQuestions: questions.length,
    singleChoiceCount,
    positionCounts,
    longestIsCorrectCount,
    longestIsCorrectPercent: singleChoiceCount ? Math.round((longestIsCorrectCount / singleChoiceCount) * 100) : 0,
    perSkillStats: Array.from(perSkillStats.values()).map((s) => ({
      ...s,
      topics: Object.fromEntries(s.topics),
    })),
    errors,
    warnings,
  };
}
