import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import supabaseAdmin from '../config/supabase.js';
import AppError from '../shared/errors/AppError.js';

function assertDb(client = supabaseAdmin) {
  if (!client) {
    throw new Error('Database is not configured. Check SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  }
}

const domainPayloadSchema = z.object({
  slug: z.string().trim().regex(/^[a-z0-9-]{2,64}$/, 'Slug must be lowercase alphanumeric/hyphen'),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(600).optional().default(''),
  display_order: z.number().int().min(0).max(9999).optional().default(0),
  is_active: z.boolean().optional().default(true),
});

const rolePayloadSchema = z.object({
  domain_id: z.string().uuid('Valid domain_id is required'),
  slug: z.string().trim().regex(/^[a-z0-9-]{2,64}$/),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(600).optional().default(''),
  display_order: z.number().int().min(0).max(9999).optional().default(0),
  is_active: z.boolean().optional().default(true),
});

const categoryPayloadSchema = z.object({
  slug: z.string().trim().regex(/^[a-z0-9-]{2,64}$/),
  name: z.string().trim().min(2).max(120),
  kind: z.enum(['technical', 'non_technical']).default('technical'),
  description: z.string().trim().max(600).optional().default(''),
  display_order: z.number().int().min(0).max(9999).optional().default(0),
  is_active: z.boolean().optional().default(true),
});

const skillPayloadSchema = z.object({
  slug: z.string().trim().regex(/^[a-z0-9-]{2,64}$/),
  name: z.string().trim().min(1).max(120),
  category_id: z.string().uuid('Valid category_id is required'),
  domain_slug: z.string().trim().min(2).max(64).optional().default('software-development'),
  skill_kind: z.enum(['technical', 'non_technical']).default('technical'),
  description: z.string().trim().max(600).optional().default(''),
  assessment_eligible: z.boolean().optional().default(false),
  default_time_limit_seconds: z.number().int().min(0).max(7200).optional().default(900),
  default_question_count: z.number().int().min(1).max(50).optional().default(8),
  passing_score_percent: z.number().int().min(1).max(100).optional().default(50),
  display_order: z.number().int().min(0).max(9999).optional().default(0),
  is_active: z.boolean().optional().default(true),
});

const topicPayloadSchema = z.object({
  skill_id: z.string().uuid('Valid skill_id is required'),
  slug: z.string().trim().regex(/^[a-z0-9-]{2,64}$/),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(400).optional().default(''),
  display_order: z.number().int().min(0).max(9999).optional().default(0),
  is_active: z.boolean().optional().default(true),
});

const roleSkillMappingPayloadSchema = z.object({
  role_id: z.string().uuid('Valid role_id is required'),
  skill_id: z.string().uuid('Valid skill_id is required'),
  skill_kind: z.enum(['technical', 'non_technical']).default('technical'),
  priority: z.enum(['core', 'recommended']).default('recommended'),
  recommended_difficulty: z.enum(['beginner', 'intermediate', 'advanced', 'comprehensive']).default('comprehensive'),
  display_order: z.number().int().min(0).max(9999).optional().default(0),
  is_active: z.boolean().optional().default(true),
});

const questionPayloadSchema = z.object({
  skill_id: z.string().uuid('Valid skill_id is required'),
  topic_slug: z.string().trim().min(1).max(64),
  difficulty: z.enum(['beginner', 'intermediate', 'advanced']),
  question_type: z.enum(['mcq', 'multi_select', 'conceptual', 'coding', 'debugging', 'scenario']),
  prompt: z.string().trim().min(10).max(4000),
  options: z.array(z.object({ id: z.string().min(1), text: z.string().min(1) })).optional().default([]),
  answer_key: z.record(z.string(), z.unknown()),
  explanation: z.string().trim().max(3000).optional().default(''),
  scoring_weight: z.number().positive().max(20).optional().default(1),
  review_status: z.enum(['draft', 'reviewed', 'retired']).optional().default('reviewed'),
  is_active: z.boolean().optional().default(true),
});

const testConfigPayloadSchema = z.object({
  skill_id: z.string().uuid('Valid skill_id is required'),
  role_id: z.string().uuid().nullable().optional().default(null),
  name: z.string().trim().min(2).max(120),
  difficulty_mode: z.enum(['beginner', 'intermediate', 'advanced', 'comprehensive']).default('comprehensive'),
  question_count: z.number().int().min(1).max(50).default(8),
  time_limit_seconds: z.number().int().min(0).max(7200).default(900),
  passing_score_percent: z.number().int().min(1).max(100).default(50),
  retake_cooldown_minutes: z.number().int().min(0).max(10080).default(0),
  is_active: z.boolean().optional().default(true),
});

export const MANAGED_ENTITIES = {
  professional_domains: {
    table: 'professional_domains',
    label: 'Professional Fields',
    writePermission: 'taxonomy.write',
    searchColumns: ['name', 'slug', 'description'],
    uniqueKey: 'slug',
    defaultSort: 'display_order',
    schema: domainPayloadSchema,
  },
  professional_roles: {
    table: 'professional_roles',
    label: 'Career Roles',
    writePermission: 'taxonomy.write',
    searchColumns: ['name', 'slug', 'description'],
    uniqueKey: 'slug',
    defaultSort: 'display_order',
    schema: rolePayloadSchema,
  },
  skill_categories: {
    table: 'skill_categories',
    label: 'Skill Categories',
    writePermission: 'taxonomy.write',
    searchColumns: ['name', 'slug', 'description'],
    uniqueKey: 'slug',
    defaultSort: 'display_order',
    schema: categoryPayloadSchema,
  },
  skill_catalog: {
    table: 'skill_catalog',
    label: 'Skill Catalog',
    writePermission: 'taxonomy.write',
    searchColumns: ['name', 'slug', 'description', 'domain_slug'],
    uniqueKey: 'slug',
    defaultSort: 'display_order',
    schema: skillPayloadSchema,
  },
  skill_topics: {
    table: 'skill_topics',
    label: 'Skill Topics',
    writePermission: 'taxonomy.write',
    searchColumns: ['name', 'slug', 'description'],
    uniqueKey: 'slug',
    defaultSort: 'display_order',
    schema: topicPayloadSchema,
  },
  role_skill_mappings: {
    table: 'role_skill_mappings',
    label: 'Role-Skill Mappings',
    writePermission: 'taxonomy.write',
    searchColumns: ['skill_kind', 'priority'],
    uniqueKey: null,
    defaultSort: 'display_order',
    schema: roleSkillMappingPayloadSchema,
  },
  assessment_questions: {
    table: 'assessment_questions',
    label: 'Assessment Questions',
    writePermission: 'questions.write',
    searchColumns: ['prompt', 'topic_slug', 'difficulty'],
    uniqueKey: null,
    defaultSort: 'created_at',
    schema: questionPayloadSchema,
  },
  assessment_test_configurations: {
    table: 'assessment_test_configurations',
    label: 'Assessment Configs',
    writePermission: 'questions.write',
    searchColumns: ['name', 'difficulty_mode'],
    uniqueKey: null,
    defaultSort: 'created_at',
    schema: testConfigPayloadSchema,
  },
};

export function getEntityConfig(entityName) {
  const cfg = MANAGED_ENTITIES[String(entityName || '').trim()];
  if (!cfg) {
    throw new AppError({
      statusCode: 400,
      code: 'UNSUPPORTED_ENTITY',
      message: `Unsupported managed database entity: ${entityName}`,
      expose: true,
    });
  }
  return cfg;
}

export async function recordDataChange(
  { tableName, recordId, operation, beforeData = null, afterData = null, changedBy, reason = '', restoredFromId = null },
  client = supabaseAdmin
) {
  assertDb(client);
  const { data, error } = await client
    .from('data_change_history')
    .insert({
      table_name: tableName,
      record_id: recordId,
      operation,
      before_data: beforeData,
      after_data: afterData,
      changed_by: changedBy,
      change_reason: String(reason || '').slice(0, 300),
      restored_from_id: restoredFromId,
    })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function getOverviewMetrics(client = supabaseAdmin) {
  assertDb(client);
  const countTable = async (table) => {
    const { count, error } = await client.from(table).select('id', { count: 'exact', head: true });
    if (error) return { ok: false, count: null, error: error.message };
    return { ok: true, count: Number(count || 0) };
  };

  const [
    usersRes,
    resumesRes,
    domainsRes,
    rolesRes,
    categoriesRes,
    skillsRes,
    mappingsRes,
    questionsRes,
    resultsRes,
    secEventsRes,
  ] = await Promise.all([
    countTable('users'),
    countTable('resumes'),
    countTable('professional_domains'),
    countTable('professional_roles'),
    countTable('skill_categories'),
    countTable('skill_catalog'),
    countTable('role_skill_mappings'),
    countTable('assessment_questions'),
    countTable('assessment_results'),
    client.from('security_events').select('id', { count: 'exact', head: true }).eq('status', 'open'),
  ]);

  return {
    counts: {
      users: usersRes.count ?? 0,
      resumes: resumesRes.count ?? 0,
      domains: domainsRes.count ?? 0,
      roles: rolesRes.count ?? 0,
      categories: categoriesRes.count ?? 0,
      skills: skillsRes.count ?? 0,
      roleSkillMappings: mappingsRes.count ?? 0,
      questions: questionsRes.count ?? 0,
      assessmentResults: resultsRes.count ?? 0,
      openSecurityEvents: secEventsRes.error ? 0 : Number(secEventsRes.count || 0),
    },
    health: {
      supabaseConnected: true,
      taxonomyMigrated: domainsRes.ok && rolesRes.ok && mappingsRes.ok,
      rbacMigrated: !secEventsRes.error,
    },
  };
}

export async function listManagedRecords(
  entityName,
  { search = '', isActive = 'all', page = 1, pageSize = 25, sortBy = '', sortDir = 'asc' } = {},
  client = supabaseAdmin
) {
  assertDb(client);
  const cfg = getEntityConfig(entityName);
  const safePage = Math.max(1, Number(page) || 1);
  const safeSize = Math.min(100, Math.max(1, Number(pageSize) || 25));
  const from = (safePage - 1) * safeSize;
  const to = from + safeSize - 1;

  let q = client.from(cfg.table).select('*', { count: 'exact' });
  if (isActive === 'true' || isActive === true) q = q.eq('is_active', true);
  if (isActive === 'false' || isActive === false) q = q.eq('is_active', false);

  const cleanSearch = String(search || '').trim();
  if (cleanSearch && cfg.searchColumns.length > 0) {
    const escaped = cleanSearch.replace(/[%_,().]/g, '');
    if (escaped) {
      q = q.or(cfg.searchColumns.map((col) => `${col}.ilike.%${escaped}%`).join(','));
    }
  }

  const allowedSortCols = new Set([
    'id',
    'created_at',
    'updated_at',
    'display_order',
    'is_active',
    cfg.defaultSort || 'created_at',
    ...(cfg.searchColumns || []),
  ]);
  const requestedSort = String(sortBy || '').trim();
  const orderCol = allowedSortCols.has(requestedSort) ? requestedSort : cfg.defaultSort || 'created_at';
  q = q.order(orderCol, { ascending: sortDir !== 'desc' }).range(from, to);

  const { data, count, error } = await q;
  if (error) throw error;

  return {
    entity: entityName,
    label: cfg.label,
    rows: data || [],
    total: Number(count || 0),
    page: safePage,
    pageSize: safeSize,
  };
}

export async function createManagedRecord(entityName, payload, { actorId, reason = '' }, client = supabaseAdmin) {
  assertDb(client);
  const cfg = getEntityConfig(entityName);
  const parsed = cfg.schema.parse(payload);
  const id = uuidv4();

  const { data, error } = await client
    .from(cfg.table)
    .insert({ id, ...parsed })
    .select()
    .single();
  if (error) {
    if (String(error.code) === '23505') {
      throw new AppError({
        statusCode: 409,
        code: 'DUPLICATE_RECORD',
        message: 'A record with this unique identifier or relationship already exists.',
        expose: true,
      });
    }
    throw error;
  }

  await recordDataChange(
    {
      tableName: cfg.table,
      recordId: data.id,
      operation: 'INSERT',
      beforeData: null,
      afterData: data,
      changedBy: actorId,
      reason,
    },
    client
  );

  return data;
}

export async function updateManagedRecord(entityName, id, patchPayload, { actorId, reason = '' }, client = supabaseAdmin) {
  assertDb(client);
  const cfg = getEntityConfig(entityName);
  const { data: before, error: findErr } = await client
    .from(cfg.table)
    .select('*')
    .eq('id', id)
    .maybeSingle();
  if (findErr) throw findErr;
  if (!before) {
    throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Record not found', expose: true });
  }

  const partialSchema = cfg.schema.partial();
  const parsedPatch = partialSchema.parse(patchPayload);

  const { data: after, error: updErr } = await client
    .from(cfg.table)
    .update({ ...parsedPatch, updated_at: new Date().toISOString() })
    .eq('id', id)
    .select()
    .single();
  if (updErr) {
    if (String(updErr.code) === '23505') {
      throw new AppError({
        statusCode: 409,
        code: 'DUPLICATE_RECORD',
        message: 'Update conflicts with an existing unique record.',
        expose: true,
      });
    }
    throw updErr;
  }

  let operation = 'UPDATE';
  if (parsedPatch.is_active !== undefined && parsedPatch.is_active !== before.is_active) {
    operation = parsedPatch.is_active ? 'ACTIVATE' : 'DEACTIVATE';
  }

  await recordDataChange(
    {
      tableName: cfg.table,
      recordId: id,
      operation,
      beforeData: before,
      afterData: after,
      changedBy: actorId,
      reason,
    },
    client
  );

  return after;
}

export async function detectEntityDuplicates(entityName, client = supabaseAdmin) {
  assertDb(client);
  const cfg = getEntityConfig(entityName);
  const { data, error } = await client.from(cfg.table).select('*').limit(1000);
  if (error) throw error;

  const seenNames = new Map();
  const duplicates = [];

  for (const row of data || []) {
    const key = row.name
      ? String(row.name).trim().toLowerCase()
      : row.role_id && row.skill_id
        ? `${row.role_id}:${row.skill_id}`
        : null;
    if (!key) continue;
    if (seenNames.has(key)) {
      duplicates.push({ key, records: [seenNames.get(key), row] });
    } else {
      seenNames.set(key, row);
    }
  }

  return duplicates;
}

export async function restoreRecordFromHistory(entityName, recordId, historyId, { actorId, reason = '' }, client = supabaseAdmin) {
  assertDb(client);
  const cfg = getEntityConfig(entityName);

  const { data: histRow, error: histErr } = await client
    .from('data_change_history')
    .select('*')
    .eq('id', historyId)
    .eq('table_name', cfg.table)
    .eq('record_id', recordId)
    .maybeSingle();
  if (histErr) throw histErr;
  if (!histRow || !histRow.before_data) {
    throw new AppError({
      statusCode: 404,
      code: 'HISTORY_NOT_RESTORABLE',
      message: 'No restorable snapshot found for this history entry.',
      expose: true,
    });
  }

  const { data: current, error: curErr } = await client
    .from(cfg.table)
    .select('*')
    .eq('id', recordId)
    .maybeSingle();
  if (curErr) throw curErr;
  if (!current) {
    throw new AppError({ statusCode: 404, code: 'NOT_FOUND', message: 'Record not found', expose: true });
  }

  const restoreFields = { ...histRow.before_data };
  delete restoreFields.id;
  delete restoreFields.created_at;
  restoreFields.updated_at = new Date().toISOString();

  const { data: restored, error: restErr } = await client
    .from(cfg.table)
    .update(restoreFields)
    .eq('id', recordId)
    .select()
    .single();
  if (restErr) throw restErr;

  await recordDataChange(
    {
      tableName: cfg.table,
      recordId,
      operation: 'RESTORE',
      beforeData: current,
      afterData: restored,
      changedBy: actorId,
      reason: reason || `Restored from history ${historyId}`,
      restoredFromId: historyId,
    },
    client
  );

  return restored;
}

export async function previewBulkImport(entityName, rows = [], client = supabaseAdmin) {
  assertDb(client);
  const cfg = getEntityConfig(entityName);
  const existingRes = await client.from(cfg.table).select('id, slug, role_id, skill_id').limit(2000);
  if (existingRes.error) throw existingRes.error;
  const existingRows = existingRes.data || [];
  const existingSlugs = new Set(existingRows.map((r) => String(r.slug || '').toLowerCase()).filter(Boolean));
  const existingPairs = new Set(
    existingRows
      .filter((r) => r.role_id && r.skill_id)
      .map((r) => `${r.role_id}:${r.skill_id}`)
  );

  const fkChecks = {};
  const loadIds = async (tbl) => {
    const { data, error } = await client.from(tbl).select('id').limit(2000);
    if (error) return new Set();
    return new Set((data || []).map((r) => r.id));
  };
  if (entityName === 'professional_roles') fkChecks.domainIds = await loadIds('professional_domains');
  if (entityName === 'skill_catalog') fkChecks.categoryIds = await loadIds('skill_categories');
  if (['skill_topics', 'assessment_questions', 'assessment_test_configurations', 'role_skill_mappings'].includes(entityName)) {
    fkChecks.skillIds = await loadIds('skill_catalog');
  }
  if (entityName === 'role_skill_mappings') fkChecks.roleIds = await loadIds('professional_roles');

  const seenBatchSlugs = new Set();
  const seenBatchPairs = new Set();
  const previewRows = [];
  let validCount = 0;
  let conflictCount = 0;
  let invalidCount = 0;

  for (let i = 0; i < rows.length; i += 1) {
    const raw = rows[i];
    const parsed = cfg.schema.safeParse(raw);
    const errors = [];
    const conflicts = [];

    if (!parsed.success) {
      for (const iss of parsed.error.issues || []) {
        errors.push(`${iss.path.join('.') || 'row'}: ${iss.message}`);
      }
    } else {
      const d = parsed.data;
      if (d.slug) {
        const s = d.slug.toLowerCase();
        if (existingSlugs.has(s)) conflicts.push(`Slug "${s}" already exists in database`);
        if (seenBatchSlugs.has(s)) conflicts.push(`Duplicate slug "${s}" in import batch`);
        seenBatchSlugs.add(s);
      }
      if (d.role_id && d.skill_id) {
        const p = `${d.role_id}:${d.skill_id}`;
        if (existingPairs.has(p)) conflicts.push('Role-skill mapping already exists in database');
        if (seenBatchPairs.has(p)) conflicts.push('Duplicate role-skill mapping in import batch');
        seenBatchPairs.add(p);
      }
      if (fkChecks.domainIds && !fkChecks.domainIds.has(d.domain_id)) {
        errors.push(`Foreign key domain_id "${d.domain_id}" not found`);
      }
      if (fkChecks.categoryIds && !fkChecks.categoryIds.has(d.category_id)) {
        errors.push(`Foreign key category_id "${d.category_id}" not found`);
      }
      if (fkChecks.skillIds && !fkChecks.skillIds.has(d.skill_id)) {
        errors.push(`Foreign key skill_id "${d.skill_id}" not found`);
      }
      if (fkChecks.roleIds && !fkChecks.roleIds.has(d.role_id)) {
        errors.push(`Foreign key role_id "${d.role_id}" not found`);
      }
    }

    const status = errors.length > 0 ? 'invalid' : conflicts.length > 0 ? 'conflict' : 'valid';
    if (status === 'valid') validCount += 1;
    else if (status === 'conflict') conflictCount += 1;
    else invalidCount += 1;

    previewRows.push({
      rowIndex: i,
      status,
      errors,
      conflicts,
      data: parsed.success ? parsed.data : raw,
    });
  }

  return {
    entity: entityName,
    totalRows: rows.length,
    validRows: validCount,
    conflictRows: conflictCount,
    invalidRows: invalidCount,
    canCommit: validCount > 0 && invalidCount === 0 && conflictCount === 0,
    previewRows: previewRows.slice(0, 100),
  };
}
