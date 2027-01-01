import supabaseAdmin from '../config/supabase.js';
import AppError from '../shared/errors/AppError.js';

function assertDb(client = supabaseAdmin) {
  if (!client) {
    throw new Error('Database is not configured. Check SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  }
}

function isMissingAdminSchemaError(err) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    code === '42703' ||
    code === 'PGRST204' ||
    msg.includes('could not find the table') ||
    (msg.includes('relation') && msg.includes('does not exist'))
  );
}

function wrapAdminDbError(err) {
  if (err instanceof AppError) return err;
  if (isMissingAdminSchemaError(err)) {
    return new AppError({
      statusCode: 503,
      code: 'ADMIN_MIGRATION_REQUIRED',
      message: 'Admin RBAC database tables are not migrated yet. Please run 019_admin_rbac_and_security_tables.sql in Supabase.',
      expose: true,
    });
  }
  return err;
}

export const ADMIN_ROLE_SLUGS = ['super_admin', 'database_admin', 'content_admin', 'auditor'];

export const CANONICAL_ROLE_PERMISSIONS = {
  super_admin: [
    'dashboard.stats.read',
    'users.read',
    'admin.roles.assign',
    'founder.entitlement.manage',
    'taxonomy.read',
    'taxonomy.write',
    'questions.write',
    'records.restore',
    'data.import_export',
    'ai.jobs.generate',
    'ai.queue.approve',
    'audit.logs.read',
    'security.events.manage',
  ],
  database_admin: [
    'dashboard.stats.read',
    'users.read',
    'taxonomy.read',
    'taxonomy.write',
    'questions.write',
    'records.restore',
    'data.import_export',
    'ai.jobs.generate',
    'ai.queue.approve',
    'audit.logs.read',
  ],
  content_admin: [
    'dashboard.stats.read',
    'taxonomy.read',
    'taxonomy.write',
    'questions.write',
    'ai.jobs.generate',
    'ai.queue.approve',
  ],
  auditor: [
    'dashboard.stats.read',
    'users.read',
    'taxonomy.read',
    'audit.logs.read',
  ],
};

export const adminRoles = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      description: row.description || '',
      hierarchyLevel: Number(row.hierarchy_level || 0),
      isSystem: Boolean(row.is_system),
    };
  },

  async listAll(client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('admin_roles')
      .select('*')
      .order('hierarchy_level', { ascending: false });
    if (error) throw wrapAdminDbError(error);
    return (data || []).map(this.mapRow);
  },

  async findBySlug(slug, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('admin_roles')
      .select('*')
      .eq('slug', slug)
      .maybeSingle();
    if (error) throw wrapAdminDbError(error);
    return this.mapRow(data);
  },

  async findById(id, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('admin_roles')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (error) throw wrapAdminDbError(error);
    return this.mapRow(data);
  },

  async getPermissionsForRole(roleId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('admin_role_permissions')
      .select('permission:admin_permissions(code)')
      .eq('role_id', roleId);
    if (error) throw wrapAdminDbError(error);
    return (data || [])
      .map((r) => r?.permission?.code)
      .filter(Boolean);
  },
};

export const adminProfiles = {
  mapRow(row) {
    if (!row) return null;
    return {
      userId: row.user_id,
      adminRoleId: row.admin_role_id,
      isActive: Boolean(row.is_active),
      mfaEnabled: Boolean(row.mfa_enabled),
      mfaSecretEncrypted: row.mfa_secret_encrypted || null,
      mfaVerifiedAt: row.mfa_verified_at || null,
      mfaBackupCodesHash: Array.isArray(row.mfa_backup_codes_hash) ? row.mfa_backup_codes_hash : [],
      adminTokenVersion: Number(row.admin_token_version ?? 0),
      lastAdminLoginAt: row.last_admin_login_at || null,
      assignedBy: row.assigned_by || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async findByUserId(userId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('admin_profiles')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw wrapAdminDbError(error);
    return this.mapRow(data);
  },

  async listAll(client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('admin_profiles')
      .select('*')
      .order('created_at', { ascending: true });
    if (error) throw wrapAdminDbError(error);
    return (data || []).map(this.mapRow);
  },

  async countActiveByRoleSlug(roleSlug, client = supabaseAdmin) {
    assertDb(client);
    const role = await adminRoles.findBySlug(roleSlug, client);
    if (!role) return 0;
    const { count, error } = await client
      .from('admin_profiles')
      .select('user_id', { count: 'exact', head: true })
      .eq('admin_role_id', role.id)
      .eq('is_active', true);
    if (error) throw wrapAdminDbError(error);
    return Number(count || 0);
  },

  async upsertProfile(
    { userId, adminRoleId, isActive = true, assignedBy = null },
    client = supabaseAdmin
  ) {
    assertDb(client);
    const { data, error } = await client
      .from('admin_profiles')
      .upsert(
        {
          user_id: userId,
          admin_role_id: adminRoleId,
          is_active: Boolean(isActive),
          assigned_by: assignedBy,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' }
      )
      .select()
      .single();
    if (error) throw wrapAdminDbError(error);
    return this.mapRow(data);
  },

  async updateByUserId(userId, patch, client = supabaseAdmin) {
    assertDb(client);
    const dbPatch = { updated_at: new Date().toISOString() };
    if (patch.adminRoleId !== undefined) dbPatch.admin_role_id = patch.adminRoleId;
    if (patch.isActive !== undefined) dbPatch.is_active = Boolean(patch.isActive);
    if (patch.mfaEnabled !== undefined) dbPatch.mfa_enabled = Boolean(patch.mfaEnabled);
    if (patch.mfaSecretEncrypted !== undefined) dbPatch.mfa_secret_encrypted = patch.mfaSecretEncrypted;
    if (patch.mfaVerifiedAt !== undefined) dbPatch.mfa_verified_at = patch.mfaVerifiedAt;
    if (patch.mfaBackupCodesHash !== undefined) dbPatch.mfa_backup_codes_hash = patch.mfaBackupCodesHash;
    if (patch.adminTokenVersion !== undefined) dbPatch.admin_token_version = Number(patch.adminTokenVersion);
    if (patch.lastAdminLoginAt !== undefined) dbPatch.last_admin_login_at = patch.lastAdminLoginAt;
    if (patch.assignedBy !== undefined) dbPatch.assigned_by = patch.assignedBy;

    const { data, error } = await client
      .from('admin_profiles')
      .update(dbPatch)
      .eq('user_id', userId)
      .select()
      .single();
    if (error) throw wrapAdminDbError(error);
    return this.mapRow(data);
  },
};

export const securityEvents = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      eventType: row.event_type,
      severity: row.severity,
      userId: row.user_id || null,
      ipAddress: row.ip_address || '',
      userAgent: row.user_agent || '',
      details: row.details || {},
      status: row.status || 'open',
      resolvedBy: row.resolved_by || null,
      resolvedAt: row.resolved_at || null,
      createdAt: row.created_at,
    };
  },

  async record(
    { eventType, severity = 'medium', userId = null, ipAddress = '', userAgent = '', details = {} },
    client = supabaseAdmin
  ) {
    assertDb(client);
    const { data, error } = await client
      .from('security_events')
      .insert({
        event_type: eventType,
        severity,
        user_id: userId,
        ip_address: String(ipAddress || '').slice(0, 128),
        user_agent: String(userAgent || '').slice(0, 300),
        details: details || {},
      })
      .select()
      .single();
    if (error) throw wrapAdminDbError(error);
    return this.mapRow(data);
  },

  async listRecent({ limit = 50, status = null, severity = null } = {}, client = supabaseAdmin) {
    assertDb(client);
    let q = client
      .from('security_events')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(Math.min(200, Math.max(1, Number(limit) || 50)));
    if (status) q = q.eq('status', status);
    if (severity) q = q.eq('severity', severity);
    const { data, error } = await q;
    if (error) throw wrapAdminDbError(error);
    return (data || []).map(this.mapRow);
  },
};
