import { createHash } from 'node:crypto';
import { isQuestionEligibleNow } from '../lib/assessmentDb.js';

const ALL_DIFFICULTY_MODES = ['beginner', 'intermediate', 'advanced', 'comprehensive'];

function seededUnitFloat(seed, salt) {
  const digest = createHash('sha256').update(`${seed}:${salt}`).digest();
  // Use top 48 bits for uniform [0, 1) float
  const high = digest.readUInt32BE(0);
  const low = digest.readUInt16BE(4);
  return (high * 0x10000 + low) / 0x1000000000000;
}

function shuffleArray(items = [], seed = '') {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const r = seed ? seededUnitFloat(seed, `shuffle:${i}:${arr[i]?.id || i}`) : Math.random();
    const j = Math.floor(r * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function round2(num) {
  return Math.round((Number(num) + Number.EPSILON) * 100) / 100;
}

/**
 * Generates a deterministic or pseudo-random option display permutation per attempt
 * while keeping canonical option.id values immutable so grading and snapshots never drift.
 */
export function buildOptionOrderForQuestion(question, seed = '') {
  const opts = Array.isArray(question?.options) ? question.options : [];
  if (opts.length <= 1) return opts.map((o) => String(o.id));
  const shuffled = shuffleArray(opts, seed ? `${seed}:opts:${question.id}` : '');
  return shuffled.map((o) => String(o.id));
}

export function buildAttemptQuestionItem(question, seed = '') {
  const baseOptions = Array.isArray(question?.options) ? question.options : [];
  const optionOrder = buildOptionOrderForQuestion(question, seed);
  const byId = new Map(baseOptions.map((o) => [String(o.id), o]));
  const orderedOptions = optionOrder.map((id) => byId.get(id)).filter(Boolean);

  return {
    questionId: question.id,
    optionOrder,
    questionSnapshot: baseOptions.length > 0
      ? {
          prompt: question.prompt,
          codeSnippet: question.codeSnippet || '',
          language: question.language || question?.evaluationConfig?.language || '',
          options: orderedOptions,
          topicSlug: question.topicSlug,
          difficulty: question.difficulty,
          questionType: question.questionType,
        }
      : {
          prompt: question.prompt,
          codeSnippet: question.codeSnippet || '',
          language: question.language || question?.evaluationConfig?.language || '',
          options: [],
          topicSlug: question.topicSlug,
          difficulty: question.difficulty,
          questionType: question.questionType,
        },
  };
}

/**
 * Selects non-repeated reviewed active questions with 4-tier anti-repetition priority:
 *   0. Never seen by the user
 *   1. Previously missed questions after at least one intervening attempt
 *   2. Older previously answered questions (oldest first)
 *   3. Immediately repeated questions (only when tiers 0-2 are exhausted)
 * Balances topic diversity and difficulty tiers cleanly and returns exhaustion metadata.
 */
export function selectQuestionsWithMetadata({
  skill,
  questionPool = [],
  difficultyMode = 'comprehensive',
  requestedCount = null,
  recentlySeenQuestionIds = new Set(),
  userQuestionHistory = null,
  selectionSeed = '',
  now = new Date(),
} = {}) {
  const activeReviewed = (questionPool || []).filter(
    (q) => q.skillId === skill.id && isQuestionEligibleNow(q, now)
  );

  if (activeReviewed.length === 0) {
    return {
      questions: [],
      selectionMeta: {
        difficultyMode,
        requestedCount: requestedCount || 0,
        selectedCount: 0,
        tierCounts: { neverSeen: 0, missedAfterInterval: 0, olderSeen: 0, immediateRepeat: 0 },
        poolSizeForMode: 0,
        poolExhausted: true,
        repeatWarning: false,
        poolNotice: `No active reviewed questions are currently available for ${skill?.name || 'this skill'}.`,
      },
    };
  }

  const historyMap = new Map();
  if (userQuestionHistory instanceof Map) {
    for (const [qid, h] of userQuestionHistory.entries()) {
      historyMap.set(qid, h);
    }
  } else if (userQuestionHistory && typeof userQuestionHistory === 'object') {
    for (const [qid, h] of Object.entries(userQuestionHistory)) {
      historyMap.set(qid, h);
    }
  }

  const seenSet = recentlySeenQuestionIds instanceof Set
    ? recentlySeenQuestionIds
    : new Set(recentlySeenQuestionIds || []);
  for (const qid of seenSet) {
    if (!historyMap.has(qid)) {
      historyMap.set(qid, {
        seenCount: 1,
        attemptsSinceLastSeen: 0,
        lastSeenAt: null,
        lastIsCorrect: true,
        incorrectCount: 0,
      });
    }
  }

  const getPriorityTier = (q) => {
    const h = historyMap.get(q.id);
    if (!h || Number(h.seenCount || 0) === 0) return 0; // Never seen
    const interval = h.attemptsSinceLastSeen ?? 0;
    if (interval >= 1 && h.lastIsCorrect === false) return 1; // Missed previously after interval
    if (interval >= 1) return 2; // Older previously answered
    return 3; // Immediately repeated (in previous attempt)
  };

  const getTieOrder = (q) => {
    if (selectionSeed) {
      return seededUnitFloat(selectionSeed, `pick:${q.id}`);
    }
    return Math.random();
  };

  const tierLabels = ['neverSeen', 'missedAfterInterval', 'olderSeen', 'immediateRepeat'];
  const tierCounts = { neverSeen: 0, missedAfterInterval: 0, olderSeen: 0, immediateRepeat: 0 };

  const prioritizeByTierAndTopic = (pool, target) => {
    if (!pool.length || target <= 0) return [];
    const tieScoreById = new Map(pool.map((q) => [q.id, getTieOrder(q)]));
    const remaining = [...pool];
    const picked = [];
    const pickedIds = new Set();
    const topicCounts = new Map();

    while (picked.length < target && remaining.length > 0) {
      remaining.sort((a, b) => {
        const tierA = getPriorityTier(a);
        const tierB = getPriorityTier(b);
        if (tierA !== tierB) return tierA - tierB;

        const topicA = topicCounts.get(a.topicSlug) || 0;
        const topicB = topicCounts.get(b.topicSlug) || 0;
        if (topicA !== topicB) return topicA - topicB;

        const histA = historyMap.get(a.id);
        const histB = historyMap.get(b.id);
        const ageA = histA?.attemptsSinceLastSeen ?? Infinity;
        const ageB = histB?.attemptsSinceLastSeen ?? Infinity;
        if (ageA !== ageB) return ageB - ageA; // Older first

        const timeA = histA?.lastSeenAt ? new Date(histA.lastSeenAt).getTime() : 0;
        const timeB = histB?.lastSeenAt ? new Date(histB.lastSeenAt).getTime() : 0;
        if (timeA !== timeB) return timeA - timeB; // Earliest timestamp first

        return (tieScoreById.get(a.id) || 0) - (tieScoreById.get(b.id) || 0);
      });

      const candidate = remaining.shift();
      if (!candidate || pickedIds.has(candidate.id)) continue;
      pickedIds.add(candidate.id);
      picked.push(candidate);
      topicCounts.set(candidate.topicSlug, (topicCounts.get(candidate.topicSlug) || 0) + 1);
      const t = getPriorityTier(candidate);
      tierCounts[tierLabels[t]] += 1;
    }

    return picked;
  };

  let picked = [];
  let desiredTotal = 0;
  let poolSizeForMode = activeReviewed.length;

  if (difficultyMode && difficultyMode !== 'comprehensive') {
    const tierPool = activeReviewed.filter((q) => q.difficulty === difficultyMode);
    poolSizeForMode = tierPool.length;
    desiredTotal = Math.min(
      tierPool.length,
      requestedCount || Math.min(6, Math.max(4, tierPool.length))
    );
    picked = prioritizeByTierAndTopic(tierPool, desiredTotal);
  } else {
    // Comprehensive mode: balanced mix across beginner, intermediate, advanced
    desiredTotal = Math.min(activeReviewed.length, requestedCount || skill.defaultQuestionCount || 8);
    const beginnerPool = activeReviewed.filter((q) => q.difficulty === 'beginner');
    const intermediatePool = activeReviewed.filter((q) => q.difficulty === 'intermediate');
    const advancedPool = activeReviewed.filter((q) => q.difficulty === 'advanced');

    const pickedIds = new Set();
    const addBatch = (pool, count) => {
      const chosen = prioritizeByTierAndTopic(
        pool.filter((q) => !pickedIds.has(q.id)),
        count
      );
      for (const q of chosen) {
        if (!pickedIds.has(q.id)) {
          pickedIds.add(q.id);
          picked.push(q);
        }
      }
    };

    const begQuota = Math.min(beginnerPool.length, Math.max(1, Math.round(desiredTotal * 0.35)));
    const intQuota = Math.min(intermediatePool.length, Math.max(1, Math.round(desiredTotal * 0.4)));
    const advQuota = Math.min(advancedPool.length, Math.max(1, desiredTotal - begQuota - intQuota));

    addBatch(beginnerPool, begQuota);
    addBatch(intermediatePool, intQuota);
    addBatch(advancedPool, advQuota);

    if (picked.length < desiredTotal) {
      addBatch(
        activeReviewed.filter((q) => !pickedIds.has(q.id)),
        desiredTotal - picked.length
      );
    }

    const diffRank = { beginner: 1, intermediate: 2, advanced: 3 };
    picked = picked
      .slice(0, desiredTotal)
      .sort((a, b) => (diffRank[a.difficulty] || 9) - (diffRank[b.difficulty] || 9));
  }

  const repeatWarning = tierCounts.immediateRepeat > 0;
  const poolExhausted =
    repeatWarning ||
    (Number(requestedCount || 0) > 0 && picked.length < Number(requestedCount));

  let poolNotice = null;
  if (repeatWarning) {
    poolNotice = `Question pool notice for ${skill?.name || 'this skill'} (${difficultyMode}): ${tierCounts.immediateRepeat} question(s) from your recent attempt were included because unseen and spaced-review questions were exhausted (${poolSizeForMode} available in this tier).`;
  } else if (poolExhausted) {
    poolNotice = `Pool currently contains ${poolSizeForMode} active reviewed question(s) for ${skill?.name || 'this skill'} (${difficultyMode}).`;
  }

  return {
    questions: picked,
    selectionMeta: {
      difficultyMode,
      requestedCount: Number(requestedCount || desiredTotal),
      selectedCount: picked.length,
      tierCounts,
      poolSizeForMode,
      poolExhausted,
      repeatWarning,
      poolNotice,
    },
  };
}

export function selectQuestionsForAttempt(params = {}) {
  return selectQuestionsWithMetadata(params).questions;
}

export function recommendNextDifficultyLevel(difficultyProgress = {}) {
  if (difficultyProgress?.advanced?.passed) return 'comprehensive';
  if (difficultyProgress?.intermediate?.passed) return 'advanced';
  if (difficultyProgress?.beginner?.passed) return 'intermediate';
  return 'beginner';
}

export function experienceBaselineDifficulty(experienceLevel = '') {
  switch (String(experienceLevel || '').toLowerCase()) {
    case 'senior':
    case 'lead':
      return 'advanced';
    case 'mid':
      return 'intermediate';
    case 'student':
    case 'entry':
    default:
      return 'beginner';
  }
}

/**
 * Combines declared experience baseline AND verified prior attempt performance
 * so difficulty recommendations adapt accurately over time.
 */
export function recommendDifficultyForSkill({
  experienceLevel = '',
  difficultyProgress = {},
  skillResults = [],
} = {}) {
  const baseline = experienceBaselineDifficulty(experienceLevel);
  const modes = ['comprehensive', 'advanced', 'intermediate', 'beginner'];
  const hasAnyAttempt = modes.some((m) => (difficultyProgress?.[m]?.attemptsCount || 0) > 0) || (skillResults || []).length > 0;

  if (!hasAnyAttempt) {
    return {
      recommendedDifficulty: baseline,
      reason: experienceLevel
        ? `Recommended from your ${experienceLevel} experience level.`
        : 'Starting difficulty tailored for initial calibration.',
      source: 'experience',
    };
  }

  if (difficultyProgress?.comprehensive?.passed) {
    return {
      recommendedDifficulty: 'comprehensive',
      reason: 'You passed Comprehensive mastery; retake Comprehensive to maintain proficiency.',
      source: 'performance',
    };
  }
  if (difficultyProgress?.advanced?.passed && Number(difficultyProgress.advanced.bestScorePercent || 0) >= 75) {
    return {
      recommendedDifficulty: 'comprehensive',
      reason: `Strong Advanced score (${difficultyProgress.advanced.bestScorePercent}%) unlocks Comprehensive assessment.`,
      source: 'performance',
    };
  }
  if (difficultyProgress?.intermediate?.passed && Number(difficultyProgress.intermediate.bestScorePercent || 0) >= 75) {
    return {
      recommendedDifficulty: 'advanced',
      reason: `Passed Intermediate (${difficultyProgress.intermediate.bestScorePercent}%); ready to step up to Advanced.`,
      source: 'performance',
    };
  }
  if (difficultyProgress?.beginner?.passed && Number(difficultyProgress.beginner.bestScorePercent || 0) >= 75) {
    return {
      recommendedDifficulty: 'intermediate',
      reason: `Passed Beginner (${difficultyProgress.beginner.bestScorePercent}%); ready to advance to Intermediate.`,
      source: 'performance',
    };
  }

  // Check if recent attempt struggled badly (< 40%) and step down from advanced/intermediate
  const sortedResults = [...(skillResults || [])].sort(
    (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
  );
  const latest = sortedResults[0];
  if (latest && Number(latest.scorePercent) < 40) {
    if (difficultyProgress?.advanced?.attemptsCount > 0 && !difficultyProgress.advanced.passed) {
      return {
        recommendedDifficulty: 'intermediate',
        reason: 'Stepping down to Intermediate to consolidate core fundamentals before Advanced.',
        source: 'performance',
      };
    }
    if (difficultyProgress?.intermediate?.attemptsCount > 0 && !difficultyProgress.intermediate.passed) {
      return {
        recommendedDifficulty: 'beginner',
        reason: 'Stepping down to Beginner to strengthen foundational concepts first.',
        source: 'performance',
      };
    }
  }

  const nextFromProgress = recommendNextDifficultyLevel(difficultyProgress);
  const rank = { beginner: 1, intermediate: 2, advanced: 3, comprehensive: 4 };
  const chosen = (rank[nextFromProgress] || 1) >= (rank[baseline] || 1) ? nextFromProgress : baseline;
  return {
    recommendedDifficulty: chosen,
    reason: 'Based on your experience profile and recent assessment results.',
    source: 'combined',
  };
}

export function computeDifficultyProgressForSkill({
  skillId,
  attempts = [],
  results = [],
  storedProgressRows = [],
} = {}) {
  const resultByAttemptId = new Map((results || []).map((r) => [r.attemptId, r]));
  const storedByMode = new Map(
    (storedProgressRows || [])
      .filter((p) => !skillId || p.skillId === skillId)
      .map((p) => [p.difficultyMode, p])
  );

  const submittedByMode = new Map();
  for (const att of attempts || []) {
    if (skillId && att.skillId !== skillId) continue;
    if (att.status !== 'submitted') continue;
    const res = resultByAttemptId.get(att.id);
    if (!res) continue;
    const mode = att.difficultyMode || 'comprehensive';
    if (!submittedByMode.has(mode)) submittedByMode.set(mode, []);
    submittedByMode.get(mode).push({ attempt: att, result: res });
  }

  const progress = {};
  for (const mode of ALL_DIFFICULTY_MODES) {
    const entries = (submittedByMode.get(mode) || []).sort(
      (a, b) => new Date(b.attempt.submittedAt || b.result.createdAt) - new Date(a.attempt.submittedAt || a.result.createdAt)
    );
    const stored = storedByMode.get(mode) || null;

    if (entries.length === 0 && (!stored || stored.attemptsCount === 0)) {
      progress[mode] = {
        difficultyMode: mode,
        attemptsCount: 0,
        bestScorePercent: null,
        latestScorePercent: null,
        bestProficiencyLevel: null,
        latestProficiencyLevel: null,
        passed: false,
        passedAt: null,
        lastAttemptedAt: null,
        previousAttempts: [],
      };
      continue;
    }

    if (entries.length > 0) {
      const latestEntry = entries[0];
      const bestEntry = entries.reduce((best, cur) =>
        Number(cur.result.scorePercent) >= Number(best.result.scorePercent) ? cur : best
      );
      const passedEntries = entries.filter((e) => Boolean(e.result.passed));
      progress[mode] = {
        difficultyMode: mode,
        attemptsCount: Math.max(entries.length, Number(stored?.attemptsCount || 0)),
        bestAttemptId: bestEntry.attempt.id,
        latestAttemptId: latestEntry.attempt.id,
        bestScorePercent: round2(bestEntry.result.scorePercent),
        latestScorePercent: round2(latestEntry.result.scorePercent),
        bestProficiencyLevel: bestEntry.result.proficiencyLevel,
        latestProficiencyLevel: latestEntry.result.proficiencyLevel,
        passed: passedEntries.length > 0 || Boolean(stored?.passed),
        passedAt: stored?.passedAt || passedEntries[passedEntries.length - 1]?.attempt.submittedAt || null,
        lastAttemptedAt: latestEntry.attempt.submittedAt || latestEntry.result.createdAt,
        previousAttempts: entries.slice(0, 10).map((e) => ({
          attemptId: e.attempt.id,
          resultId: e.result.id,
          attemptNumber: e.attempt.attemptNumber,
          scorePercent: round2(e.result.scorePercent),
          proficiencyLevel: e.result.proficiencyLevel,
          passed: Boolean(e.result.passed),
          durationSeconds: e.result.durationSeconds ?? e.attempt.durationSeconds ?? 0,
          submittedAt: e.attempt.submittedAt || e.result.createdAt,
        })),
      };
    } else {
      progress[mode] = {
        difficultyMode: mode,
        attemptsCount: Number(stored.attemptsCount || 0),
        bestAttemptId: stored.bestAttemptId || null,
        latestAttemptId: stored.latestAttemptId || null,
        bestScorePercent: stored.bestScorePercent,
        latestScorePercent: stored.latestScorePercent,
        bestProficiencyLevel: stored.bestProficiencyLevel,
        latestProficiencyLevel: stored.latestProficiencyLevel,
        passed: Boolean(stored.passed),
        passedAt: stored.passedAt || null,
        lastAttemptedAt: stored.lastAttemptedAt || null,
        previousAttempts: [],
      };
    }
  }

  return progress;
}

/**
 * Merges assessed skills cleanly into Career Profile `skills` groups without deleting existing skills.
 */
export function mergeSelectedSkillsIntoCareerProfile(existingProfile = {}, selectedSkills = [], categoriesById = new Map()) {
  const existingGroups = Array.isArray(existingProfile?.skills) ? structuredClone(existingProfile.skills) : [];
  const groupByCatKey = new Map();

  for (const g of existingGroups) {
    const cat = String(g?.category || 'Skills').trim() || 'Skills';
    const entries = Array.isArray(g?.entries) && g.entries.length > 0
      ? [...g.entries]
      : (g?.items || []).map((name) => ({ name, level: '', yearsOfExperience: null }));
    groupByCatKey.set(cat.toLowerCase(), {
      id: g?.id || cat.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      category: cat,
      items: entries.map((e) => e.name),
      entries,
    });
  }

  for (const skill of selectedSkills || []) {
    const catMeta = categoriesById.get(skill.categoryId);
    const groupCategory = skill.skillKind === 'non_technical'
      ? 'Soft Skills'
      : catMeta?.name || 'Technical Skills';
    const key = groupCategory.toLowerCase();

    if (!groupByCatKey.has(key)) {
      groupByCatKey.set(key, {
        id: key.replace(/[^a-z0-9]+/g, '-'),
        category: groupCategory,
        items: [],
        entries: [],
      });
    }

    const group = groupByCatKey.get(key);
    const hasSkill = group.items.some((i) => String(i).toLowerCase() === skill.name.toLowerCase());
    if (!hasSkill) {
      group.items.push(skill.name);
      group.entries.push({ name: skill.name, level: '', yearsOfExperience: null });
    }
  }

  return Array.from(groupByCatKey.values());
}

/**
 * Aggregates honest user-level analytics and chart datasets strictly from real assessment results.
 * Never fabricates scores for pending/unattempted skills.
 */
export function computeOverallAnalytics({
  requirements = [],
  results = [],
  attempts = [],
  difficultyProgressRows = [],
  skillsById = new Map(),
  categoriesById = new Map(),
  experienceLevel = '',
} = {}) {
  const attemptById = new Map((attempts || []).map((a) => [a.id, a]));
  const enrichedRequirements = (requirements || []).map((req) => {
    const skill = skillsById.get(req.skillId) || null;
    const category = skill ? categoriesById.get(skill.categoryId) || null : null;
    const versionMismatch = Boolean(
      skill && req.status === 'completed' && Number(req.requiredVersion) < Number(skill.assessmentVersion)
    );
    const cooldownActive = Boolean(
      req.nextRetakeEligibleAt && new Date(req.nextRetakeEligibleAt).getTime() > Date.now()
    );
    const cooldownRemainingSeconds = cooldownActive
      ? Math.max(0, Math.ceil((new Date(req.nextRetakeEligibleAt).getTime() - Date.now()) / 1000))
      : 0;
    const skillResults = (results || []).filter((r) => r.skillId === req.skillId);
    const difficultyProgress = computeDifficultyProgressForSkill({
      skillId: req.skillId,
      attempts,
      results,
      storedProgressRows: difficultyProgressRows,
    });
    const recommendedNextLevel = recommendNextDifficultyLevel(difficultyProgress);
    const recommendation = recommendDifficultyForSkill({
      experienceLevel,
      difficultyProgress,
      skillResults,
    });

    return {
      ...req,
      skill: skill
        ? {
            id: skill.id,
            slug: skill.slug,
            name: skill.name,
            skillKind: skill.skillKind,
            track: skill.track || category?.track || 'skill',
            categoryId: skill.categoryId,
            categoryName: category?.name || '',
            passingScorePercent: skill.passingScorePercent,
            defaultTimeLimitSeconds: skill.defaultTimeLimitSeconds,
            defaultQuestionCount: skill.defaultQuestionCount,
            assessmentVersion: skill.assessmentVersion,
            supportedDifficulties: skill.supportedDifficulties,
            supportedQuestionTypes: skill.supportedQuestionTypes,
            topics: skill.topics,
          }
        : null,
      difficultyProgress,
      recommendedNextLevel,
      recommendedDifficulty: recommendation.recommendedDifficulty,
      recommendationReason: recommendation.reason,
      newVersionAvailable: versionMismatch,
      canRetake: !cooldownActive,
      cooldownRemainingSeconds,
    };
  });

  const completedCount = enrichedRequirements.filter((r) => r.status === 'completed').length;
  const failedCount = enrichedRequirements.filter((r) => r.status === 'failed').length;
  const inProgressCount = enrichedRequirements.filter((r) => r.status === 'in_progress').length;
  const pendingCount = enrichedRequirements.filter((r) => r.status === 'pending').length;

  const assessedReqs = enrichedRequirements.filter((r) => r.bestScorePercent !== null && r.bestScorePercent !== undefined);
  const averageBestScore = assessedReqs.length > 0
    ? round2(assessedReqs.reduce((acc, r) => acc + Number(r.bestScorePercent), 0) / assessedReqs.length)
    : null;

  // Topic & Difficulty aggregate across latest result per assessed skill (or all submitted results)
  const latestResultBySkill = new Map();
  for (const r of [...(results || [])].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))) {
    if (!latestResultBySkill.has(r.skillId)) {
      latestResultBySkill.set(r.skillId, r);
    }
  }

  const topicMap = new Map();
  const diffMap = new Map();
  for (const res of latestResultBySkill.values()) {
    const skillName = skillsById.get(res.skillId)?.name || 'Skill';
    for (const tb of res.topicBreakdown || []) {
      const key = `${res.skillId}:${tb.topicSlug}`;
      topicMap.set(key, {
        skillId: res.skillId,
        skillName,
        topicSlug: tb.topicSlug,
        topicName: tb.topicName,
        scorePercent: Number(tb.scorePercent) || 0,
        earnedPoints: Number(tb.earnedPoints) || 0,
        maxPoints: Number(tb.maxPoints) || 0,
      });
    }
    for (const db of res.difficultyBreakdown || []) {
      const cur = diffMap.get(db.difficulty) || {
        difficulty: db.difficulty,
        earnedPoints: 0,
        maxPoints: 0,
        totalQuestions: 0,
        correctCount: 0,
      };
      cur.earnedPoints += Number(db.earnedPoints) || 0;
      cur.maxPoints += Number(db.maxPoints) || 0;
      cur.totalQuestions += Number(db.totalQuestions) || 0;
      cur.correctCount += Number(db.correctCount) || 0;
      diffMap.set(db.difficulty, cur);
    }
  }

  const allTopicsPerformance = Array.from(topicMap.values());
  const strongestAreas = [...allTopicsPerformance]
    .filter((t) => t.scorePercent >= 70)
    .sort((a, b) => b.scorePercent - a.scorePercent)
    .slice(0, 6);

  const improvementAreas = [...allTopicsPerformance]
    .filter((t) => t.scorePercent < 70)
    .sort((a, b) => a.scorePercent - b.scorePercent)
    .slice(0, 6);

  const skillScoresChart = assessedReqs.map((req) => ({
    skillId: req.skillId,
    skillName: req.skill?.name || 'Skill',
    bestScorePercent: Number(req.bestScorePercent),
    latestScorePercent: Number(req.latestScorePercent ?? req.bestScorePercent),
    proficiencyLevel: req.bestProficiencyLevel || 'Foundation',
    status: req.status,
  }));

  const diffRank = { beginner: 1, intermediate: 2, advanced: 3 };
  const difficultyChart = Array.from(diffMap.values())
    .sort((a, b) => (diffRank[a.difficulty] || 9) - (diffRank[b.difficulty] || 9))
    .map((d) => ({
      difficulty: d.difficulty,
      scorePercent: d.maxPoints > 0 ? round2((d.earnedPoints / d.maxPoints) * 100) : 0,
      correctCount: d.correctCount,
      totalQuestions: d.totalQuestions,
    }));

  const historyTimeline = [...(results || [])]
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
    .slice(-20)
    .map((r) => ({
      resultId: r.id,
      attemptId: r.attemptId,
      skillId: r.skillId,
      skillName: skillsById.get(r.skillId)?.name || 'Skill',
      difficultyMode: attemptById.get(r.attemptId)?.difficultyMode || 'comprehensive',
      scorePercent: Number(r.scorePercent),
      proficiencyLevel: r.proficiencyLevel,
      passed: Boolean(r.passed),
      assessmentVersion: r.assessmentVersion,
      createdAt: r.createdAt,
    }));

  return {
    requirements: enrichedRequirements,
    summary: {
      totalSelectedSkills: enrichedRequirements.length,
      completedCount,
      failedCount,
      inProgressCount,
      pendingCount,
      assessedSkillsCount: assessedReqs.length,
      totalSubmittedAttempts: (results || []).length,
      averageBestScore,
      overallProficiency:
        averageBestScore === null
          ? null
          : averageBestScore >= 85
            ? 'Advanced'
            : averageBestScore >= 65
              ? 'Proficient'
              : averageBestScore >= 40
                ? 'Developing'
                : 'Foundation',
    },
    strongestAreas,
    improvementAreas,
    charts: {
      skillScores: skillScoresChart,
      difficultyPerformance: difficultyChart,
      topicMastery: allTopicsPerformance.slice(0, 12),
      scoreHistory: historyTimeline,
    },
  };
}
