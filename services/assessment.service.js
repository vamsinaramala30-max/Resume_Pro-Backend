function shuffleArray(items = []) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function round2(num) {
  return Math.round((Number(num) + Number.EPSILON) * 100) / 100;
}

/**
 * Selects non-repeated reviewed active questions for an attempt.
 * - Filters strictly to `isActive && reviewStatus === 'reviewed'`
 * - Avoids recently-seen questions from prior attempts when extra questions exist
 * - Balances topic diversity and difficulty tiers cleanly
 */
export function selectQuestionsForAttempt({
  skill,
  questionPool = [],
  difficultyMode = 'comprehensive',
  requestedCount = null,
  recentlySeenQuestionIds = new Set(),
} = {}) {
  const activeReviewed = (questionPool || []).filter(
    (q) => q.skillId === skill.id && q.isActive !== false && q.reviewStatus === 'reviewed'
  );

  if (activeReviewed.length === 0) return [];

  const seenSet = recentlySeenQuestionIds instanceof Set
    ? recentlySeenQuestionIds
    : new Set(recentlySeenQuestionIds || []);

  const prioritizeUnseenAndTopicDiversity = (pool, target) => {
    const unseen = shuffleArray(pool.filter((q) => !seenSet.has(q.id)));
    const seen = shuffleArray(pool.filter((q) => seenSet.has(q.id)));
    const ordered = [...unseen, ...seen];

    const picked = [];
    const pickedIds = new Set();
    const topicCounts = new Map();

    // First pass: strictly prioritize unseen questions first, then balance round-robin across topics
    const remaining = [...ordered];
    while (picked.length < target && remaining.length > 0) {
      remaining.sort((a, b) => {
        const aSeen = seenSet.has(a.id) ? 1 : 0;
        const bSeen = seenSet.has(b.id) ? 1 : 0;
        if (aSeen !== bSeen) return aSeen - bSeen;
        return (topicCounts.get(a.topicSlug) || 0) - (topicCounts.get(b.topicSlug) || 0);
      });
      const candidate = remaining.shift();
      if (!candidate || pickedIds.has(candidate.id)) continue;
      pickedIds.add(candidate.id);
      picked.push(candidate);
      topicCounts.set(candidate.topicSlug, (topicCounts.get(candidate.topicSlug) || 0) + 1);
    }

    return picked;
  };

  if (difficultyMode && difficultyMode !== 'comprehensive') {
    const tierPool = activeReviewed.filter((q) => q.difficulty === difficultyMode);
    const desired = Math.min(
      tierPool.length,
      requestedCount || Math.min(6, Math.max(4, tierPool.length))
    );
    return prioritizeUnseenAndTopicDiversity(tierPool, desired);
  }

  // Comprehensive mode: balanced mix across beginner, intermediate, advanced
  const defaultTarget = Math.min(activeReviewed.length, requestedCount || skill.defaultQuestionCount || 8);
  const beginnerPool = activeReviewed.filter((q) => q.difficulty === 'beginner');
  const intermediatePool = activeReviewed.filter((q) => q.difficulty === 'intermediate');
  const advancedPool = activeReviewed.filter((q) => q.difficulty === 'advanced');

  const picked = [];
  const pickedIds = new Set();

  const addBatch = (pool, count) => {
    const chosen = prioritizeUnseenAndTopicDiversity(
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

  const begQuota = Math.min(beginnerPool.length, Math.max(1, Math.round(defaultTarget * 0.35)));
  const intQuota = Math.min(intermediatePool.length, Math.max(1, Math.round(defaultTarget * 0.4)));
  const advQuota = Math.min(advancedPool.length, Math.max(1, defaultTarget - begQuota - intQuota));

  addBatch(beginnerPool, begQuota);
  addBatch(intermediatePool, intQuota);
  addBatch(advancedPool, advQuota);

  if (picked.length < defaultTarget) {
    addBatch(
      activeReviewed.filter((q) => !pickedIds.has(q.id)),
      defaultTarget - picked.length
    );
  }

  const diffRank = { beginner: 1, intermediate: 2, advanced: 3 };
  return picked
    .slice(0, defaultTarget)
    .sort((a, b) => (diffRank[a.difficulty] || 9) - (diffRank[b.difficulty] || 9));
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
  skillsById = new Map(),
  categoriesById = new Map(),
} = {}) {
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

    return {
      ...req,
      skill: skill
        ? {
            id: skill.id,
            slug: skill.slug,
            name: skill.name,
            skillKind: skill.skillKind,
            domainSlug: skill.domainSlug || 'software-development',
            categoryId: skill.categoryId,
            categoryName: category?.name || '',
            description: skill.description || '',
            assessmentEligible: skill.assessmentEligible !== false,
            passingScorePercent: skill.passingScorePercent,
            defaultTimeLimitSeconds: skill.defaultTimeLimitSeconds,
            defaultQuestionCount: skill.defaultQuestionCount,
            assessmentVersion: skill.assessmentVersion,
            supportedDifficulties: skill.supportedDifficulties,
            supportedQuestionTypes: skill.supportedQuestionTypes,
            topics: skill.topics,
          }
        : null,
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
