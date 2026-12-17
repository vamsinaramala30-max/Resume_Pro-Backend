// lib/db.js - Supabase PostgreSQL Database Interface
import { v4 as uuidv4 } from 'uuid';
import supabaseAdmin from '../config/supabase.js';
import AppError from '../shared/errors/AppError.js';

export function isUsingSqlite() { return false; }
export function isUsingPersistentStorage() { return true; }

function assertDb(client = supabaseAdmin) {
  if (!client) {
    throw new Error('Database is not configured. Check SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  }
}

function isMissingColumnError(err, columnName) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '').toLowerCase();
  return (code === '42703' || code === 'PGRST204') && msg.includes(columnName.toLowerCase());
}

function isMissingRpcError(err, fnName = '') {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '').toLowerCase();
  const matchesRpc =
    code === '42883' ||
    code === 'PGRST202' ||
    msg.includes('could not find the function') ||
    (msg.includes('function') && msg.includes('does not exist'));
  if (!matchesRpc) return false;
  return fnName ? msg.includes(fnName.toLowerCase()) : true;
}

async function withDeletedAtFallback(runQuery) {
  const result = await runQuery(true);
  if (result?.error && isMissingColumnError(result.error, 'deleted_at')) {
    return runQuery(false);
  }
  return result;
}

function toSnakeCase(key) {
  return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function toDbColumns(data) {
  const dbData = {};
  for (const key of Object.keys(data)) {
    if (data[key] !== undefined) {
      dbData[toSnakeCase(key)] = data[key];
    }
  }
  return dbData;
}

// ================= USERS =================
export const users = {
  async create(data) {
    assertDb();
    const id = uuidv4();
    const cleanEmail = (data.email || '').trim().toLowerCase();

    const dbData = {
      id,
      name: data.name || '',
      email: cleanEmail,
      provider: data.provider || 'email',
      google_id: data.googleId || null,
      avatar: data.avatar || null,
      is_verified: data.isVerified !== false,
      password: data.password || null,
      role: data.role || 'user',
      plan: data.plan || 'FREE',
      subscription_status: data.subscriptionStatus || 'inactive',
      subscription_start_date: data.subscriptionStartDate || null,
      subscription_end_date: data.subscriptionEndDate || null,
      refresh_token_hash: data.refreshTokenHash || null,
      email_verified: Boolean(data.emailVerified),
      account_status: data.accountStatus || 'active',
      last_login: data.lastLogin || null,
      preferences: data.preferences || {},
      email_otp_hash: data.emailOtpHash || null,
      email_otp_expires_at: data.emailOtpExpiresAt || null,
      email_otp_attempts: data.emailOtpAttempts || 0,
      email_otp_last_sent_at: data.emailOtpLastSentAt || null,
      ...(data.entitlementTier !== undefined ? { entitlement_tier: data.entitlementTier } : {}),
      ...(data.isFounderLifetime !== undefined ? { is_founder_lifetime: Boolean(data.isFounderLifetime) } : {}),
      ...(data.tokenVersion !== undefined ? { token_version: Number(data.tokenVersion) || 0 } : {}),
    };

    const { data: inserted, error } = await supabaseAdmin
      .from('users')
      .insert([dbData])
      .select()
      .single();

    if (error) throw error;
    return this.mapUser(inserted);
  },

  mapUser(row) {
    if (!row) return null;
    return {
      id: row.id,
      name: row.name || '',
      email: row.email,
      provider: row.provider || 'email',
      googleId: row.google_id || null,
      avatar: row.avatar || null,
      isVerified: row.is_verified,
      password: row.password,
      role: row.role || 'user',
      plan: row.plan || 'FREE',
      entitlementTier: row.entitlement_tier || (row.is_founder_lifetime ? 'FOUNDER' : row.plan || 'FREE'),
      isFounderLifetime: Boolean(row.is_founder_lifetime),
      founderGrantedAt: row.founder_granted_at || null,
      founderGrantedBy: row.founder_granted_by || null,
      founderRevokedAt: row.founder_revoked_at || null,
      subscriptionStatus: row.subscription_status || 'inactive',
      subscriptionStartDate: row.subscription_start_date || null,
      subscriptionEndDate: row.subscription_end_date || null,
      cancelAtPeriodEnd: Boolean(row.cancel_at_period_end),
      subscriptionCancelledAt: row.subscription_cancelled_at || null,
      refreshTokenHash: row.refresh_token_hash || null,
      tokenVersion: Number(row.token_version ?? 0),
      failedLoginAttempts: Number(row.failed_login_attempts ?? 0),
      lockedUntil: row.locked_until || null,
      passwordChangedAt: row.password_changed_at || null,
      emailVerified: Boolean(row.email_verified),
      accountStatus: row.account_status || 'active',
      lastLogin: row.last_login || null,
      preferences: row.preferences || {},
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      emailOtpHash: row.email_otp_hash,
      emailOtpExpiresAt: row.email_otp_expires_at,
      emailOtpAttempts: row.email_otp_attempts,
      emailOtpLastSentAt: row.email_otp_last_sent_at,
      passwordResetOtpHash: row.password_reset_otp_hash,
      passwordResetOtpExpiresAt: row.password_reset_otp_expires_at,
      passwordResetOtpAttempts: row.password_reset_otp_attempts,
      passwordResetOtpLastSentAt: row.password_reset_otp_last_sent_at,
      phone: row.phone || '',
      bio: row.bio || '',
      location: row.location || '',
      profession: row.profession || '',
    };
  },

  async findOne(query) {
    assertDb();
    let q = supabaseAdmin.from('users').select('*');
    for (const key of Object.keys(query)) {
      q = q.eq(toSnakeCase(key), query[key]);
    }
    const { data, error } = await q.limit(1).maybeSingle();
    if (error) throw error;
    return this.mapUser(data);
  },

  async findById(id) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('users')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (error) throw error;
    return this.mapUser(data);
  },

  async findByEmail(email) {
    if (!email) return null;
    assertDb();
    const cleanEmail = email.trim().toLowerCase();
    const { data, error } = await supabaseAdmin
      .from('users')
      .select('*')
      .eq('email', cleanEmail)
      .maybeSingle();
    if (error) throw error;
    return this.mapUser(data);
  },

  async findByGoogleId(googleId) {
    if (!googleId) return null;
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('users')
      .select('*')
      .eq('google_id', googleId)
      .maybeSingle();
    if (error) throw error;
    return this.mapUser(data);
  },

  async update(id, data) {
    assertDb();
    const dbData = toDbColumns(data);
    if (Object.keys(dbData).length === 0) {
      return this.findById(id);
    }
    const { data: updated, error } = await supabaseAdmin
      .from('users')
      .update(dbData)
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    return this.mapUser(updated);
  },

  async findOneAndUpdate(query, data) {
    const user = await this.findOne(query);
    if (!user) return null;
    return this.update(user.id, data);
  },

  async count() {
    assertDb();
    const { count, error } = await supabaseAdmin
      .from('users')
      .select('*', { count: 'exact', head: true });
    if (error) throw error;
    return count || 0;
  },
};

// ================= RESUMES =================
export const resumes = {
  async create(data) {
    assertDb();
    const id = uuidv4();
    const dbData = {
      id,
      user_id: data.userId,
      payload: data.payload || {},
      title: data.title || 'Untitled Resume',
      premium: Boolean(data.premium),
      schema_version: data.schemaVersion || 2,
      template_id: data.templateId || 'ats',
      is_master: Boolean(data.isMaster),
      ats_score: Number.isFinite(data.atsScore) ? data.atsScore : 0,
    };
    const { data: inserted, error } = await supabaseAdmin
      .from('resumes')
      .insert([dbData])
      .select()
      .single();
    if (error) throw error;
    return this.mapResume(inserted);
  },

  mapResume(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      payload: row.payload,
      title: row.title || '',
      premium: Boolean(row.premium),
      schemaVersion: row.schema_version || 1,
      templateId: row.template_id || 'ats',
      isMaster: Boolean(row.is_master),
      shareSlug: row.share_slug || null,
      isPublic: Boolean(row.is_public),
      atsScore: row.ats_score || 0,
      folderId: row.folder_id || null,
      tags: Array.isArray(row.tags) ? row.tags : [],
      isFavorite: Boolean(row.is_favorite),
      deletedAt: row.deleted_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async find(query = {}, { page = 1, limit = 50, includeDeleted = false, client = supabaseAdmin } = {}) {
    assertDb(client);
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
    const safeOffset = Math.max(0, (Math.max(1, Number(page) || 1) - 1) * safeLimit);

    const { data, error } = await withDeletedAtFallback((filterDeleted) => {
      let q = client.from('resumes').select('*');
      for (const key of Object.keys(query)) {
        q = q.eq(toSnakeCase(key), query[key]);
      }
      if (filterDeleted) {
        q = q.is('deleted_at', null);
      }
      return q.order('updated_at', { ascending: false }).range(safeOffset, safeOffset + safeLimit - 1);
    });
    if (error) throw error;
    return (data || []).map(this.mapResume);
  },

  async findById(id, { client = supabaseAdmin } = {}) {
    assertDb(client);
    const { data, error } = await withDeletedAtFallback((filterDeleted) => {
      let q = client.from('resumes').select('*').eq('id', id);
      if (filterDeleted) q = q.is('deleted_at', null);
      return q.maybeSingle();
    });
    if (error) throw error;
    return this.mapResume(data);
  },

  async findPublicBySlug(slug, { client = supabaseAdmin } = {}) {
    if (!slug) return null;
    assertDb(client);
    const { data, error } = await withDeletedAtFallback((filterDeleted) => {
      let q = client.from('resumes').select('*').eq('share_slug', slug).eq('is_public', true);
      if (filterDeleted) q = q.is('deleted_at', null);
      return q.maybeSingle();
    });
    if (error) throw error;
    return this.mapResume(data);
  },

  async findOne(query, { client = supabaseAdmin } = {}) {
    assertDb(client);
    const { data, error } = await withDeletedAtFallback((filterDeleted) => {
      let q = client.from('resumes').select('*');
      for (const key of Object.keys(query)) {
        q = q.eq(toSnakeCase(key), query[key]);
      }
      if (filterDeleted) {
        q = q.is('deleted_at', null);
      }
      return q.limit(1).maybeSingle();
    });
    if (error) throw error;
    return this.mapResume(data);
  },

  async update(id, userId, data, { client = supabaseAdmin } = {}) {
    assertDb(client);
    const dbData = toDbColumns(data);
    const { data: updated, error } = await withDeletedAtFallback((filterDeleted) => {
      let q = client.from('resumes').update(dbData).eq('id', id).eq('user_id', userId);
      if (filterDeleted) q = q.is('deleted_at', null);
      return q.select().maybeSingle();
    });
    if (error) throw error;
    return this.mapResume(updated);
  },

  async softDelete(id, userId) {
    assertDb();
    const { data: updated, error } = await supabaseAdmin
      .from('resumes')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', id)
      .eq('user_id', userId)
      .is('deleted_at', null)
      .select()
      .maybeSingle();
    if (error) throw error;
    return this.mapResume(updated);
  },

  async findOneAndDelete(query) {
    const resume = await this.findOne(query);
    if (!resume) return null;
    const { error } = await supabaseAdmin
      .from('resumes')
      .delete()
      .eq('id', resume.id)
      .eq('user_id', resume.userId);
    if (error) throw error;
    return resume;
  },

  async count({ client = supabaseAdmin } = {}) {
    assertDb(client);
    const { count, error } = await withDeletedAtFallback((filterDeleted) => {
      let q = client.from('resumes').select('*', { count: 'exact', head: true });
      if (filterDeleted) q = q.is('deleted_at', null);
      return q;
    });
    if (error) throw error;
    return count || 0;
  },

  async countByUserId(userId, { client = supabaseAdmin } = {}) {
    assertDb(client);
    const { count, error } = await withDeletedAtFallback((filterDeleted) => {
      let q = client.from('resumes').select('*', { count: 'exact', head: true }).eq('user_id', userId);
      if (filterDeleted) q = q.is('deleted_at', null);
      return q;
    });
    if (error) throw error;
    return count || 0;
  },

  async countTotalHistoryByUserId(userId, { client = supabaseAdmin } = {}) {
    assertDb(client);
    const { count, error } = await client
      .from('resumes')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', userId);
    if (error) throw error;
    return count || 0;
  },
};

// ================= RESUME VERSIONS =================
export const resumeVersions = {
  async create({ resumeId, userId, label = '', schemaVersion = 2, payload }) {
    assertDb();
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { data: latest, error: latestErr } = await supabaseAdmin
        .from('resume_versions')
        .select('version_number')
        .eq('resume_id', resumeId)
        .order('version_number', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (latestErr) throw latestErr;

      const nextVersion = (latest?.version_number || 0) + 1;
      const { data: inserted, error } = await supabaseAdmin
        .from('resume_versions')
        .insert([
          {
            id: uuidv4(),
            resume_id: resumeId,
            user_id: userId,
            version_number: nextVersion,
            label: label || `Version ${nextVersion}`,
            schema_version: schemaVersion,
            payload,
          },
        ])
        .select()
        .single();

      if (!error) {
        return this.mapVersion(inserted);
      }
      lastError = error;
      if (error.code !== '23505') {
        throw error;
      }
    }
    throw lastError;
  },

  mapVersion(row) {
    if (!row) return null;
    return {
      id: row.id,
      resumeId: row.resume_id,
      userId: row.user_id,
      versionNumber: row.version_number,
      label: row.label,
      schemaVersion: row.schema_version,
      payload: row.payload,
      createdAt: row.created_at,
    };
  },

  async listByResume(resumeId, userId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('resume_versions')
      .select('*')
      .eq('resume_id', resumeId)
      .eq('user_id', userId)
      .order('version_number', { ascending: false })
      .limit(30);
    if (error) throw error;
    return (data || []).map(this.mapVersion);
  },

  async findById(versionId, resumeId, userId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('resume_versions')
      .select('*')
      .eq('id', versionId)
      .eq('resume_id', resumeId)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw error;
    return this.mapVersion(data);
  },
};

// ================= AI USAGE LOGS =================
export const aiUsageLogs = {
  async record({ userId, endpoint, model, promptTokens = 0, completionTokens = 0, status = 'success' }) {
    assertDb();
    const { error } = await supabaseAdmin.from('ai_usage_logs').insert([
      {
        id: uuidv4(),
        user_id: userId,
        endpoint,
        model,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        status,
      },
    ]);
    if (error) throw error;
  },

  async countTodayByUser(userId) {
    assertDb();
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const { count, error } = await supabaseAdmin
      .from('ai_usage_logs')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('status', 'success')
      .gte('created_at', startOfDay.toISOString());
    if (error) throw error;
    return count || 0;
  },
};

// ================= COVER LETTERS =================
export const coverLetters = {
  async create(data) {
    assertDb();
    const id = uuidv4();
    const dbData = {
      id,
      user_id: data.userId,
      resume_id: data.resumeId || null,
      title: data.title || 'Untitled Cover Letter',
      target_role: data.targetRole || '',
      company_name: data.companyName || '',
      tone: data.tone || 'professional',
      subject: data.subject || '',
      greeting: data.greeting || '',
      body: data.body || '',
      sign_off: data.signOff || '',
      highlights_used: Array.isArray(data.highlightsUsed) ? data.highlightsUsed : [],
    };
    const { data: inserted, error } = await supabaseAdmin
      .from('cover_letters')
      .insert([dbData])
      .select()
      .single();
    if (error) throw error;
    return this.mapCoverLetter(inserted);
  },

  mapCoverLetter(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      resumeId: row.resume_id || null,
      title: row.title || 'Untitled Cover Letter',
      targetRole: row.target_role || '',
      companyName: row.company_name || '',
      tone: row.tone || 'professional',
      subject: row.subject || '',
      greeting: row.greeting || '',
      body: row.body || '',
      signOff: row.sign_off || '',
      highlightsUsed: Array.isArray(row.highlights_used) ? row.highlights_used : [],
      folderId: row.folder_id || null,
      tags: Array.isArray(row.tags) ? row.tags : [],
      isFavorite: Boolean(row.is_favorite),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async findById(id, userId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('cover_letters')
      .select('*')
      .eq('id', id)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw error;
    return this.mapCoverLetter(data);
  },

  async findByUser(userId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('cover_letters')
      .select('*')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false })
      .limit(100);
    if (error) throw error;
    return (data || []).map(this.mapCoverLetter);
  },

  async update(id, userId, data) {
    assertDb();
    const dbData = {
      ...(data.title !== undefined ? { title: data.title } : {}),
      ...(data.targetRole !== undefined ? { target_role: data.targetRole } : {}),
      ...(data.companyName !== undefined ? { company_name: data.companyName } : {}),
      ...(data.tone !== undefined ? { tone: data.tone } : {}),
      ...(data.subject !== undefined ? { subject: data.subject } : {}),
      ...(data.greeting !== undefined ? { greeting: data.greeting } : {}),
      ...(data.body !== undefined ? { body: data.body } : {}),
      ...(data.signOff !== undefined ? { sign_off: data.signOff } : {}),
      ...(data.highlightsUsed !== undefined ? { highlights_used: data.highlightsUsed } : {}),
      ...(data.folderId !== undefined ? { folder_id: data.folderId } : {}),
      ...(data.tags !== undefined ? { tags: data.tags } : {}),
      ...(data.isFavorite !== undefined ? { is_favorite: Boolean(data.isFavorite) } : {}),
      updated_at: new Date().toISOString(),
    };
    const { data: updated, error } = await supabaseAdmin
      .from('cover_letters')
      .update(dbData)
      .eq('id', id)
      .eq('user_id', userId)
      .select()
      .maybeSingle();
    if (error) throw error;
    return this.mapCoverLetter(updated);
  },

  async delete(id, userId) {
    assertDb();
    const { data: deleted, error } = await supabaseAdmin
      .from('cover_letters')
      .delete()
      .eq('id', id)
      .eq('user_id', userId)
      .select()
      .maybeSingle();
    if (error) throw error;
    return this.mapCoverLetter(deleted);
  },

  async deleteAtomic(id, userId) {
    assertDb();
    const { data, error } = await supabaseAdmin.rpc('delete_cover_letter_atomic', {
      p_cover_letter_id: id,
      p_user_id: userId,
    });
    if (error) {
      if (isMissingRpcError(error, 'delete_cover_letter_atomic')) {
        throw new AppError({
          statusCode: 503,
          code: 'CAREER_MIGRATION_REQUIRED',
          message:
            'Atomic cover letter deletion requires migration 009_p1_1_atomic_deletion_and_version_concurrency.sql.',
          expose: true,
        });
      }
      throw error;
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row?.deleted_id) return null;
    return {
      id: row.deleted_id,
      versionsDeleted: Number(row.versions_deleted || 0),
    };
  },
};

// ================= PAYMENTS =================
export const payments = {
  async create(data) {
    assertDb();
    const id = uuidv4();
    const dbData = {
      id,
      user_id: data.userId,
      order_id: data.orderId || null,
      payment_id: data.paymentId || null,
      amount: data.amount || 0,
      currency: data.currency || 'INR',
      plan: data.plan || 'PRO',
      status: data.status || 'paid',
      ...(data.planId !== undefined ? { plan_id: data.planId } : {}),
      ...(data.refundId !== undefined ? { refund_id: data.refundId } : {}),
      ...(data.refundedAt !== undefined ? { refunded_at: data.refundedAt } : {}),
      ...(data.refundAmount !== undefined ? { refund_amount: data.refundAmount } : {}),
      ...(data.subscriptionStartDate !== undefined ? { subscription_start_date: data.subscriptionStartDate } : {}),
      ...(data.subscriptionEndDate !== undefined ? { subscription_end_date: data.subscriptionEndDate } : {}),
      ...(data.webhookEventId !== undefined ? { webhook_event_id: data.webhookEventId } : {}),
    };
    const { data: inserted, error } = await supabaseAdmin
      .from('payments')
      .insert([dbData])
      .select()
      .single();
    if (error) throw error;
    return this.mapPayment(inserted);
  },

  mapPayment(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      orderId: row.order_id,
      paymentId: row.payment_id,
      amount: row.amount,
      currency: row.currency || 'INR',
      plan: row.plan || 'PRO',
      planId: row.plan_id || null,
      status: row.status || 'paid',
      refundId: row.refund_id || null,
      refundedAt: row.refunded_at || null,
      refundAmount: Number(row.refund_amount || 0),
      subscriptionStartDate: row.subscription_start_date || null,
      subscriptionEndDate: row.subscription_end_date || null,
      webhookEventId: row.webhook_event_id || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async find(query = {}) {
    assertDb();
    let q = supabaseAdmin.from('payments').select('*');
    for (const key of Object.keys(query)) {
      q = q.eq(toSnakeCase(key), query[key]);
    }
    const { data, error } = await q.order('created_at', { ascending: false });
    if (error) throw error;
    return (data || []).map(this.mapPayment);
  },

  async findById(id) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('payments')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (error) throw error;
    return this.mapPayment(data);
  },

  async findOne(query) {
    assertDb();
    let q = supabaseAdmin.from('payments').select('*');
    for (const key of Object.keys(query)) {
      q = q.eq(toSnakeCase(key), query[key]);
    }
    const { data, error } = await q.limit(1).maybeSingle();
    if (error) throw error;
    return this.mapPayment(data);
  },

  async upsert(query, data) {
    assertDb();
    const existing = await this.findOne(query);
    if (existing) {
      return this.update(existing.id, data);
    }
    if (!query?.paymentId && query?.orderId) {
      const byOrder = await this.findOne({ orderId: query.orderId });
      if (byOrder) {
        return this.update(byOrder.id, data);
      }
    }
    try {
      return await this.create({ ...query, ...data });
    } catch (err) {
      if (String(err?.code) === '23505') {
        const retryExisting = await this.findOne(query);
        if (retryExisting) return this.update(retryExisting.id, data);
      }
      throw err;
    }
  },

  async update(id, data) {
    assertDb();
    const dbData = toDbColumns(data);
    const { data: updated, error } = await supabaseAdmin
      .from('payments')
      .update(dbData)
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    return this.mapPayment(updated);
  },

  async activateVerifiedOrder({ orderId, paymentId, userId, planId, amount, currency }) {
    assertDb();
    const { data, error } = await supabaseAdmin.rpc('activate_verified_order', {
      p_order_id: orderId,
      p_payment_id: paymentId,
      p_user_id: userId,
      p_plan_id: planId,
      p_amount: amount,
      p_currency: currency,
    });
    if (error) throw error;
    const result = Array.isArray(data) ? data[0] : data;
    return result
      ? {
          activated: Boolean(result.activated),
          subscriptionStartDate: result.subscription_start_date || null,
          subscriptionEndDate: result.subscription_end_date || null,
        }
      : null;
  },

  async recordRefund({ paymentId, refundId, amount }) {
    assertDb();
    const { data, error } = await supabaseAdmin.rpc('record_payment_refund', {
      p_payment_id: paymentId,
      p_refund_id: refundId,
      p_refund_amount: amount,
    });
    if (error) throw error;
    const result = Array.isArray(data) ? data[0] : data;
    return result
      ? {
          refunded: Boolean(result.refunded),
          status: result.payment_status,
          refundAmount: Number(result.refund_amount || 0),
        }
      : null;
  },
};

// ================= PAYMENT WEBHOOK EVENTS =================
export const paymentWebhookEvents = {
  async isProcessed(eventId) {
    if (!eventId) return false;
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('payment_webhook_events')
      .select('event_id, event_status')
      .eq('event_id', String(eventId))
      .maybeSingle();
    if (error) throw error;
    return data?.event_status === 'processed';
  },

  async recordIfNew({ eventId, eventType, paymentId = null, orderId = null }) {
    if (!eventId) return true;
    assertDb();
    const { error } = await supabaseAdmin
      .from('payment_webhook_events')
      .insert([
        {
          event_id: String(eventId),
          event_type: String(eventType || 'unknown'),
          payment_id: paymentId || null,
          order_id: orderId || null,
          event_status: 'processed',
        },
      ]);
    if (error) {
      if (String(error.code) === '23505') return false;
      throw error;
    }
    return true;
  },
};

// ================= SECURITY AUDIT LOGS =================
export const securityAuditLogs = {
  async record({ userId = null, actorId = null, eventType, status = 'success', ipAddress = null, userAgent = null, metadata = {} }) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('security_audit_logs')
      .insert([
        {
          id: uuidv4(),
          user_id: userId,
          actor_id: actorId,
          event_type: String(eventType),
          status: String(status),
          ip_address: ipAddress,
          user_agent: userAgent,
          metadata,
        },
      ])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async listRecent({ limit = 100, userId = null, eventType = null } = {}) {
    assertDb();
    let q = supabaseAdmin
      .from('security_audit_logs')
      .select('id, user_id, actor_id, event_type, status, ip_address, metadata, created_at')
      .order('created_at', { ascending: false })
      .limit(Math.min(200, Math.max(1, Number(limit) || 100)));
    if (userId) q = q.eq('user_id', userId);
    if (eventType) q = q.eq('event_type', eventType);
    const { data, error } = await q;
    if (error) throw error;
    return data || [];
  },
};

// ================= SUBSCRIBERS =================
export const subscribers = {
  async create(data) {
    assertDb();
    const id = uuidv4();
    const email = (data.email || '').trim().toLowerCase();
    const dbData = {
      id,
      email,
      name: data.name || '',
      status: data.status || 'active',
      source: data.source || 'footer',
    };
    const { data: inserted, error } = await supabaseAdmin
      .from('subscribers')
      .insert([dbData])
      .select()
      .single();
    if (error) throw error;
    return this.mapSubscriber(inserted);
  },

  mapSubscriber(row) {
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      name: row.name || '',
      status: row.status || 'active',
      source: row.source || 'footer',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async findOne(query) {
    assertDb();
    let q = supabaseAdmin.from('subscribers').select('*');
    for (const key of Object.keys(query)) {
      if (key === 'email') {
        q = q.eq('email', query[key].trim().toLowerCase());
      } else {
        q = q.eq(toSnakeCase(key), query[key]);
      }
    }
    const { data, error } = await q.limit(1).maybeSingle();
    if (error) throw error;
    return this.mapSubscriber(data);
  },

  async update(email, data) {
    assertDb();
    const dbData = toDbColumns(data);
    const cleanEmail = email.trim().toLowerCase();
    const { data: updated, error } = await supabaseAdmin
      .from('subscribers')
      .update(dbData)
      .eq('email', cleanEmail)
      .select()
      .single();
    if (error) throw error;
    return this.mapSubscriber(updated);
  },
};

// ================= CAREER PROFILES =================
export const careerProfiles = {
  mapProfile(row, { migration007Required = null } = {}) {
    if (!row) return null;
    const needs007 =
      migration007Required !== null
        ? Boolean(migration007Required)
        : !('career_interests' in row) || !('preferred_locations' in row) || !('work_mode' in row);
    const mapped = {
      id: row.id,
      userId: row.user_id,
      headline: row.headline || '',
      summary: row.summary || '',
      phone: row.phone || '',
      location: row.location || '',
      website: row.website || '',
      linkedin: row.linkedin || '',
      github: row.github || '',
      links: Array.isArray(row.links) ? row.links : [],
      targetRoles: Array.isArray(row.target_roles) ? row.target_roles : [],
      careerInterests: Array.isArray(row.career_interests) ? row.career_interests : [],
      preferredLocations: Array.isArray(row.preferred_locations) ? row.preferred_locations : [],
      workMode: row.work_mode || 'unspecified',
      yearsExperience: row.years_experience ?? null,
      experience: Array.isArray(row.experience) ? row.experience : [],
      education: Array.isArray(row.education) ? row.education : [],
      skills: Array.isArray(row.skills) ? row.skills : [],
      projects: Array.isArray(row.projects) ? row.projects : [],
      certifications: Array.isArray(row.certifications) ? row.certifications : [],
      achievements: Array.isArray(row.achievements) ? row.achievements : [],
      languages: Array.isArray(row.languages) ? row.languages : [],
      careerObjective: row.career_objective || '',
      primaryTargetRole: row.primary_target_role || '',
      educationLevel: row.education_level || '',
      experienceLevel: row.experience_level || '',
      preferredDifficulty: row.preferred_difficulty || '',
      discoveryStatus: row.discovery_status || (row.onboarding_completed_at ? 'completed' : row.onboarding_skipped_at ? 'skipped' : 'pending'),
      onboardingCompletedAt: row.onboarding_completed_at || null,
      onboardingSkippedAt: row.onboarding_skipped_at || null,
      firstResumeUnlockedAt: row.first_resume_unlocked_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    if (needs007) {
      Object.defineProperty(mapped, '_migration007Required', {
        value: true,
        enumerable: false,
        configurable: true,
      });
    }
    return mapped;
  },

  async findByUser(userId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('career_profiles')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw error;
    return this.mapProfile(data);
  },

  async upsert(userId, profileData, client = supabaseAdmin) {
    assertDb(client);
    const baseData = {
      user_id: userId,
      headline: profileData.headline || '',
      summary: profileData.summary || '',
      phone: profileData.phone || '',
      location: profileData.location || '',
      website: profileData.website || '',
      linkedin: profileData.linkedin || '',
      github: profileData.github || '',
      links: profileData.links || [],
      target_roles: profileData.targetRoles || [],
      years_experience: profileData.yearsExperience ?? null,
      experience: profileData.experience || [],
      education: profileData.education || [],
      skills: profileData.skills || [],
      projects: profileData.projects || [],
      certifications: profileData.certifications || [],
      achievements: profileData.achievements || [],
      languages: profileData.languages || [],
      updated_at: new Date().toISOString(),
    };
    const pre010ExtendedData = {
      ...baseData,
      career_interests: profileData.careerInterests || [],
      preferred_locations: profileData.preferredLocations || [],
      work_mode: profileData.workMode || 'unspecified',
    };
    const pre014ExtendedData = {
      ...pre010ExtendedData,
      ...(profileData.careerObjective !== undefined ? { career_objective: profileData.careerObjective } : {}),
      ...(profileData.primaryTargetRole !== undefined ? { primary_target_role: profileData.primaryTargetRole } : {}),
      ...(profileData.educationLevel !== undefined ? { education_level: profileData.educationLevel } : {}),
      ...(profileData.experienceLevel !== undefined ? { experience_level: profileData.experienceLevel } : {}),
      ...(profileData.onboardingCompletedAt ? { onboarding_completed_at: profileData.onboardingCompletedAt } : {}),
      ...(profileData.firstResumeUnlockedAt ? { first_resume_unlocked_at: profileData.firstResumeUnlockedAt } : {}),
    };
    const extendedData = {
      ...pre014ExtendedData,
      ...(profileData.preferredDifficulty !== undefined ? { preferred_difficulty: profileData.preferredDifficulty } : {}),
      ...(profileData.discoveryStatus !== undefined ? { discovery_status: profileData.discoveryStatus } : {}),
      ...(profileData.onboardingSkippedAt ? { onboarding_skipped_at: profileData.onboardingSkippedAt } : {}),
    };

    const attempt = await client
      .from('career_profiles')
      .upsert(extendedData, { onConflict: 'user_id' })
      .select()
      .single();

    if (attempt.error) {
      const missing014Col =
        isMissingColumnError(attempt.error, 'preferred_difficulty') ||
        isMissingColumnError(attempt.error, 'discovery_status') ||
        isMissingColumnError(attempt.error, 'onboarding_skipped_at');
      if (missing014Col) {
        const pre014Attempt = await client
          .from('career_profiles')
          .upsert(pre014ExtendedData, { onConflict: 'user_id' })
          .select()
          .single();
        if (!pre014Attempt.error) {
          return this.mapProfile(pre014Attempt.data, { migration007Required: false });
        }
      }
      const missing010Col =
        isMissingColumnError(attempt.error, 'career_objective') ||
        isMissingColumnError(attempt.error, 'primary_target_role') ||
        isMissingColumnError(attempt.error, 'education_level') ||
        isMissingColumnError(attempt.error, 'experience_level') ||
        isMissingColumnError(attempt.error, 'onboarding_completed_at') ||
        isMissingColumnError(attempt.error, 'first_resume_unlocked_at');
      if (missing010Col) {
        if (profileData._require010Columns) {
          throw new AppError({
            statusCode: 503,
            code: 'ASSESSMENT_MIGRATION_REQUIRED',
            message: 'Skill Assessment Engine database tables are not migrated yet. Please run 010_skill_assessment_engine.sql.',
            expose: true,
          });
        }
        const pre010Attempt = await client
          .from('career_profiles')
          .upsert(pre010ExtendedData, { onConflict: 'user_id' })
          .select()
          .single();
        if (!pre010Attempt.error) {
          return this.mapProfile(pre010Attempt.data, { migration007Required: false });
        }
      }
      const missingExtendedCol =
        isMissingColumnError(attempt.error, 'career_interests') ||
        isMissingColumnError(attempt.error, 'preferred_locations') ||
        isMissingColumnError(attempt.error, 'work_mode');
      if (missingExtendedCol) {
        const fallbackAttempt = await client
          .from('career_profiles')
          .upsert(baseData, { onConflict: 'user_id' })
          .select()
          .single();
        if (fallbackAttempt.error) throw fallbackAttempt.error;
        return this.mapProfile(fallbackAttempt.data, { migration007Required: true });
      }
      throw attempt.error;
    }

    return this.mapProfile(attempt.data, { migration007Required: false });
  },

  async upsertOnboarding(userId, onboardingData, client = supabaseAdmin) {
    assertDb(client);
    const existing = await this.findByUser(userId, client);
    const nextTargetRoles = onboardingData.targetRoles?.length
      ? onboardingData.targetRoles
      : existing?.targetRoles || [];
    const nextInterests = onboardingData.careerInterests?.length
      ? onboardingData.careerInterests
      : existing?.careerInterests || [];
    const mergedPayload = {
      ...(existing || {}),
      headline: existing?.headline || onboardingData.primaryTargetRole || '',
      summary: existing?.summary || onboardingData.careerObjective || '',
      targetRoles: nextTargetRoles,
      careerInterests: nextInterests,
      yearsExperience: onboardingData.yearsExperience !== undefined ? onboardingData.yearsExperience : existing?.yearsExperience ?? null,
      skills: onboardingData.skills !== undefined ? onboardingData.skills : existing?.skills || [],
      careerObjective: onboardingData.careerObjective !== undefined ? onboardingData.careerObjective : existing?.careerObjective || '',
      primaryTargetRole: onboardingData.primaryTargetRole !== undefined ? onboardingData.primaryTargetRole : existing?.primaryTargetRole || '',
      educationLevel: onboardingData.educationLevel !== undefined ? onboardingData.educationLevel : existing?.educationLevel || '',
      experienceLevel: onboardingData.experienceLevel !== undefined ? onboardingData.experienceLevel : existing?.experienceLevel || '',
      preferredDifficulty: onboardingData.preferredDifficulty !== undefined ? onboardingData.preferredDifficulty : existing?.preferredDifficulty || '',
      discoveryStatus: 'completed',
      onboardingCompletedAt: existing?.onboardingCompletedAt || new Date().toISOString(),
      ...(existing?.onboardingSkippedAt ? { onboardingSkippedAt: existing.onboardingSkippedAt } : {}),
      ...(onboardingData.firstResumeUnlockedAt !== undefined
        ? { firstResumeUnlockedAt: existing?.firstResumeUnlockedAt || onboardingData.firstResumeUnlockedAt }
        : {}),
    };
    return this.upsert(userId, mergedPayload, client);
  },

  async skipOnboarding(userId, client = supabaseAdmin) {
    assertDb(client);
    const existing = await this.findByUser(userId, client);
    const now = new Date().toISOString();
    const mergedPayload = {
      ...(existing || {}),
      discoveryStatus: existing?.onboardingCompletedAt ? 'completed' : 'skipped',
      onboardingSkippedAt: existing?.onboardingSkippedAt || now,
      ...(existing?.onboardingCompletedAt ? { onboardingCompletedAt: existing.onboardingCompletedAt } : {}),
    };
    return this.upsert(userId, mergedPayload, client);
  },
};

// ================= DOCUMENT FOLDERS =================
export const documentFolders = {
  mapFolder(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      parentId: row.parent_id || null,
      name: row.name || 'Folder',
      color: row.color || '#c5a059',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async listByUser(userId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('document_folders')
      .select('*')
      .eq('user_id', userId)
      .order('name', { ascending: true });
    if (error) throw error;
    return (data || []).map(this.mapFolder);
  },

  async findById(id, userId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('document_folders')
      .select('*')
      .eq('id', id)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw error;
    return this.mapFolder(data);
  },

  async create({ userId, name, parentId = null, color = '#c5a059' }) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('document_folders')
      .insert([
        {
          id: uuidv4(),
          user_id: userId,
          parent_id: parentId,
          name,
          color,
        },
      ])
      .select()
      .single();
    if (error) throw error;
    return this.mapFolder(data);
  },

  async update(id, userId, updates) {
    assertDb();
    const dbData = {
      ...(updates.name !== undefined ? { name: updates.name } : {}),
      ...(updates.parentId !== undefined ? { parent_id: updates.parentId } : {}),
      ...(updates.color !== undefined ? { color: updates.color } : {}),
      updated_at: new Date().toISOString(),
    };
    const { data, error } = await supabaseAdmin
      .from('document_folders')
      .update(dbData)
      .eq('id', id)
      .eq('user_id', userId)
      .select()
      .maybeSingle();
    if (error) throw error;
    return this.mapFolder(data);
  },

  async delete(id, userId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('document_folders')
      .delete()
      .eq('id', id)
      .eq('user_id', userId)
      .select()
      .maybeSingle();
    if (error) throw error;
    return this.mapFolder(data);
  },
};

// ================= CAREER DOCUMENTS =================
export const careerDocuments = {
  mapDoc(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      folderId: row.folder_id || null,
      title: row.title || row.file_name || 'Document',
      fileName: row.file_name || '',
      docType: row.doc_type || 'other',
      mimeType: row.mime_type || 'application/octet-stream',
      sizeBytes: row.size_bytes || 0,
      storageBucket: row.storage_bucket || 'career-documents',
      storagePath: row.storage_path || '',
      tags: Array.isArray(row.tags) ? row.tags : [],
      isFavorite: Boolean(row.is_favorite),
      notes: row.notes || '',
      versionNumber: row.version_number || 1,
      deletedAt: row.deleted_at || null,
      storageCleanupStatus: row.storage_cleanup_status || 'active',
      storageCleanupPaths: Array.isArray(row.storage_cleanup_paths) ? row.storage_cleanup_paths : [],
      storageCleanupError: row.storage_cleanup_error || '',
      storageCleanupAttempts: row.storage_cleanup_attempts || 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async listByUser(userId) {
    assertDb();
    const { data, error } = await withDeletedAtFallback((filterDeleted) => {
      let q = supabaseAdmin
        .from('career_documents')
        .select('*')
        .eq('user_id', userId)
        .order('updated_at', { ascending: false })
        .limit(200);
      if (filterDeleted) q = q.is('deleted_at', null);
      return q;
    });
    if (error) throw error;
    return (data || []).map(this.mapDoc);
  },

  async getStorageUsageByUser(userId) {
    assertDb();
    const { data, error } = await withDeletedAtFallback((filterDeleted) => {
      let q = supabaseAdmin
        .from('career_documents')
        .select('id, size_bytes')
        .eq('user_id', userId);
      if (filterDeleted) q = q.is('deleted_at', null);
      return q;
    });
    if (error) throw error;
    const rows = data || [];
    const totalBytes = rows.reduce((sum, r) => sum + (Number(r.size_bytes) || 0), 0);
    return { documentCount: rows.length, totalBytes };
  },

  async findById(id, userId) {
    assertDb();
    const { data, error } = await withDeletedAtFallback((filterDeleted) => {
      let q = supabaseAdmin
        .from('career_documents')
        .select('*')
        .eq('id', id)
        .eq('user_id', userId);
      if (filterDeleted) q = q.is('deleted_at', null);
      return q.maybeSingle();
    });
    if (error) throw error;
    return this.mapDoc(data);
  },

  async create(docData) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('career_documents')
      .insert([
        {
          id: docData.id || uuidv4(),
          user_id: docData.userId,
          folder_id: docData.folderId || null,
          title: docData.title,
          file_name: docData.fileName,
          doc_type: docData.docType || 'other',
          mime_type: docData.mimeType,
          size_bytes: docData.sizeBytes || 0,
          storage_bucket: docData.storageBucket,
          storage_path: docData.storagePath,
          tags: docData.tags || [],
          is_favorite: Boolean(docData.isFavorite),
          notes: docData.notes || '',
          version_number: docData.versionNumber || 1,
        },
      ])
      .select()
      .single();
    if (error) throw error;
    return this.mapDoc(data);
  },

  async update(id, userId, updates) {
    assertDb();
    const dbData = {
      ...(updates.title !== undefined ? { title: updates.title } : {}),
      ...(updates.folderId !== undefined ? { folder_id: updates.folderId } : {}),
      ...(updates.docType !== undefined ? { doc_type: updates.docType } : {}),
      ...(updates.tags !== undefined ? { tags: updates.tags } : {}),
      ...(updates.isFavorite !== undefined ? { is_favorite: Boolean(updates.isFavorite) } : {}),
      ...(updates.notes !== undefined ? { notes: updates.notes } : {}),
      ...(updates.fileName !== undefined ? { file_name: updates.fileName } : {}),
      ...(updates.mimeType !== undefined ? { mime_type: updates.mimeType } : {}),
      ...(updates.sizeBytes !== undefined ? { size_bytes: updates.sizeBytes } : {}),
      ...(updates.storageBucket !== undefined ? { storage_bucket: updates.storageBucket } : {}),
      ...(updates.storagePath !== undefined ? { storage_path: updates.storagePath } : {}),
      ...(updates.versionNumber !== undefined ? { version_number: updates.versionNumber } : {}),
      updated_at: new Date().toISOString(),
    };
    const { data, error } = await withDeletedAtFallback((filterDeleted) => {
      let q = supabaseAdmin
        .from('career_documents')
        .update(dbData)
        .eq('id', id)
        .eq('user_id', userId);
      if (filterDeleted) q = q.is('deleted_at', null);
      return q.select().maybeSingle();
    });
    if (error) throw error;
    return this.mapDoc(data);
  },

  async updateActiveVersionIfNewer(id, userId, updates) {
    assertDb();
    const nextVer = Number(updates.versionNumber);
    const dbData = {
      ...(updates.fileName !== undefined ? { file_name: updates.fileName } : {}),
      ...(updates.mimeType !== undefined ? { mime_type: updates.mimeType } : {}),
      ...(updates.sizeBytes !== undefined ? { size_bytes: updates.sizeBytes } : {}),
      ...(updates.storageBucket !== undefined ? { storage_bucket: updates.storageBucket } : {}),
      ...(updates.storagePath !== undefined ? { storage_path: updates.storagePath } : {}),
      version_number: nextVer,
      updated_at: new Date().toISOString(),
    };
    const { data, error } = await withDeletedAtFallback((filterDeleted) => {
      let q = supabaseAdmin
        .from('career_documents')
        .update(dbData)
        .eq('id', id)
        .eq('user_id', userId)
        .or(`version_number.is.null,version_number.lt.${nextVer}`);
      if (filterDeleted) q = q.is('deleted_at', null);
      return q.select().maybeSingle();
    });
    if (error) throw error;
    if (data) {
      return { updated: this.mapDoc(data), superseded: false };
    }
    const latest = await this.findById(id, userId);
    if (!latest) return { updated: null, superseded: false };
    if ((latest.versionNumber || 0) >= nextVer) {
      return { updated: latest, superseded: true };
    }
    return { updated: null, superseded: false };
  },

  async createVersionAtomic({
    userId,
    docId,
    label = '',
    labelPrefix = 'Upload v',
    title = '',
    fileName,
    mimeType,
    sizeBytes,
    storageBucket,
    storagePath,
  }) {
    assertDb();
    const { data, error } = await supabaseAdmin.rpc('create_career_document_version_atomic', {
      p_doc_id: docId,
      p_user_id: userId,
      p_label: String(label || '').trim().slice(0, 120),
      p_label_prefix: String(labelPrefix || 'Upload v'),
      p_title: title,
      p_file_name: fileName,
      p_mime_type: mimeType,
      p_size_bytes: sizeBytes,
      p_storage_bucket: storageBucket,
      p_storage_path: storagePath,
    });

    if (!error) {
      const row = Array.isArray(data) ? data[0] : data;
      if (!row?.doc_row || !row?.version_row) return null;
      return {
        document: this.mapDoc(row.doc_row),
        version: documentVersions.mapVersion(row.version_row),
        superseded: false,
      };
    }

    if (String(error.code) === '23505') {
      throw new AppError({
        statusCode: 409,
        code: 'VERSION_CONFLICT',
        message: 'Concurrent version update conflict detected. Please retry.',
        expose: true,
      });
    }

    if (!isMissingRpcError(error, 'create_career_document_version_atomic')) {
      throw error;
    }

    // Fallback when migration 009 RPC has not been applied yet:
    // keep monotonic active-pointer guard so concurrent updates never regress active version.
    const existing = await this.findById(docId, userId);
    if (!existing) return null;

    const createdVersion = await documentVersions.create({
      userId,
      entityType: 'career_document',
      entityId: existing.id,
      label,
      labelPrefix,
      snapshot: {
        title: title || existing.title,
        fileName,
        mimeType,
        sizeBytes,
        storageBucket,
        storagePath,
      },
    });

    try {
      const pointerRes = await this.updateActiveVersionIfNewer(existing.id, userId, {
        fileName,
        mimeType,
        sizeBytes,
        storageBucket,
        storagePath,
        versionNumber: createdVersion.versionNumber,
      });
      if (!pointerRes.updated) {
        await documentVersions.deleteById(createdVersion.id, userId).catch(() => {});
        return null;
      }
      return {
        document: pointerRes.updated,
        version: createdVersion,
        superseded: pointerRes.superseded,
      };
    } catch (updateErr) {
      await documentVersions.deleteById(createdVersion.id, userId).catch(() => {});
      throw updateErr;
    }
  },

  async softDelete(id, userId) {
    assertDb();
    const { data, error } = await supabaseAdmin.rpc('soft_delete_career_document', {
      p_doc_id: id,
      p_user_id: userId,
    });
    if (error) {
      if (isMissingRpcError(error, 'soft_delete_career_document')) {
        throw new AppError({
          statusCode: 503,
          code: 'CAREER_MIGRATION_REQUIRED',
          message:
            'Safe recoverable document deletion requires migration 009_p1_1_atomic_deletion_and_version_concurrency.sql.',
          expose: true,
        });
      }
      throw error;
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row?.id) return null;
    return {
      id: row.id,
      title: row.title || 'Document',
      cleanupPaths: Array.isArray(row.cleanup_paths) ? row.cleanup_paths : [],
      cleanupAttempts: Number(row.storage_cleanup_attempts || 0),
    };
  },

  async markStorageCleanupResult(
    id,
    userId,
    { status = 'storage_failed', remainingPaths = [], errorMessage = '', attempts = 1 } = {}
  ) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('career_documents')
      .update({
        storage_cleanup_status: status,
        storage_cleanup_paths: Array.isArray(remainingPaths) ? remainingPaths : [],
        storage_cleanup_error: String(errorMessage || '').slice(0, 500),
        storage_cleanup_attempts: Number(attempts) || 1,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('user_id', userId)
      .not('deleted_at', 'is', null)
      .select()
      .maybeSingle();
    if (error) throw error;
    return this.mapDoc(data);
  },

  async finalizeDelete(id, userId) {
    assertDb();
    const { data, error } = await supabaseAdmin.rpc('finalize_career_document_delete', {
      p_doc_id: id,
      p_user_id: userId,
    });
    if (error) {
      if (isMissingRpcError(error, 'finalize_career_document_delete')) {
        throw new AppError({
          statusCode: 503,
          code: 'CAREER_MIGRATION_REQUIRED',
          message:
            'Safe recoverable document deletion requires migration 009_p1_1_atomic_deletion_and_version_concurrency.sql.',
          expose: true,
        });
      }
      throw error;
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row?.id) return null;
    return {
      id: row.id,
      versionsDeleted: Number(row.versions_deleted || 0),
    };
  },

  async listPendingCleanups(userId, { limit = 50 } = {}) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('career_documents')
      .select('*')
      .eq('user_id', userId)
      .not('deleted_at', 'is', null)
      .order('deleted_at', { ascending: true })
      .limit(limit);
    if (error) {
      if (isMissingColumnError(error, 'deleted_at')) return [];
      throw error;
    }
    return (data || []).map((row) => ({
      id: row.id,
      title: row.title || 'Document',
      cleanupPaths: Array.isArray(row.storage_cleanup_paths) ? row.storage_cleanup_paths : [],
      cleanupStatus: row.storage_cleanup_status || 'pending_storage_delete',
      cleanupAttempts: Number(row.storage_cleanup_attempts || 0),
      deletedAt: row.deleted_at,
    }));
  },

  async delete(id, userId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('career_documents')
      .delete()
      .eq('id', id)
      .eq('user_id', userId)
      .select()
      .maybeSingle();
    if (error) throw error;
    return this.mapDoc(data);
  },
};

// ================= DOCUMENT VERSIONS (COVER LETTERS & CAREER DOCS) =================
export const documentVersions = {
  mapVersion(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      entityType: row.entity_type,
      entityId: row.entity_id,
      versionNumber: row.version_number,
      label: row.label || '',
      snapshot: row.snapshot || {},
      createdAt: row.created_at,
    };
  },

  async listByEntity(userId, entityType, entityId, { limit = 30 } = {}) {
    assertDb();
    let q = supabaseAdmin
      .from('document_versions')
      .select('*')
      .eq('user_id', userId)
      .eq('entity_type', entityType)
      .eq('entity_id', entityId)
      .order('version_number', { ascending: false });
    if (typeof limit === 'number' && limit > 0) {
      q = q.limit(limit);
    }
    const { data, error } = await q;
    if (error) throw error;
    return (data || []).map(this.mapVersion);
  },

  async findById(id, userId, entityType, entityId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('document_versions')
      .select('*')
      .eq('id', id)
      .eq('user_id', userId)
      .eq('entity_type', entityType)
      .eq('entity_id', entityId)
      .maybeSingle();
    if (error) throw error;
    return this.mapVersion(data);
  },

  async create({ userId, entityType, entityId, label = '', labelPrefix = 'Version', snapshot }) {
    assertDb();
    const cleanLabel = String(label || '').trim().slice(0, 120);
    const prefix = String(labelPrefix || 'Version');

    for (let attempt = 0; attempt < 3; attempt++) {
      const { data: latest, error: latestErr } = await supabaseAdmin
        .from('document_versions')
        .select('version_number')
        .eq('user_id', userId)
        .eq('entity_type', entityType)
        .eq('entity_id', entityId)
        .order('version_number', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (latestErr) throw latestErr;

      const nextVersion = (latest?.version_number || 0) + 1;
      const resolvedLabel =
        cleanLabel ||
        `${prefix}${prefix.endsWith(' ') || prefix.endsWith('v') ? '' : ' '}${nextVersion}`;

      const { data, error } = await supabaseAdmin
        .from('document_versions')
        .insert([
          {
            id: uuidv4(),
            user_id: userId,
            entity_type: entityType,
            entity_id: entityId,
            version_number: nextVersion,
            label: resolvedLabel,
            snapshot,
          },
        ])
        .select()
        .single();
      if (!error) return this.mapVersion(data);
      if (String(error.code) === '23505' && attempt < 2) {
        continue;
      }
      throw error;
    }
    throw new AppError({
      statusCode: 409,
      code: 'VERSION_CONFLICT',
      message: 'Concurrent version conflict detected. Please retry.',
      expose: true,
    });
  },

  async deleteById(id, userId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('document_versions')
      .delete()
      .eq('id', id)
      .eq('user_id', userId)
      .select()
      .maybeSingle();
    if (error) throw error;
    return this.mapVersion(data);
  },

  async deleteByEntity(userId, entityType, entityId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('document_versions')
      .delete()
      .eq('user_id', userId)
      .eq('entity_type', entityType)
      .eq('entity_id', entityId)
      .select('id');
    if (error) throw error;
    return (data || []).length;
  },
};

// ================= JOB APPLICATIONS =================
export const jobApplications = {
  mapApplication(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      resumeId: row.resume_id || null,
      coverLetterId: row.cover_letter_id || null,
      company: row.company || '',
      position: row.position || '',
      location: row.location || '',
      workMode: row.work_mode || 'unspecified',
      jobUrl: row.job_url || '',
      salaryRange: row.salary_range || '',
      jobDescription: row.job_description || '',
      status: row.status || 'saved',
      priority: row.priority || 'medium',
      appliedAt: row.applied_at || null,
      deadlineAt: row.deadline_at || null,
      followUpAt: row.follow_up_at || null,
      notes: row.notes || '',
      lastAiAnalysis: row.last_ai_analysis || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async listByUser(userId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('job_applications')
      .select('*')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false })
      .limit(200);
    if (error) throw error;
    return (data || []).map(this.mapApplication);
  },

  async findById(id, userId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('job_applications')
      .select('*')
      .eq('id', id)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw error;
    return this.mapApplication(data);
  },

  async create(appData) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('job_applications')
      .insert([
        {
          id: uuidv4(),
          user_id: appData.userId,
          resume_id: appData.resumeId || null,
          cover_letter_id: appData.coverLetterId || null,
          company: appData.company,
          position: appData.position,
          location: appData.location || '',
          work_mode: appData.workMode || 'unspecified',
          job_url: appData.jobUrl || '',
          salary_range: appData.salaryRange || '',
          job_description: appData.jobDescription || '',
          status: appData.status || 'saved',
          priority: appData.priority || 'medium',
          applied_at: appData.appliedAt || null,
          deadline_at: appData.deadlineAt || null,
          follow_up_at: appData.followUpAt || null,
          notes: appData.notes || '',
          last_ai_analysis: appData.lastAiAnalysis || null,
        },
      ])
      .select()
      .single();
    if (error) throw error;
    return this.mapApplication(data);
  },

  async update(id, userId, updates) {
    assertDb();
    const dbData = {
      ...(updates.resumeId !== undefined ? { resume_id: updates.resumeId } : {}),
      ...(updates.coverLetterId !== undefined ? { cover_letter_id: updates.coverLetterId } : {}),
      ...(updates.company !== undefined ? { company: updates.company } : {}),
      ...(updates.position !== undefined ? { position: updates.position } : {}),
      ...(updates.location !== undefined ? { location: updates.location } : {}),
      ...(updates.workMode !== undefined ? { work_mode: updates.workMode } : {}),
      ...(updates.jobUrl !== undefined ? { job_url: updates.jobUrl } : {}),
      ...(updates.salaryRange !== undefined ? { salary_range: updates.salaryRange } : {}),
      ...(updates.jobDescription !== undefined ? { job_description: updates.jobDescription } : {}),
      ...(updates.status !== undefined ? { status: updates.status } : {}),
      ...(updates.priority !== undefined ? { priority: updates.priority } : {}),
      ...(updates.appliedAt !== undefined ? { applied_at: updates.appliedAt } : {}),
      ...(updates.deadlineAt !== undefined ? { deadline_at: updates.deadlineAt } : {}),
      ...(updates.followUpAt !== undefined ? { follow_up_at: updates.followUpAt } : {}),
      ...(updates.notes !== undefined ? { notes: updates.notes } : {}),
      ...(updates.lastAiAnalysis !== undefined ? { last_ai_analysis: updates.lastAiAnalysis } : {}),
      updated_at: new Date().toISOString(),
    };
    const { data, error } = await supabaseAdmin
      .from('job_applications')
      .update(dbData)
      .eq('id', id)
      .eq('user_id', userId)
      .select()
      .maybeSingle();
    if (error) throw error;
    return this.mapApplication(data);
  },

  async delete(id, userId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('job_applications')
      .delete()
      .eq('id', id)
      .eq('user_id', userId)
      .select()
      .maybeSingle();
    if (error) throw error;
    return this.mapApplication(data);
  },
};

// ================= INTERVIEWS =================
export const interviews = {
  mapInterview(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      applicationId: row.application_id || null,
      company: row.company || '',
      position: row.position || '',
      stage: row.stage || 'phone_screen',
      status: row.status || 'scheduled',
      scheduledAt: row.scheduled_at,
      durationMinutes: row.duration_minutes || 45,
      locationOrLink: row.location_or_link || '',
      interviewerName: row.interviewer_name || '',
      notes: row.notes || '',
      prepQuestions: Array.isArray(row.prep_questions) ? row.prep_questions : [],
      reminderMinutesBefore: row.reminder_minutes_before ?? 60,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async listByUser(userId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('interviews')
      .select('*')
      .eq('user_id', userId)
      .order('scheduled_at', { ascending: true })
      .limit(200);
    if (error) throw error;
    return (data || []).map(this.mapInterview);
  },

  async findById(id, userId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('interviews')
      .select('*')
      .eq('id', id)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw error;
    return this.mapInterview(data);
  },

  async create(intData) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('interviews')
      .insert([
        {
          id: uuidv4(),
          user_id: intData.userId,
          application_id: intData.applicationId || null,
          company: intData.company,
          position: intData.position,
          stage: intData.stage || 'phone_screen',
          status: intData.status || 'scheduled',
          scheduled_at: intData.scheduledAt,
          duration_minutes: intData.durationMinutes || 45,
          location_or_link: intData.locationOrLink || '',
          interviewer_name: intData.interviewerName || '',
          notes: intData.notes || '',
          prep_questions: intData.prepQuestions || [],
          reminder_minutes_before: intData.reminderMinutesBefore ?? 60,
        },
      ])
      .select()
      .single();
    if (error) throw error;
    return this.mapInterview(data);
  },

  async update(id, userId, updates) {
    assertDb();
    const dbData = {
      ...(updates.applicationId !== undefined ? { application_id: updates.applicationId } : {}),
      ...(updates.company !== undefined ? { company: updates.company } : {}),
      ...(updates.position !== undefined ? { position: updates.position } : {}),
      ...(updates.stage !== undefined ? { stage: updates.stage } : {}),
      ...(updates.status !== undefined ? { status: updates.status } : {}),
      ...(updates.scheduledAt !== undefined ? { scheduled_at: updates.scheduledAt } : {}),
      ...(updates.durationMinutes !== undefined ? { duration_minutes: updates.durationMinutes } : {}),
      ...(updates.locationOrLink !== undefined ? { location_or_link: updates.locationOrLink } : {}),
      ...(updates.interviewerName !== undefined ? { interviewer_name: updates.interviewerName } : {}),
      ...(updates.notes !== undefined ? { notes: updates.notes } : {}),
      ...(updates.prepQuestions !== undefined ? { prep_questions: updates.prepQuestions } : {}),
      ...(updates.reminderMinutesBefore !== undefined
        ? { reminder_minutes_before: updates.reminderMinutesBefore }
        : {}),
      updated_at: new Date().toISOString(),
    };
    const { data, error } = await supabaseAdmin
      .from('interviews')
      .update(dbData)
      .eq('id', id)
      .eq('user_id', userId)
      .select()
      .maybeSingle();
    if (error) throw error;
    return this.mapInterview(data);
  },

  async delete(id, userId) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('interviews')
      .delete()
      .eq('id', id)
      .eq('user_id', userId)
      .select()
      .maybeSingle();
    if (error) throw error;
    return this.mapInterview(data);
  },
};

// ================= CAREER ACTIVITIES =================
export const careerActivities = {
  mapActivity(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      activityType: row.activity_type,
      entityType: row.entity_type,
      entityId: row.entity_id || null,
      title: row.title,
      metadata: row.metadata || {},
      createdAt: row.created_at,
    };
  },

  async record({ userId, activityType, entityType, entityId = null, title, metadata = {} }) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('career_activities')
      .insert([
        {
          id: uuidv4(),
          user_id: userId,
          activity_type: activityType,
          entity_type: entityType,
          entity_id: entityId,
          title: String(title || '').slice(0, 240),
          metadata,
        },
      ])
      .select()
      .single();
    if (error) throw error;
    return this.mapActivity(data);
  },

  async listRecent(userId, limit = 25) {
    assertDb();
    const { data, error } = await supabaseAdmin
      .from('career_activities')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(Math.min(50, Math.max(1, Number(limit) || 25)));
    if (error) throw error;
    return (data || []).map(this.mapActivity);
  },
};

// ================= USER CUSTOM SKILLS =================
export const userCustomSkills = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      name: row.name,
      category: row.category || 'Custom Skill',
      selfRating: row.self_rating || 'intermediate',
      notes: row.notes || '',
      isArchived: Boolean(row.is_archived),
      archivedAt: row.archived_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async listByUser(userId, { includeArchived = true } = {}, client = supabaseAdmin) {
    assertDb(client);
    let q = client
      .from('user_custom_skills')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false });
    if (!includeArchived) {
      q = q.eq('is_archived', false);
    }
    const { data, error } = await q;
    if (error) throw error;
    return (data || []).map(this.mapRow);
  },

  async upsertCustomSkill(userId, { name, category = 'Custom Skill', selfRating = 'intermediate', notes = '' }, client = supabaseAdmin) {
    assertDb(client);
    const trimmedName = String(name || '').trim().slice(0, 120);
    const now = new Date().toISOString();
    const { data: existing } = await client
      .from('user_custom_skills')
      .select('*')
      .eq('user_id', userId)
      .ilike('name', trimmedName)
      .maybeSingle();

    if (existing) {
      const { data, error } = await client
        .from('user_custom_skills')
        .update({
          category: String(category || existing.category || 'Custom Skill').trim().slice(0, 80),
          self_rating: selfRating || existing.self_rating || 'intermediate',
          notes: notes !== undefined ? String(notes).slice(0, 500) : existing.notes,
          is_archived: false,
          archived_at: null,
          updated_at: now,
        })
        .eq('id', existing.id)
        .eq('user_id', userId)
        .select()
        .single();
      if (error) throw error;
      return this.mapRow(data);
    }

    const { data, error } = await client
      .from('user_custom_skills')
      .insert([
        {
          id: uuidv4(),
          user_id: userId,
          name: trimmedName,
          category: String(category || 'Custom Skill').trim().slice(0, 80),
          self_rating: selfRating || 'intermediate',
          notes: String(notes || '').slice(0, 500),
          is_archived: false,
          archived_at: null,
          created_at: now,
          updated_at: now,
        },
      ])
      .select()
      .single();
    if (error) throw error;
    return this.mapRow(data);
  },

  async setArchivedState(id, userId, isArchived = true, client = supabaseAdmin) {
    assertDb(client);
    const now = new Date().toISOString();
    const { data, error } = await client
      .from('user_custom_skills')
      .update({
        is_archived: Boolean(isArchived),
        archived_at: isArchived ? now : null,
        updated_at: now,
      })
      .eq('id', id)
      .eq('user_id', userId)
      .select()
      .maybeSingle();
    if (error) throw error;
    return this.mapRow(data);
  },

  async removeByIdAndUser(id, userId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('user_custom_skills')
      .delete()
      .eq('id', id)
      .eq('user_id', userId)
      .select()
      .maybeSingle();
    if (error) throw error;
    return this.mapRow(data);
  },
};

export { supabaseAdmin as database };

export default {
  users,
  resumes,
  resumeVersions,
  aiUsageLogs,
  coverLetters,
  careerProfiles,
  userCustomSkills,
  documentFolders,
  careerDocuments,
  documentVersions,
  jobApplications,
  interviews,
  careerActivities,
  payments,
  paymentWebhookEvents,
  securityAuditLogs,
  subscribers,
  database: supabaseAdmin,
  isUsingSqlite,
  isUsingPersistentStorage,
};
