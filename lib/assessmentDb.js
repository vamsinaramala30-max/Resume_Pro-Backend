import { v4 as uuidv4 } from 'uuid';
import supabaseAdmin from '../config/supabase.js';
import AppError from '../shared/errors/AppError.js';
import { DEFAULT_PROFICIENCY_THRESHOLDS } from '../data/assessmentCatalog/categories.js';

function assertDb(client = supabaseAdmin) {
  if (!client) {
    throw new Error('Database is not configured. Check SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  }
}

export function isMissingAssessmentSchemaError(err) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    code === '42883' ||
    code === 'PGRST202' ||
    code === '42703' ||
    code === 'PGRST204' ||
    msg.includes('could not find the table') ||
    msg.includes('could not find the function') ||
    (msg.includes('relation') && msg.includes('does not exist'))
  );
}

export function wrapAssessmentDbError(err) {
  if (err instanceof AppError) return err;
  if (isMissingAssessmentSchemaError(err)) {
    return new AppError({
      statusCode: 503,
      code: 'ASSESSMENT_MIGRATION_REQUIRED',
      message:
        'Skill Assessment Engine database tables are not migrated yet. Please run migrations 010_skill_assessment_engine.sql through 015_seed_phase4_catalog_and_questions.sql in Supabase.',
      expose: true,
    });
  }
  return err;
}

export function isQuestionEligibleNow(question, now = new Date()) {
  if (!question || question.isActive === false || question.reviewStatus !== 'reviewed') {
    return false;
  }
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (question.expiresAt) {
    const expMs = new Date(question.expiresAt).getTime();
    if (!Number.isFinite(expMs) || expMs <= nowMs) return false;
  }
  if (question.isTimeSensitive) {
    if (!question.verifiedAt || !question.sourceUrl || !question.expiresAt) return false;
  }
  return true;
}

export const skillCategories = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      kind: row.kind,
      track: row.track || (row.kind === 'non_technical' && row.slug === 'general-readiness' ? 'general' : 'skill'),
      description: row.description || '',
      displayOrder: row.display_order || 0,
      isActive: Boolean(row.is_active),
    };
  },

  async listActive(client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('skill_categories')
      .select('*')
      .eq('is_active', true)
      .order('display_order', { ascending: true });
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },

  async findById(id, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('skill_categories')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },
};

export const skillCatalog = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      categoryId: row.category_id,
      skillKind: row.skill_kind || 'technical',
      track: row.track || 'skill',
      description: row.description || '',
      topics: Array.isArray(row.topics) ? row.topics : [],
      supportedQuestionTypes: Array.isArray(row.supported_question_types)
        ? row.supported_question_types
        : ['mcq', 'multi_select', 'conceptual', 'scenario'],
      supportedDifficulties: Array.isArray(row.supported_difficulties)
        ? row.supported_difficulties
        : ['beginner', 'intermediate', 'advanced'],
      defaultTimeLimitSeconds: Number(row.default_time_limit_seconds ?? 900),
      defaultQuestionCount: Number(row.default_question_count ?? 8),
      passingScorePercent: Number(row.passing_score_percent ?? 50),
      proficiencyThresholds: row.proficiency_thresholds || { ...DEFAULT_PROFICIENCY_THRESHOLDS },
      retakeCooldownMinutes: Number(row.retake_cooldown_minutes ?? 0),
      assessmentVersion: Number(row.assessment_version ?? 1),
      isActive: Boolean(row.is_active),
      displayOrder: Number(row.display_order ?? 0),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async listActive(client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('skill_catalog')
      .select('*')
      .eq('is_active', true)
      .order('display_order', { ascending: true });
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },

  async findById(id, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('skill_catalog')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },

  async findByIds(ids = [], client = supabaseAdmin) {
    if (!ids.length) return [];
    assertDb(client);
    const { data, error } = await client
      .from('skill_catalog')
      .select('*')
      .in('id', ids)
      .eq('is_active', true);
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },

  async upsertSkill(skillInput, client = supabaseAdmin) {
    assertDb(client);
    const skillId = skillInput.id || uuidv4();
    const topicsPayload = (skillInput.topics || []).map((t, idx) => ({
      id: t.id || uuidv4(),
      slug: t.slug,
      name: t.name,
      description: t.description || '',
      displayOrder: idx + 1,
    }));

    const { data, error } = await client
      .from('skill_catalog')
      .upsert(
        {
          id: skillId,
          slug: skillInput.slug,
          name: skillInput.name,
          category_id: skillInput.categoryId,
          skill_kind: skillInput.skillKind || 'technical',
          description: skillInput.description || '',
          topics: topicsPayload,
          supported_question_types: skillInput.supportedQuestionTypes,
          supported_difficulties: skillInput.supportedDifficulties || ['beginner', 'intermediate', 'advanced'],
          default_time_limit_seconds: skillInput.defaultTimeLimitSeconds ?? 900,
          default_question_count: skillInput.defaultQuestionCount ?? 8,
          passing_score_percent: skillInput.passingScorePercent ?? 50,
          proficiency_thresholds: skillInput.proficiencyThresholds || DEFAULT_PROFICIENCY_THRESHOLDS,
          retake_cooldown_minutes: skillInput.retakeCooldownMinutes ?? 0,
          assessment_version: skillInput.assessmentVersion ?? 1,
          is_active: skillInput.isActive !== false,
          display_order: skillInput.displayOrder ?? 99,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'slug' }
      )
      .select()
      .single();
    if (error) throw wrapAssessmentDbError(error);

    if (topicsPayload.length > 0) {
      const { error: topicErr } = await client.from('skill_topics').upsert(
        topicsPayload.map((t) => ({
          id: t.id,
          skill_id: data.id,
          slug: t.slug,
          name: t.name,
          description: t.description,
          display_order: t.displayOrder,
          is_active: true,
        })),
        { onConflict: 'skill_id,slug' }
      );
      if (topicErr) throw wrapAssessmentDbError(topicErr);
    }

    return this.mapRow(data);
  },
};

export const skillTopics = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      skillId: row.skill_id,
      slug: row.slug,
      name: row.name,
      description: row.description || '',
      displayOrder: Number(row.display_order || 0),
      isActive: Boolean(row.is_active),
    };
  },

  async listBySkill(skillId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('skill_topics')
      .select('*')
      .eq('skill_id', skillId)
      .eq('is_active', true)
      .order('display_order', { ascending: true });
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },
};

export const assessmentQuestions = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      skillId: row.skill_id,
      topicId: row.topic_id || null,
      topicSlug: row.topic_slug,
      difficulty: row.difficulty,
      questionType: row.question_type,
      track: row.track || 'skill',
      prompt: row.prompt,
      codeSnippet: row.code_snippet || '',
      language: row.language || '',
      options: Array.isArray(row.options) ? row.options : [],
      answerKey: row.answer_key || {},
      evaluationConfig: row.evaluation_config || {},
      explanation: row.explanation || '',
      distractorRationales: row.distractor_rationales && typeof row.distractor_rationales === 'object' ? row.distractor_rationales : {},
      conceptSummary: row.concept_summary || '',
      commonMistakes: Array.isArray(row.common_mistakes) ? row.common_mistakes : [],
      practicalExample: row.practical_example || '',
      practiceQuestion: row.practice_question || null,
      learningResources: Array.isArray(row.learning_resources) ? row.learning_resources : [],
      sourceTitle: row.source_title || '',
      sourceUrl: row.source_url || '',
      publishedAt: row.published_at || null,
      verifiedAt: row.verified_at || null,
      expiresAt: row.expires_at || null,
      isTimeSensitive: Boolean(row.is_time_sensitive),
      contentHash: row.content_hash || '',
      scoringWeight: Number(row.scoring_weight ?? 1),
      questionVersion: Number(row.question_version ?? 1),
      reviewStatus: row.review_status || 'reviewed',
      isActive: Boolean(row.is_active),
    };
  },

  async listActiveReviewedBySkill(skillId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('assessment_questions')
      .select('*')
      .eq('skill_id', skillId)
      .eq('is_active', true)
      .eq('review_status', 'reviewed');
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map((r) => this.mapRow(r)).filter((q) => isQuestionEligibleNow(q));
  },

  async findByIds(ids = [], client = supabaseAdmin) {
    if (!ids.length) return [];
    assertDb(client);
    const { data, error } = await client
      .from('assessment_questions')
      .select('*')
      .in('id', ids);
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },

  async createQuestion(q, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('assessment_questions')
      .insert([
        {
          id: q.id || uuidv4(),
          skill_id: q.skillId,
          topic_id: q.topicId || null,
          topic_slug: q.topicSlug,
          difficulty: q.difficulty,
          question_type: q.questionType,
          prompt: q.prompt,
          code_snippet: q.codeSnippet || '',
          language: q.language || '',
          options: q.options || [],
          answer_key: q.answerKey,
          evaluation_config: q.evaluationConfig || {},
          explanation: q.explanation || '',
          scoring_weight: q.scoringWeight ?? 1,
          question_version: q.questionVersion ?? 1,
          review_status: q.reviewStatus || 'reviewed',
          is_active: q.isActive !== false,
        },
      ])
      .select()
      .single();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },
};

export const userSkillRequirements = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      skillId: row.skill_id,
      source: row.source || 'onboarding',
      isRequired: Boolean(row.is_required),
      targetDifficulty: row.target_difficulty || 'comprehensive',
      status: row.status || 'pending',
      requiredVersion: Number(row.required_version ?? 1),
      latestAttemptId: row.latest_attempt_id || null,
      bestAttemptId: row.best_attempt_id || null,
      bestScorePercent: row.best_score_percent !== null && row.best_score_percent !== undefined ? Number(row.best_score_percent) : null,
      bestProficiencyLevel: row.best_proficiency_level || null,
      latestScorePercent: row.latest_score_percent !== null && row.latest_score_percent !== undefined ? Number(row.latest_score_percent) : null,
      latestProficiencyLevel: row.latest_proficiency_level || null,
      attemptsCount: Number(row.attempts_count ?? 0),
      isArchived: Boolean(row.is_archived),
      archivedAt: row.archived_at || null,
      completedAt: row.completed_at || null,
      nextRetakeEligibleAt: row.next_retake_eligible_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async listByUser(userId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('user_skill_requirements')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: true });
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },

  async findByUserAndSkill(userId, skillId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('user_skill_requirements')
      .select('*')
      .eq('user_id', userId)
      .eq('skill_id', skillId)
      .maybeSingle();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },

  /**
   * Idempotently inserts new skill requirements without invalidating or overwriting
   * any unrelated or already-completed assessment results.
   */
  async ensureSkillsForUser(
    userId,
    skills = [],
    {
      source = 'onboarding',
      isRequired = true,
      targetDifficulty = 'beginner',
      updateExistingDifficulty = false,
    } = {},
    client = supabaseAdmin
  ) {
    if (!skills.length) return this.listByUser(userId, client);
    assertDb(client);

    const existing = await this.listByUser(userId, client);
    const existingBySkillId = new Map(existing.map((r) => [r.skillId, r]));
    const missing = skills.filter((s) => !existingBySkillId.has(s.id));

    if (missing.length > 0) {
      const rows = missing.map((s) => ({
        id: uuidv4(),
        user_id: userId,
        skill_id: s.id,
        source,
        is_required: Boolean(isRequired),
        target_difficulty: targetDifficulty,
        status: 'pending',
        required_version: s.assessmentVersion || 1,
      }));
      const { error } = await client
        .from('user_skill_requirements')
        .upsert(rows, { onConflict: 'user_id,skill_id', ignoreDuplicates: true });
      if (error) throw wrapAssessmentDbError(error);
    }

    if (updateExistingDifficulty && targetDifficulty) {
      const pendingExistingIds = skills
        .map((s) => existingBySkillId.get(s.id))
        .filter((r) => r && r.status === 'pending' && r.attemptsCount === 0)
        .map((r) => r.id);
      if (pendingExistingIds.length > 0) {
        const { error: updErr } = await client
          .from('user_skill_requirements')
          .update({ target_difficulty: targetDifficulty, updated_at: new Date().toISOString() })
          .eq('user_id', userId)
          .in('id', pendingExistingIds);
        if (updErr) throw wrapAssessmentDbError(updErr);
      }
    }

    // Restore archived skills if user explicitly re-adds them
    const archivedExistingIds = skills
      .map((s) => existingBySkillId.get(s.id))
      .filter((r) => r && r.isArchived)
      .map((r) => r.id);
    if (archivedExistingIds.length > 0) {
      try {
        await client
          .from('user_skill_requirements')
          .update({ is_archived: false, archived_at: null, updated_at: new Date().toISOString() })
          .eq('user_id', userId)
          .in('id', archivedExistingIds);
      } catch {
        // Ignore if 013 column not applied yet
      }
    }

    return this.listByUser(userId, client);
  },

  async removePendingByUserAndSkill(userId, skillId, client = supabaseAdmin) {
    assertDb(client);
    const { data: priorAttempts, error: attErr } = await client
      .from('assessment_attempts')
      .select('id')
      .eq('user_id', userId)
      .eq('skill_id', skillId)
      .limit(1);
    if (attErr) throw wrapAssessmentDbError(attErr);
    if (Array.isArray(priorAttempts) && priorAttempts.length > 0) {
      return null;
    }

    const { data, error } = await client
      .from('user_skill_requirements')
      .delete()
      .eq('user_id', userId)
      .eq('skill_id', skillId)
      .eq('status', 'pending')
      .eq('attempts_count', 0)
      .select()
      .maybeSingle();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },

  async updateTargetDifficulty(userId, skillId, targetDifficulty, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('user_skill_requirements')
      .update({
        target_difficulty: targetDifficulty,
        updated_at: new Date().toISOString(),
      })
      .eq('user_id', userId)
      .eq('skill_id', skillId)
      .select()
      .maybeSingle();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },

  async setArchivedState(userId, skillId, isArchived, client = supabaseAdmin) {
    assertDb(client);
    const nowIso = new Date().toISOString();
    const { data, error } = await client
      .from('user_skill_requirements')
      .update({
        is_archived: Boolean(isArchived),
        archived_at: isArchived ? nowIso : null,
        updated_at: nowIso,
      })
      .eq('user_id', userId)
      .eq('skill_id', skillId)
      .select()
      .maybeSingle();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },
};

export const assessmentAttempts = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      requirementId: row.requirement_id,
      skillId: row.skill_id,
      attemptNumber: Number(row.attempt_number ?? 1),
      difficultyMode: row.difficulty_mode || 'comprehensive',
      assessmentVersion: Number(row.assessment_version ?? 1),
      status: row.status,
      questionCount: Number(row.question_count ?? 0),
      currentQuestionIndex: Number(row.current_question_index ?? 0),
      timeLimitSeconds: row.time_limit_seconds !== null && row.time_limit_seconds !== undefined ? Number(row.time_limit_seconds) : null,
      startedAt: row.started_at,
      expiresAt: row.expires_at || null,
      lastActivityAt: row.last_activity_at,
      submittedAt: row.submitted_at || null,
      durationSeconds: row.duration_seconds !== null && row.duration_seconds !== undefined ? Number(row.duration_seconds) : null,
      metadata: row.metadata || {},
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async startAtomic(
    {
      userId,
      requirementId,
      skillId,
      difficultyMode,
      assessmentVersion,
      timeLimitSeconds,
      cooldownMinutes,
      questionIds = [],
      questionItems = [],
      metadata = {},
    },
    client = supabaseAdmin
  ) {
    assertDb(client);
    const normalizedItems =
      Array.isArray(questionItems) && questionItems.length > 0
        ? questionItems
        : (questionIds || []).map((qid) => ({ questionId: qid, optionOrder: [], questionSnapshot: null }));

    const v2Res = await client.rpc('start_assessment_attempt_v2_atomic', {
      p_user_id: userId,
      p_requirement_id: requirementId,
      p_skill_id: skillId,
      p_difficulty_mode: difficultyMode,
      p_assessment_version: assessmentVersion,
      p_time_limit_seconds: timeLimitSeconds,
      p_cooldown_minutes: cooldownMinutes,
      p_question_items: normalizedItems,
      p_metadata: metadata || {},
    });

    if (!v2Res.error) {
      const row = Array.isArray(v2Res.data) ? v2Res.data[0] : v2Res.data;
      return {
        attemptId: row?.attempt_id || null,
        resumed: Boolean(row?.resumed),
        conflictCode: row?.conflict_code || null,
        retryAfterSeconds: Number(row?.retry_after_seconds || 0),
      };
    }

    if (!isMissingAssessmentSchemaError(v2Res.error)) {
      throw wrapAssessmentDbError(v2Res.error);
    }

    const { data, error } = await client.rpc('start_assessment_attempt_atomic', {
      p_user_id: userId,
      p_requirement_id: requirementId,
      p_skill_id: skillId,
      p_difficulty_mode: difficultyMode,
      p_assessment_version: assessmentVersion,
      p_time_limit_seconds: timeLimitSeconds,
      p_cooldown_minutes: cooldownMinutes,
      p_question_ids: (questionIds && questionIds.length)
        ? questionIds
        : normalizedItems.map((i) => i.questionId),
    });
    if (error) throw wrapAssessmentDbError(error);
    const row = Array.isArray(data) ? data[0] : data;
    return {
      attemptId: row?.attempt_id || null,
      resumed: Boolean(row?.resumed),
      conflictCode: row?.conflict_code || null,
      retryAfterSeconds: Number(row?.retry_after_seconds || 0),
    };
  },

  async abandonAttempt(attemptId, userId, client = supabaseAdmin) {
    assertDb(client);
    const nowIso = new Date().toISOString();
    const { data: abandoned, error } = await client
      .from('assessment_attempts')
      .update({
        status: 'abandoned',
        updated_at: nowIso,
      })
      .eq('id', attemptId)
      .eq('user_id', userId)
      .eq('status', 'in_progress')
      .select()
      .maybeSingle();
    if (error) throw wrapAssessmentDbError(error);
    if (!abandoned) return null;

    if (abandoned.requirement_id) {
      await client
        .from('user_skill_requirements')
        .update({
          status: 'pending',
          updated_at: nowIso,
        })
        .eq('id', abandoned.requirement_id)
        .eq('user_id', userId)
        .eq('attempts_count', 0)
        .eq('status', 'in_progress');
    }

    return this.mapRow(abandoned);
  },

  async listUserQuestionHistory(userId, skillId, limit = 12, client = supabaseAdmin) {
    assertDb(client);
    const { data: attemptsData, error: attErr } = await client
      .from('assessment_attempts')
      .select('id, status, started_at')
      .eq('user_id', userId)
      .eq('skill_id', skillId)
      .neq('status', 'abandoned')
      .order('started_at', { ascending: false })
      .limit(Math.max(1, Math.min(30, Number(limit) || 12)));
    if (attErr) throw wrapAssessmentDbError(attErr);

    const attemptsList = attemptsData || [];
    if (!attemptsList.length) return new Map();

    const attemptIds = attemptsList.map((a) => a.id);
    const attemptOrderMap = new Map(attemptsList.map((a, idx) => [a.id, { index: idx, startedAt: a.started_at }]));

    const [{ data: aqRows, error: aqErr }, { data: respRows, error: respErr }] = await Promise.all([
      client
        .from('assessment_attempt_questions')
        .select('attempt_id, question_id, created_at')
        .in('attempt_id', attemptIds)
        .eq('user_id', userId),
      client
        .from('assessment_responses')
        .select('attempt_id, question_id, is_correct, updated_at')
        .in('attempt_id', attemptIds)
        .eq('user_id', userId),
    ]);
    if (aqErr) throw wrapAssessmentDbError(aqErr);
    if (respErr) throw wrapAssessmentDbError(respErr);

    const respByAttemptQ = new Map(
      (respRows || []).map((r) => [`${r.attempt_id}:${r.question_id}`, r])
    );

    const history = new Map();
    for (const row of aqRows || []) {
      const attMeta = attemptOrderMap.get(row.attempt_id);
      if (!attMeta) continue;
      const resp = respByAttemptQ.get(`${row.attempt_id}:${row.question_id}`);
      const prev = history.get(row.question_id) || {
        seenCount: 0,
        attemptsSinceLastSeen: Infinity,
        lastSeenAt: null,
        lastAttemptId: null,
        lastIsCorrect: null,
        incorrectCount: 0,
      };
      prev.seenCount += 1;
      if (resp && resp.is_correct === false) {
        prev.incorrectCount += 1;
      }
      if (attMeta.index < prev.attemptsSinceLastSeen) {
        prev.attemptsSinceLastSeen = attMeta.index;
        prev.lastAttemptId = row.attempt_id;
        prev.lastSeenAt = attMeta.startedAt || row.created_at;
        prev.lastIsCorrect = resp?.is_correct ?? null;
      }
      history.set(row.question_id, prev);
    }

    return history;
  },

  async findByIdAndUser(attemptId, userId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('assessment_attempts')
      .select('*')
      .eq('id', attemptId)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },

  async listRecentlySeenQuestionIds(userId, skillId, limit = 40, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('assessment_attempts')
      .select('id')
      .eq('user_id', userId)
      .eq('skill_id', skillId)
      .order('started_at', { ascending: false })
      .limit(3);
    if (error) throw wrapAssessmentDbError(error);
    const recentAttemptIds = (data || []).map((a) => a.id);
    if (!recentAttemptIds.length) return new Set();

    const { data: qRows, error: qErr } = await client
      .from('assessment_attempt_questions')
      .select('question_id')
      .in('attempt_id', recentAttemptIds)
      .eq('user_id', userId)
      .limit(limit);
    if (qErr) throw wrapAssessmentDbError(qErr);
    return new Set((qRows || []).map((r) => r.question_id));
  },

  async listByUser(userId, { skillId = null, limit = 50 } = {}, client = supabaseAdmin) {
    assertDb(client);
    let q = client
      .from('assessment_attempts')
      .select('*')
      .eq('user_id', userId)
      .order('started_at', { ascending: false })
      .limit(Math.min(100, Math.max(1, Number(limit) || 50)));
    if (skillId) q = q.eq('skill_id', skillId);
    const { data, error } = await q;
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },
};

export const assessmentAttemptQuestions = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      attemptId: row.attempt_id,
      questionId: row.question_id,
      userId: row.user_id,
      questionOrder: Number(row.question_order ?? 0),
      questionVersion: Number(row.question_version ?? 1),
      scoringWeight: Number(row.scoring_weight ?? 1),
      topicSlug: row.topic_slug,
      difficulty: row.difficulty,
      questionType: row.question_type,
      optionOrder: Array.isArray(row.option_order) ? row.option_order : [],
      questionSnapshot: row.question_snapshot || null,
    };
  },

  async listByAttempt(attemptId, userId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('assessment_attempt_questions')
      .select('*')
      .eq('attempt_id', attemptId)
      .eq('user_id', userId)
      .order('question_order', { ascending: true });
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },
};

export const assessmentResponses = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      attemptId: row.attempt_id,
      attemptQuestionId: row.attempt_question_id,
      questionId: row.question_id,
      userId: row.user_id,
      answerPayload: row.answer_payload || {},
      isFlagged: Boolean(row.is_flagged),
      timeSpentSeconds: Number(row.time_spent_seconds ?? 0),
      isCorrect: row.is_correct === null || row.is_correct === undefined ? null : Boolean(row.is_correct),
      scoreRatio: row.score_ratio !== null && row.score_ratio !== undefined ? Number(row.score_ratio) : null,
      pointsEarned: row.points_earned !== null && row.points_earned !== undefined ? Number(row.points_earned) : null,
      pointsPossible: row.points_possible !== null && row.points_possible !== undefined ? Number(row.points_possible) : null,
      evaluationDetails: row.evaluation_details || null,
      savedAt: row.saved_at,
      updatedAt: row.updated_at,
    };
  },

  async listByAttempt(attemptId, userId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('assessment_responses')
      .select('*')
      .eq('attempt_id', attemptId)
      .eq('user_id', userId);
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },

  async saveAnswersAtomic({ attemptId, userId, currentQuestionIndex, answers }, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client.rpc('save_assessment_answers_atomic', {
      p_attempt_id: attemptId,
      p_user_id: userId,
      p_current_question_index: currentQuestionIndex ?? null,
      p_answers: answers || [],
    });
    if (error) throw wrapAssessmentDbError(error);
    const row = Array.isArray(data) ? data[0] : data;
    return {
      statusCode: row?.status_code || 'UNKNOWN',
      savedCount: Number(row?.saved_count || 0),
    };
  },
};

export const assessmentResults = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      attemptId: row.attempt_id,
      userId: row.user_id,
      requirementId: row.requirement_id,
      skillId: row.skill_id,
      assessmentVersion: Number(row.assessment_version ?? 1),
      totalQuestions: Number(row.total_questions ?? 0),
      answeredQuestions: Number(row.answered_questions ?? 0),
      correctQuestions: Number(row.correct_questions ?? 0),
      rawPoints: Number(row.raw_points ?? 0),
      maxPoints: Number(row.max_points ?? 1),
      scorePercent: Number(row.score_percent ?? 0),
      passed: Boolean(row.passed),
      passingScorePercent: Number(row.passing_score_percent ?? 50),
      proficiencyLevel: row.proficiency_level,
      topicBreakdown: Array.isArray(row.topic_breakdown) ? row.topic_breakdown : [],
      difficultyBreakdown: Array.isArray(row.difficulty_breakdown) ? row.difficulty_breakdown : [],
      questionTypeBreakdown: Array.isArray(row.question_type_breakdown) ? row.question_type_breakdown : [],
      strengths: Array.isArray(row.strengths) ? row.strengths : [],
      improvementAreas: Array.isArray(row.improvement_areas) ? row.improvement_areas : [],
      recommendations: Array.isArray(row.recommendations) ? row.recommendations : [],
      durationSeconds: Number(row.duration_seconds ?? 0),
      createdAt: row.created_at,
    };
  },

  async submitAtomic({ attemptId, userId, evaluatedResponses, result, cooldownMinutes = 0 }, client = supabaseAdmin) {
    assertDb(client);
    const v2Res = await client.rpc('submit_assessment_attempt_v2_atomic', {
      p_attempt_id: attemptId,
      p_user_id: userId,
      p_evaluated_responses: evaluatedResponses,
      p_result: result,
      p_cooldown_minutes: cooldownMinutes,
    });

    if (!v2Res.error) {
      const row = Array.isArray(v2Res.data) ? v2Res.data[0] : v2Res.data;
      return {
        statusCode: row?.status_code || 'UNKNOWN',
        resultId: row?.result_id || null,
        gateUnlocked: Boolean(row?.gate_unlocked),
      };
    }

    if (!isMissingAssessmentSchemaError(v2Res.error)) {
      throw wrapAssessmentDbError(v2Res.error);
    }

    const { data, error } = await client.rpc('submit_assessment_attempt_atomic', {
      p_attempt_id: attemptId,
      p_user_id: userId,
      p_evaluated_responses: evaluatedResponses,
      p_result: result,
      p_cooldown_minutes: cooldownMinutes,
    });
    if (error) throw wrapAssessmentDbError(error);
    const row = Array.isArray(data) ? data[0] : data;
    return {
      statusCode: row?.status_code || 'UNKNOWN',
      resultId: row?.result_id || null,
      gateUnlocked: Boolean(row?.gate_unlocked),
    };
  },

  async findByAttemptAndUser(attemptId, userId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('assessment_results')
      .select('*')
      .eq('attempt_id', attemptId)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },

  async listByUser(userId, { skillId = null, limit = 100 } = {}, client = supabaseAdmin) {
    assertDb(client);
    let q = client
      .from('assessment_results')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(Math.min(200, Math.max(1, Number(limit) || 100)));
    if (skillId) q = q.eq('skill_id', skillId);
    const { data, error } = await q;
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },
};

export const userSkillDifficultyProgress = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      skillId: row.skill_id,
      difficultyMode: row.difficulty_mode,
      attemptsCount: Number(row.attempts_count ?? 0),
      bestAttemptId: row.best_attempt_id || null,
      latestAttemptId: row.latest_attempt_id || null,
      bestScorePercent:
        row.best_score_percent !== null && row.best_score_percent !== undefined
          ? Number(row.best_score_percent)
          : null,
      latestScorePercent:
        row.latest_score_percent !== null && row.latest_score_percent !== undefined
          ? Number(row.latest_score_percent)
          : null,
      bestProficiencyLevel: row.best_proficiency_level || null,
      latestProficiencyLevel: row.latest_proficiency_level || null,
      passed: Boolean(row.passed),
      passedAt: row.passed_at || null,
      lastAttemptedAt: row.last_attempted_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async listByUser(userId, { skillId = null } = {}, client = supabaseAdmin) {
    assertDb(client);
    let q = client
      .from('user_skill_difficulty_progress')
      .select('*')
      .eq('user_id', userId);
    if (skillId) q = q.eq('skill_id', skillId);
    const { data, error } = await q;
    if (error) {
      if (isMissingAssessmentSchemaError(error)) return [];
      throw wrapAssessmentDbError(error);
    }
    return (data || []).map(this.mapRow);
  },
};

export const userLearningActivities = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      activityKey: row.activity_key,
      skillId: row.skill_id || null,
      topicSlug: row.topic_slug || '',
      activityType: row.activity_type,
      title: row.title,
      status: row.status || 'pending',
      notes: row.notes || '',
      completedAt: row.completed_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async listByUser(userId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('user_learning_activities')
      .select('*')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false });
    if (error) {
      if (isMissingAssessmentSchemaError(error)) return [];
      throw wrapAssessmentDbError(error);
    }
    return (data || []).map(this.mapRow);
  },

  async upsertActivity(
    userId,
    activityKey,
    { skillId = null, topicSlug = '', activityType = 'topic_review', title, status = 'pending', notes = '' },
    client = supabaseAdmin
  ) {
    assertDb(client);
    const nowIso = new Date().toISOString();
    const { data, error } = await client
      .from('user_learning_activities')
      .upsert(
        {
          user_id: userId,
          activity_key: activityKey,
          skill_id: skillId || null,
          topic_slug: topicSlug || '',
          activity_type: activityType,
          title: title || activityKey,
          status,
          notes: notes || '',
          completed_at: status === 'completed' ? nowIso : null,
          updated_at: nowIso,
        },
        { onConflict: 'user_id,activity_key' }
      )
      .select()
      .single();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },
};
