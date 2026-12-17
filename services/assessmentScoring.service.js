import { DEFAULT_PROFICIENCY_THRESHOLDS } from '../data/assessmentCatalog/categories.js';
import { buildLearningPacketForQuestion } from '../data/assessmentCatalog/learningResources.js';

function clamp(num, min, max) {
  return Math.min(max, Math.max(min, num));
}

function round2(num) {
  return Math.round((Number(num) + Number.EPSILON) * 100) / 100;
}

function round4(num) {
  return Math.round((Number(num) + Number.EPSILON) * 10000) / 10000;
}

function normalizeCodeWhitespace(code) {
  return String(code ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * Strips language-specific comments while keeping string literals intact so
 * comment-based keyword stuffing never satisfies deterministic code rubrics.
 */
export function stripCodeComments(code, language = '') {
  const src = String(code ?? '').replace(/\r\n/g, '\n');
  if (!src) return '';
  const lang = String(language || '').trim().toLowerCase();
  const isPython = lang === 'python' || lang === 'py' || lang === 'bash' || lang === 'sh' || lang === 'shell' || lang === 'yaml';
  const isSql = lang === 'sql' || lang === 'postgres' || lang === 'postgresql' || lang === 'mysql';
  const stripSlashSlash = !isPython && !isSql;
  const stripBlockSlashStar = !isPython;
  const stripHtmlComment = lang === '' || lang === 'html' || lang === 'xml' || lang === 'jsx' || lang === 'tsx' || lang === 'react' || lang === 'javascript' || lang === 'typescript';

  let out = '';
  let i = 0;
  const len = src.length;

  while (i < len) {
    const ch = src[i];
    const next = src[i + 1];

    // Triple-quoted strings in Python
    if (isPython && (src.startsWith('"""', i) || src.startsWith("'''", i))) {
      const quote3 = src.slice(i, i + 3);
      let j = i + 3;
      while (j < len && !src.startsWith(quote3, j)) {
        if (src[j] === '\\') j += 2;
        else j += 1;
      }
      j = Math.min(len, j + 3);
      // Treat standalone triple-quoted docstrings as comments, keep expressions like `s = """..."""`
      const lineStart = src.lastIndexOf('\n', i - 1) + 1;
      const prefix = src.slice(lineStart, i).trim();
      if (prefix === '') {
        out += ' ';
      } else {
        out += src.slice(i, j);
      }
      i = j;
      continue;
    }

    // Standard single/double/backtick string literals (preserve literal contents like URLs)
    if (ch === '\'' || ch === '"' || (!isPython && !isSql && ch === '`')) {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (isSql && quote === '\'' && src[j] === '\'' && src[j + 1] === '\'') {
          j += 2;
          continue;
        }
        if (src[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }

    // Hash line comments in Python / shell
    if (isPython && ch === '#') {
      while (i < len && src[i] !== '\n') i += 1;
      continue;
    }

    // SQL -- comments
    if (isSql && ch === '-' && next === '-') {
      while (i < len && src[i] !== '\n') i += 1;
      continue;
    }

    // C-family // single-line comments
    if (stripSlashSlash && ch === '/' && next === '/') {
      while (i < len && src[i] !== '\n') i += 1;
      continue;
    }

    // C-family / SQL /* ... */ block comments
    if (stripBlockSlashStar && ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i += 1;
      }
      i = Math.min(len, i + 2);
      out += ' ';
      continue;
    }

    // HTML / JSX <!-- ... --> comments
    if (stripHtmlComment && src.startsWith('<!--', i)) {
      const closeIdx = src.indexOf('-->', i + 4);
      i = closeIdx === -1 ? len : closeIdx + 3;
      out += ' ';
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

export function resolveDisplayOptionsForAttemptQuestion(attemptQuestion, questionRow) {
  const snapshotOpts = attemptQuestion?.questionSnapshot?.options;
  if (Array.isArray(snapshotOpts) && snapshotOpts.length > 0) {
    return snapshotOpts;
  }
  const baseOptions = Array.isArray(questionRow?.options) ? questionRow.options : [];
  const optionOrder = Array.isArray(attemptQuestion?.optionOrder) ? attemptQuestion.optionOrder : [];
  if (!optionOrder.length || !baseOptions.length) {
    return baseOptions;
  }
  const byId = new Map(baseOptions.map((o) => [String(o.id), o]));
  const ordered = [];
  const used = new Set();
  for (const id of optionOrder) {
    const key = String(id);
    if (byId.has(key) && !used.has(key)) {
      ordered.push(byId.get(key));
      used.add(key);
    }
  }
  for (const opt of baseOptions) {
    const key = String(opt.id);
    if (!used.has(key)) {
      ordered.push(opt);
      used.add(key);
    }
  }
  return ordered;
}

function isMeaningfulText(text, minLength = 25) {
  const cleaned = String(text ?? '').trim();
  if (cleaned.length < minLength) return false;
  const words = cleaned.split(/\s+/).filter((w) => /[a-zA-Z0-9]/.test(w));
  if (words.length < 4) return false;
  const uniqueWords = new Set(words.map((w) => w.toLowerCase()));
  return uniqueWords.size >= 3;
}

function compileRegex(pattern) {
  try {
    return new RegExp(pattern, 'im');
  } catch {
    return null;
  }
}

function evaluateRubricChecks(textValue, rubricChecks = []) {
  const checks = Array.isArray(rubricChecks) ? rubricChecks : [];
  if (checks.length === 0) {
    return { scoreRatio: 0, criteriaResults: [] };
  }

  let totalWeight = 0;
  let earnedWeight = 0;
  const criteriaResults = [];

  for (const check of checks) {
    const weight = Number(check?.weight) > 0 ? Number(check.weight) : 1;
    totalWeight += weight;

    const allPatterns = Array.isArray(check?.allPatterns) ? check.allPatterns : [];
    const anyPatterns = Array.isArray(check?.anyPatterns) ? check.anyPatterns : [];
    const forbiddenPatterns = Array.isArray(check?.forbiddenPatterns) ? check.forbiddenPatterns : [];

    const allMatched =
      allPatterns.length === 0 ||
      allPatterns.every((p) => {
        const re = compileRegex(p);
        return re ? re.test(textValue) : false;
      });

    const anyMatched =
      anyPatterns.length === 0 ||
      anyPatterns.some((p) => {
        const re = compileRegex(p);
        return re ? re.test(textValue) : false;
      });

    const forbiddenHit = forbiddenPatterns.some((p) => {
      const re = compileRegex(p);
      return re ? re.test(textValue) : false;
    });

    const passed = allMatched && anyMatched && !forbiddenHit;
    if (passed) {
      earnedWeight += weight;
    }
    criteriaResults.push({
      id: String(check?.id || criteriaResults.length + 1),
      label: String(check?.label || 'Criterion'),
      weight,
      passed,
    });
  }

  const scoreRatio = totalWeight > 0 ? clamp(round4(earnedWeight / totalWeight), 0, 1) : 0;
  return { scoreRatio, criteriaResults };
}

export function resolveProficiencyLevel(scorePercent, thresholds = DEFAULT_PROFICIENCY_THRESHOLDS) {
  const cfg = {
    ...DEFAULT_PROFICIENCY_THRESHOLDS,
    ...(thresholds && typeof thresholds === 'object' ? thresholds : {}),
  };
  const s = Number(scorePercent) || 0;
  if (s >= Number(cfg.advanced ?? 85)) return 'Advanced';
  if (s >= Number(cfg.proficient ?? 65)) return 'Proficient';
  if (s >= Number(cfg.developing ?? 40)) return 'Developing';
  return 'Foundation';
}

export function hasSubmittedContent(question, answerPayload = {}) {
  const format = question?.evaluationConfig?.responseFormat;
  if (question.questionType === 'multi_select' || format === 'multi_choice') {
    return Array.isArray(answerPayload?.selectedOptionIds) && answerPayload.selectedOptionIds.length > 0;
  }
  if (format === 'code' || question.questionType === 'coding' || (question.questionType === 'debugging' && format === 'code')) {
    const language = question?.language || question?.evaluationConfig?.language || '';
    const code = normalizeCodeWhitespace(stripCodeComments(answerPayload?.code ?? '', language));
    const starter = normalizeCodeWhitespace(
      stripCodeComments(question?.evaluationConfig?.starterCode ?? question?.codeSnippet ?? '', language)
    );
    return Boolean(code) && code !== starter;
  }
  if (format === 'written_explanation' || question.questionType === 'conceptual') {
    return Boolean(String(answerPayload?.text ?? '').trim());
  }
  return Boolean(String(answerPayload?.selectedOptionId ?? '').trim());
}

/**
 * Evaluates a candidate's response for a single question strictly on the backend.
 * Supports objective (`mcq`, `multi_select`, option `scenario`) and evaluated practical
 * (`coding`, `debugging`, written `conceptual`) questions.
 */
export function evaluateQuestionResponse(question, answerPayload = {}) {
  const weight = Number(question?.scoringWeight) > 0 ? Number(question.scoringWeight) : 1;
  const format = question?.evaluationConfig?.responseFormat;
  const answerKey = question?.answerKey || {};
  const payload = answerPayload && typeof answerPayload === 'object' ? answerPayload : {};

  // 1. Multiple-select (partial credit with false-selection penalty)
  if (question.questionType === 'multi_select' || format === 'multi_choice') {
    const correctIds = Array.isArray(answerKey.correctOptionIds) ? answerKey.correctOptionIds : [];
    const totalOptions = Array.isArray(question.options) ? question.options.length : 4;
    const validOptionSet = new Set((question.options || []).map((o) => o.id));
    const selectedRaw = Array.isArray(payload.selectedOptionIds) ? payload.selectedOptionIds : [];
    const selected = Array.from(new Set(selectedRaw.map((id) => String(id).trim()).filter((id) => validOptionSet.has(id))));

    const correctSet = new Set(correctIds);
    const totalCorrect = Math.max(1, correctSet.size);
    const totalIncorrect = Math.max(1, totalOptions - correctSet.size);

    let correctSelected = 0;
    let wrongSelected = 0;
    for (const id of selected) {
      if (correctSet.has(id)) correctSelected += 1;
      else wrongSelected += 1;
    }

    const rawRatio = correctSelected / totalCorrect - wrongSelected / totalIncorrect;
    const scoreRatio = clamp(round4(rawRatio), 0, 1);
    const isCorrect = wrongSelected === 0 && correctSelected === correctSet.size;
    const pointsEarned = round2(scoreRatio * weight);

    return {
      isCorrect,
      scoreRatio,
      pointsEarned,
      pointsPossible: round2(weight),
      evaluationDetails: {
        mode: 'multi_select',
        selectedOptionIds: selected,
        correctSelected,
        wrongSelected,
        totalCorrect: correctSet.size,
      },
    };
  }

  // 2. Evaluated practical Code / Debugging questions
  if (format === 'code' || question.questionType === 'coding' || (question.questionType === 'debugging' && format === 'code')) {
    const language = question?.language || question?.evaluationConfig?.language || '';
    const rawSubmitted = String(payload.code ?? '');
    const rawStarter = String(question?.evaluationConfig?.starterCode ?? question?.codeSnippet ?? '');
    const cleanSubmitted = stripCodeComments(rawSubmitted, language);
    const cleanStarter = stripCodeComments(rawStarter, language);
    const normalizedSubmitted = normalizeCodeWhitespace(cleanSubmitted);
    const normalizedStarter = normalizeCodeWhitespace(cleanStarter);
    const checks = Array.isArray(question?.evaluationConfig?.rubricChecks)
      ? question.evaluationConfig.rubricChecks
      : [];

    if (!normalizedSubmitted || (normalizedStarter && normalizedSubmitted === normalizedStarter)) {
      return {
        isCorrect: false,
        scoreRatio: 0,
        pointsEarned: 0,
        pointsPossible: round2(weight),
        evaluationDetails: {
          mode: 'code_rubric',
          reason: !normalizeCodeWhitespace(rawSubmitted)
            ? 'No code submitted.'
            : !normalizedSubmitted
              ? 'Submission contains only comments with no executable implementation.'
              : 'Submission contains no functional changes beyond comments or the starter template.',
          criteriaResults: checks.map((c) => ({
            id: c.id,
            label: c.label,
            weight: c.weight,
            passed: false,
          })),
        },
      };
    }

    const { scoreRatio: rawScoreRatio, criteriaResults } = evaluateRubricChecks(cleanSubmitted, checks);

    // Prevent unearned partial credit when starter boilerplate already matches some rubric tokens
    let finalScoreRatio = rawScoreRatio;
    let finalCriteria = criteriaResults;
    let failureReason = null;

    if (normalizedStarter && checks.length > 0) {
      const starterEval = evaluateRubricChecks(cleanStarter, checks);
      const starterPassById = new Map(starterEval.criteriaResults.map((c) => [c.id, c.passed]));
      const newlySatisfiedCount = criteriaResults.filter(
        (c) => c.passed && !starterPassById.get(c.id)
      ).length;

      if (newlySatisfiedCount === 0) {
        finalScoreRatio = 0;
        failureReason =
          'No required implementation or fix was completed beyond tokens already present in the starter template.';
        finalCriteria = criteriaResults.map((c) => ({
          ...c,
          passed: false,
          inheritedFromStarterOnly: c.passed,
        }));
      }
    }

    const isCorrect = finalScoreRatio >= 0.7;
    const pointsEarned = round2(finalScoreRatio * weight);

    return {
      isCorrect,
      scoreRatio: finalScoreRatio,
      pointsEarned,
      pointsPossible: round2(weight),
      evaluationDetails: {
        mode: 'code_rubric',
        ...(failureReason ? { reason: failureReason } : {}),
        criteriaResults: finalCriteria,
      },
    };
  }

  // 3. Evaluated practical Written Conceptual explanation
  if (format === 'written_explanation' || question.questionType === 'conceptual') {
    const text = String(payload.text ?? '').trim();
    const minLength = Number(question?.evaluationConfig?.minLength || 25);

    if (!isMeaningfulText(text, minLength)) {
      return {
        isCorrect: false,
        scoreRatio: 0,
        pointsEarned: 0,
        pointsPossible: round2(weight),
        evaluationDetails: {
          mode: 'written_rubric',
          reason: text
            ? `Explanation is too brief or lacks meaningful detail (minimum ${minLength} characters and multiple distinct terms).`
            : 'No explanation submitted.',
          criteriaResults: (question?.evaluationConfig?.rubricChecks || []).map((c) => ({
            id: c.id,
            label: c.label,
            weight: c.weight,
            passed: false,
          })),
        },
      };
    }

    const { scoreRatio, criteriaResults } = evaluateRubricChecks(
      text,
      question?.evaluationConfig?.rubricChecks || []
    );
    const isCorrect = scoreRatio >= 0.7;
    const pointsEarned = round2(scoreRatio * weight);

    return {
      isCorrect,
      scoreRatio,
      pointsEarned,
      pointsPossible: round2(weight),
      evaluationDetails: {
        mode: 'written_rubric',
        criteriaResults,
      },
    };
  }

  // 4. Single-choice MCQ / Scenario / Diagnostic
  const selectedId = String(payload.selectedOptionId ?? '').trim();
  const isCorrect = Boolean(selectedId) && selectedId === String(answerKey.correctOptionId ?? '').trim();
  const scoreRatio = isCorrect ? 1 : 0;
  const pointsEarned = isCorrect ? round2(weight) : 0;

  return {
    isCorrect,
    scoreRatio,
    pointsEarned,
    pointsPossible: round2(weight),
    evaluationDetails: {
      mode: 'single_choice',
      selectedOptionId: selectedId || null,
    },
  };
}

/**
 * Strips answer keys, rubric patterns, and explanations before sending questions to candidates.
 */
export function sanitizeQuestionForCandidate(attemptQuestion, questionRow, topicLookup = new Map()) {
  const topicMeta = topicLookup.get(questionRow.topicSlug) || {};
  const evalCfg = questionRow.evaluationConfig || {};
  const snapshot = attemptQuestion?.questionSnapshot || null;
  const displayOptions = resolveDisplayOptionsForAttemptQuestion(attemptQuestion, questionRow);

  return {
    attemptQuestionId: attemptQuestion.id,
    questionId: questionRow.id,
    order: attemptQuestion.questionOrder,
    topicSlug: questionRow.topicSlug,
    topicName: topicMeta.name || questionRow.topicSlug,
    difficulty: questionRow.difficulty,
    questionType: questionRow.questionType,
    prompt: snapshot?.prompt || questionRow.prompt,
    codeSnippet: snapshot?.codeSnippet ?? (questionRow.codeSnippet || ''),
    language: snapshot?.language || questionRow.language || evalCfg.language || '',
    options: displayOptions,
    scoringWeight: Number(attemptQuestion.scoringWeight || questionRow.scoringWeight || 1),
    responseFormat: evalCfg.responseFormat || (
      questionRow.questionType === 'multi_select'
        ? 'multi_choice'
        : questionRow.questionType === 'coding' || questionRow.questionType === 'debugging'
          ? 'code'
          : questionRow.questionType === 'conceptual'
            ? 'written_explanation'
            : 'single_choice'
    ),
    minLength: evalCfg.minLength || undefined,
    placeholder: evalCfg.placeholder || undefined,
    rubricHints: Array.isArray(evalCfg.rubricChecks)
      ? evalCfg.rubricChecks.map((c) => c.label)
      : undefined,
  };
}

/**
 * Computes complete backend scorecard, breakdowns, strengths, improvement areas, and recommendations.
 */
export function scoreAssessmentAttempt({
  skill,
  topics = [],
  orderedItems = [], // [{ attemptQuestion, question }]
  savedResponsesMap = new Map(),
  submittedAnswers = [],
  startedAt,
  submittedAt = new Date(),
}) {
  const topicNameBySlug = new Map((topics || []).map((t) => [t.slug, t.name]));
  const submittedByQid = new Map(
    (submittedAnswers || []).map((item) => [item.questionId, item])
  );

  let rawPoints = 0;
  let maxPoints = 0;
  let answeredQuestions = 0;
  let correctQuestions = 0;

  const topicAgg = new Map();
  const difficultyAgg = new Map();
  const typeAgg = new Map();

  const evaluatedResponses = [];

  for (const { attemptQuestion, question } of orderedItems) {
    const saved = savedResponsesMap.get(question.id);
    const incoming = submittedByQid.get(question.id);

    const answerPayload = incoming?.answerPayload ?? saved?.answerPayload ?? {};
    const isFlagged = incoming?.isFlagged !== undefined ? Boolean(incoming.isFlagged) : Boolean(saved?.isFlagged);
    const timeSpentSeconds = Math.max(
      Number(saved?.timeSpentSeconds || 0),
      Number(incoming?.timeSpentSeconds || 0)
    );

    if (hasSubmittedContent(question, answerPayload)) {
      answeredQuestions += 1;
    }

    const graded = evaluateQuestionResponse(question, answerPayload);
    rawPoints += graded.pointsEarned;
    maxPoints += graded.pointsPossible;
    if (graded.isCorrect) {
      correctQuestions += 1;
    }

    evaluatedResponses.push({
      questionId: question.id,
      attemptQuestionId: attemptQuestion.id,
      answerPayload,
      isFlagged,
      timeSpentSeconds,
      ...graded,
    });

    // Topic aggregation
    const tSlug = question.topicSlug;
    if (!topicAgg.has(tSlug)) {
      topicAgg.set(tSlug, {
        topicSlug: tSlug,
        topicName: topicNameBySlug.get(tSlug) || tSlug,
        totalQuestions: 0,
        correctCount: 0,
        earnedPoints: 0,
        maxPoints: 0,
      });
    }
    const tEntry = topicAgg.get(tSlug);
    tEntry.totalQuestions += 1;
    if (graded.isCorrect) tEntry.correctCount += 1;
    tEntry.earnedPoints = round2(tEntry.earnedPoints + graded.pointsEarned);
    tEntry.maxPoints = round2(tEntry.maxPoints + graded.pointsPossible);

    // Difficulty aggregation
    const diff = question.difficulty;
    if (!difficultyAgg.has(diff)) {
      difficultyAgg.set(diff, {
        difficulty: diff,
        totalQuestions: 0,
        correctCount: 0,
        earnedPoints: 0,
        maxPoints: 0,
      });
    }
    const dEntry = difficultyAgg.get(diff);
    dEntry.totalQuestions += 1;
    if (graded.isCorrect) dEntry.correctCount += 1;
    dEntry.earnedPoints = round2(dEntry.earnedPoints + graded.pointsEarned);
    dEntry.maxPoints = round2(dEntry.maxPoints + graded.pointsPossible);

    // Question type aggregation
    const qType = question.questionType;
    if (!typeAgg.has(qType)) {
      typeAgg.set(qType, {
        questionType: qType,
        totalQuestions: 0,
        correctCount: 0,
        earnedPoints: 0,
        maxPoints: 0,
      });
    }
    const qEntry = typeAgg.get(qType);
    qEntry.totalQuestions += 1;
    if (graded.isCorrect) qEntry.correctCount += 1;
    qEntry.earnedPoints = round2(qEntry.earnedPoints + graded.pointsEarned);
    qEntry.maxPoints = round2(qEntry.maxPoints + graded.pointsPossible);
  }

  rawPoints = round2(rawPoints);
  maxPoints = maxPoints > 0 ? round2(maxPoints) : 1;
  const scorePercent = clamp(round2((rawPoints / maxPoints) * 100), 0, 100);
  const passingScorePercent = Number(skill?.passingScorePercent ?? 50);
  const passed = scorePercent >= passingScorePercent;
  const proficiencyLevel = resolveProficiencyLevel(scorePercent, skill?.proficiencyThresholds);

  const finalizeBreakdown = (list) =>
    list.map((row) => ({
      ...row,
      scorePercent: row.maxPoints > 0 ? clamp(round2((row.earnedPoints / row.maxPoints) * 100), 0, 100) : 0,
    }));

  const topicBreakdown = finalizeBreakdown(Array.from(topicAgg.values()));
  const difficultyOrder = { beginner: 1, intermediate: 2, advanced: 3 };
  const difficultyBreakdown = finalizeBreakdown(
    Array.from(difficultyAgg.values()).sort((a, b) => (difficultyOrder[a.difficulty] || 9) - (difficultyOrder[b.difficulty] || 9))
  );
  const questionTypeBreakdown = finalizeBreakdown(Array.from(typeAgg.values()));

  // Genuine strengths & improvement areas strictly derived from observed scores
  const strengths = topicBreakdown
    .filter((t) => t.scorePercent >= 70)
    .sort((a, b) => b.scorePercent - a.scorePercent)
    .map((t) => ({
      topicSlug: t.topicSlug,
      topicName: t.topicName,
      scorePercent: t.scorePercent,
      summary: `Strong mastery in ${t.topicName} (${t.scorePercent}% across ${t.totalQuestions} question${t.totalQuestions === 1 ? '' : 's'}).`,
    }));

  const improvementAreas = topicBreakdown
    .filter((t) => t.scorePercent < 70)
    .sort((a, b) => a.scorePercent - b.scorePercent)
    .map((t) => ({
      topicSlug: t.topicSlug,
      topicName: t.topicName,
      scorePercent: t.scorePercent,
      summary: `Focus practice on ${t.topicName} (${t.scorePercent}% scored; ${t.correctCount}/${t.totalQuestions} fully met).`,
    }));

  const recommendations = [];
  if (!passed) {
    recommendations.push({
      priority: 'high',
      title: `Retake ${skill.name} after reviewing missed concepts`,
      description: `You scored ${scorePercent}% (passing threshold is ${passingScorePercent}%). Review the detailed explanations below before your next attempt.`,
    });
  }
  for (const area of improvementAreas.slice(0, 3)) {
    recommendations.push({
      priority: area.scorePercent < 40 ? 'high' : 'medium',
      title: `Strengthen ${area.topicName}`,
      description: `Scored ${area.scorePercent}% in ${area.topicName}. Revisit the missed questions and practice practical scenarios in this topic.`,
    });
  }
  const weakPractical = questionTypeBreakdown.find(
    (qt) => ['coding', 'debugging', 'conceptual'].includes(qt.questionType) && qt.scorePercent < 65
  );
  if (weakPractical) {
    recommendations.push({
      priority: 'medium',
      title: `Practice ${weakPractical.questionType} exercises`,
      description: `Your ${weakPractical.questionType} performance was ${weakPractical.scorePercent}%. Focus on hands-on ${weakPractical.questionType} drills in ${skill.name}.`,
    });
  }
  if (passed && recommendations.length === 0) {
    const advancedRow = difficultyBreakdown.find((d) => d.difficulty === 'advanced');
    if (advancedRow && advancedRow.scorePercent < 85) {
      recommendations.push({
        priority: 'low',
        title: `Push for Advanced mastery in ${skill.name}`,
        description: `You passed cleanly overall (${scorePercent}%). Target an Advanced-focused assessment to elevate your ${advancedRow.scorePercent}% advanced-tier score.`,
      });
    } else {
      recommendations.push({
        priority: 'low',
        title: `Maintain mastery in ${skill.name}`,
        description: `Excellent ${proficiencyLevel} performance (${scorePercent}%). Highlight verified ${skill.name} projects and measurable outcomes in your resumes.`,
      });
    }
  }

  const startMs = startedAt ? new Date(startedAt).getTime() : submittedAt.getTime();
  const endMs = new Date(submittedAt).getTime();
  const durationSeconds = Math.max(0, Math.round((endMs - startMs) / 1000));

  return {
    evaluatedResponses,
    result: {
      totalQuestions: orderedItems.length,
      answeredQuestions,
      correctQuestions,
      rawPoints,
      maxPoints,
      scorePercent,
      passed,
      passingScorePercent,
      proficiencyLevel,
      topicBreakdown,
      difficultyBreakdown,
      questionTypeBreakdown,
      strengths,
      improvementAreas,
      recommendations,
      durationSeconds,
    },
  };
}

/**
 * Post-submission question review payload (ONLY called for submitted attempts owned by req.user.id).
 */
export function buildDetailedQuestionReview(orderedItems = [], responsesMap = new Map(), topicLookup = new Map(), skillMeta = {}) {
  return orderedItems.map(({ attemptQuestion, question }) => {
    const resp = responsesMap.get(question.id);
    const topicMeta = topicLookup.get(question.topicSlug) || {};
    const snapshot = attemptQuestion?.questionSnapshot || null;
    const displayOptions = resolveDisplayOptionsForAttemptQuestion(attemptQuestion, question);
    const answerPayload = resp?.answerPayload || {};
    const evalDetails = resp?.evaluationDetails || null;
    const isCorrect = Boolean(resp?.isCorrect);
    const failedCriteria = Array.isArray(evalDetails?.criteriaResults)
      ? evalDetails.criteriaResults.filter((c) => !c.passed)
      : [];

    const packet = buildLearningPacketForQuestion(
      { ...question, options: displayOptions, skillSlug: question.skillSlug || skillMeta?.slug || '' },
      topicMeta,
      skillMeta
    );
    const distractorRationales = packet.distractorRationales;

    const chosenId = String(answerPayload?.selectedOptionId || '').trim();
    const chosenIds = Array.isArray(answerPayload?.selectedOptionIds)
      ? answerPayload.selectedOptionIds.map((id) => String(id).trim())
      : [];
    const correctIds = Array.isArray(question.answerKey?.correctOptionIds)
      ? question.answerKey.correctOptionIds.map((id) => String(id).trim())
      : [];
    const wrongSelectedOptionIds = chosenIds.filter((id) => !correctIds.includes(id));
    const missedOptionIds = correctIds.filter((id) => !chosenIds.includes(id));

    let chosenWrongReason = '';
    if (!isCorrect) {
      if (chosenId && distractorRationales[chosenId]) {
        chosenWrongReason = distractorRationales[chosenId];
      } else if (question.questionType === 'multi_select') {
        const parts = [];
        if (wrongSelectedOptionIds.length) {
          parts.push(
            `Incorrect option(s) selected: ${wrongSelectedOptionIds
              .map((id) => distractorRationales[id] || id)
              .join('; ')}`
          );
        }
        if (missedOptionIds.length) {
          parts.push(`Missed required option(s): ${missedOptionIds.length} valid choice(s) were omitted.`);
        }
        chosenWrongReason = parts.join(' ');
      } else if (failedCriteria.length > 0) {
        chosenWrongReason =
          evalDetails?.reason ||
          `Failed rubric criteria: ${failedCriteria.map((c) => c.label).join('; ')}`;
      } else if (!chosenId && !answerPayload?.code && !answerPayload?.text && chosenIds.length === 0) {
        chosenWrongReason = 'No answer was submitted for this question.';
      }
    }

    return {
      questionId: question.id,
      order: attemptQuestion.questionOrder,
      topicSlug: question.topicSlug,
      topicName: topicMeta.name || question.topicSlug,
      difficulty: question.difficulty,
      questionType: question.questionType,
      prompt: snapshot?.prompt || question.prompt,
      codeSnippet: snapshot?.codeSnippet ?? (question.codeSnippet || ''),
      language: snapshot?.language || question.language || '',
      options: displayOptions,
      answerKey: question.answerKey,
      explanation: question.explanation || '',
      whyCorrect: question.explanation || '',
      whyIncorrect: chosenWrongReason,
      distractorRationales,
      chosenWrongReason,
      conceptSummary: packet.conceptSummary,
      commonMistakes: packet.commonMistakes,
      practicalExample: packet.practicalExample,
      practiceQuestion: packet.practiceQuestion,
      learningResources: packet.learningResources,
      topicReference: packet.topicReference,
      sourceTitle: question.sourceTitle || '',
      sourceUrl: question.sourceUrl || '',
      publishedAt: question.publishedAt || null,
      verifiedAt: question.verifiedAt || null,
      expiresAt: question.expiresAt || null,
      isTimeSensitive: Boolean(question.isTimeSensitive),
      failedCriteria,
      wrongSelectedOptionIds,
      missedOptionIds,
      scoringWeight: Number(attemptQuestion.scoringWeight || question.scoringWeight || 1),
      userAnswer: answerPayload,
      isFlagged: Boolean(resp?.isFlagged),
      isCorrect,
      scoreRatio: Number(resp?.scoreRatio ?? 0),
      pointsEarned: Number(resp?.pointsEarned ?? 0),
      pointsPossible: Number(resp?.pointsPossible ?? attemptQuestion.scoringWeight ?? 1),
      evaluationDetails: evalDetails,
    };
  });
}
