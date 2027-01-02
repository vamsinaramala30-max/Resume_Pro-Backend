import express from 'express';
import { z } from 'zod';
import { users, resumes, securityAuditLogs } from '../lib/db.js';
import {
  adminProfiles,
  adminRoles,
  securityEvents,
  ADMIN_ROLE_SLUGS,
} from '../lib/adminDb.js';
import authMiddleware from '../middleware/auth.js';
import {
  adminAuthMiddleware,
  adminAuthNoMfaMiddleware,
  requirePermission as defaultRequirePermission,
} from '../middleware/adminAuth.js';
import {
  adminReadLimiter,
  adminWriteLimiter,
  adminMfaLimiter,
} from '../middleware/rateLimiters.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { validateBody, validateParams } from '../middleware/validate.js';
import AppError from '../shared/errors/AppError.js';
import { recordSecurityAudit } from '../services/auditLog.service.js';
import {
  generateTotpSecret,
  buildOtpAuthUri,
  verifyTotpCode,
  encryptTotpSecret,
  decryptTotpSecret,
  generateBackupCodes,
  verifyAndConsumeBackupCode,
  createAdminSessionToken,
} from '../services/adminMfa.service.js';
import { getEffectiveUserResponse, normalizeRole } from '../utils/premium.js';
import supabaseAdmin from '../config/supabase.js';
import {
  MANAGED_ENTITIES,
  getEntityConfig,
  getOverviewMetrics,
  listManagedRecords,
  createManagedRecord,
  updateManagedRecord,
  detectEntityDuplicates,
  restoreRecordFromHistory,
  previewBulkImport,
} from '../services/adminDbBuilder.service.js';

const userIdParamSchema = z.object({
  id: z.string().uuid('Invalid user ID'),
});

const securityEventIdParamSchema = z.object({
  id: z.string().uuid('Invalid security event ID'),
});

const founderUpdateSchema = z.object({
  granted: z.boolean(),
  reason: z.string().trim().max(300).optional().default(''),
});

const roleUpdateSchema = z.object({
  role: z.enum(['user', 'admin']),
  reason: z.string().trim().max(300).optional().default(''),
});

const adminRoleAssignSchema = z.object({
  roleSlug: z.enum(ADMIN_ROLE_SLUGS),
  isActive: z.boolean().optional().default(true),
  reason: z.string().trim().max(300).optional().default(''),
});

const mfaVerifySchema = z.object({
  code: z.string().trim().min(6, 'Verification code is required').max(20),
});

function sanitizeAdminProfileResponse(profile, role, user) {
  return {
    userId: profile.userId,
    email: user?.email || '',
    name: user?.name || '',
    roleSlug: role?.slug || '',
    roleName: role?.name || '',
    hierarchyLevel: role?.hierarchyLevel || 0,
    isActive: Boolean(profile.isActive),
    mfaEnabled: Boolean(profile.mfaEnabled),
    mfaVerifiedAt: profile.mfaVerifiedAt || null,
    backupCodesRemaining: Array.isArray(profile.mfaBackupCodesHash) ? profile.mfaBackupCodesHash.length : 0,
    lastAdminLoginAt: profile.lastAdminLoginAt || null,
    assignedBy: profile.assignedBy || null,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
}

export function createAdminRouter(deps = {}) {
  const usersRepo = deps.users || users;
  const resumesRepo = deps.resumes || resumes;
  const auditRepo = deps.securityAuditLogs || securityAuditLogs;
  const adminProfilesRepo = deps.adminProfiles || adminProfiles;
  const adminRolesRepo = deps.adminRoles || adminRoles;
  const securityEventsRepo = deps.securityEvents || securityEvents;
  const sbClient = deps.supabaseClient || supabaseAdmin;

  const authMw = deps.authMiddleware || authMiddleware;
  const legacyMode = Boolean(deps.adminMiddleware && !deps.adminAuthMiddleware);
  const adminMw = deps.adminAuthMiddleware || deps.adminMiddleware || adminAuthMiddleware;
  const adminNoMfaMw = deps.adminAuthNoMfaMiddleware || deps.adminMiddleware || adminAuthNoMfaMiddleware;

  const readLimiter = deps.adminReadLimiter || adminReadLimiter;
  const writeLimiter = deps.adminWriteLimiter || adminWriteLimiter;
  const mfaLimiter = deps.adminMfaLimiter || adminMfaLimiter;

  const dbBuilder = deps.dbBuilder || {
    getOverviewMetrics,
    listManagedRecords,
    createManagedRecord,
    updateManagedRecord,
    detectEntityDuplicates,
    restoreRecordFromHistory,
    previewBulkImport,
  };

  const requirePerm = (code) => {
    if (deps.requirePermission) return deps.requirePermission(code);
    if (legacyMode) return (req, res, next) => next();
    return defaultRequirePermission(code, { securityEventsRepo });
  };

  const requireEntityWritePerm = (req, res, next) => {
    if (legacyMode) return next();
    const cfg = getEntityConfig(req.params.entity);
    return requirePerm(cfg.writePermission)(req, res, next);
  };

  const router = express.Router();

  // ==================== 1. ADMIN AUTH & TOTP MFA ====================
  router.get(
    '/auth/me',
    authMw,
    adminNoMfaMw,
    readLimiter,
    asyncHandler(async (req, res) => {
      const profile = await adminProfilesRepo.findByUserId(req.user.id);
      const role = profile ? await adminRolesRepo.findById(profile.adminRoleId) : null;
      res.json({
        ok: true,
        admin: {
          userId: req.user.id,
          email: req.dbUser?.email || req.user.email,
          name: req.dbUser?.name || '',
          roleSlug: req.admin?.roleSlug || role?.slug || '',
          roleName: req.admin?.roleName || role?.name || '',
          hierarchyLevel: req.admin?.hierarchyLevel || role?.hierarchyLevel || 0,
          permissions: Array.from(req.admin?.permissions || []),
          mfaEnabled: Boolean(profile?.mfaEnabled),
          mfaSessionVerified: Boolean(req.admin?.mfaSessionVerified),
          backupCodesRemaining: Array.isArray(profile?.mfaBackupCodesHash) ? profile.mfaBackupCodesHash.length : 0,
        },
      });
    })
  );

  router.post(
    '/mfa/enroll',
    authMw,
    adminNoMfaMw,
    mfaLimiter,
    asyncHandler(async (req, res) => {
      const profile = await adminProfilesRepo.findByUserId(req.user.id);
      if (!profile || !profile.isActive) {
        throw new AppError({ statusCode: 403, code: 'ADMIN_PROFILE_REQUIRED', message: 'Active admin profile required.', expose: true });
      }
      if (profile.mfaEnabled) {
        throw new AppError({
          statusCode: 409,
          code: 'MFA_ALREADY_ENABLED',
          message: 'MFA is already enabled. Verify with your current authenticator or revoke sessions.',
          expose: true,
        });
      }

      const secret = generateTotpSecret();
      const encryptedSecret = encryptTotpSecret(secret);
      await adminProfilesRepo.updateByUserId(req.user.id, {
        mfaSecretEncrypted: encryptedSecret,
        mfaEnabled: false,
      });

      const email = req.dbUser?.email || req.user.email || req.user.id;
      const otpauthUri = buildOtpAuthUri({ secret, email });

      await recordSecurityAudit({
        userId: req.user.id,
        actorId: req.user.id,
        eventType: 'ADMIN_MFA_ENROLL_STARTED',
        req,
        metadata: { roleSlug: req.admin?.roleSlug || '' },
        auditRepo,
      });

      res.json({
        ok: true,
        otpauthUri,
        manualEntryKey: secret,
        instructions: 'Scan the QR URI in your authenticator app and confirm with POST /api/admin/mfa/verify.',
      });
    })
  );

  router.post(
    '/mfa/verify',
    authMw,
    adminNoMfaMw,
    mfaLimiter,
    validateBody(mfaVerifySchema),
    asyncHandler(async (req, res) => {
      const profile = await adminProfilesRepo.findByUserId(req.user.id);
      if (!profile || !profile.isActive || !profile.mfaSecretEncrypted) {
        throw new AppError({
          statusCode: 400,
          code: 'MFA_NOT_ENROLLED',
          message: 'MFA enrollment has not been initiated for this admin.',
          expose: true,
        });
      }

      const secret = decryptTotpSecret(profile.mfaSecretEncrypted);
      const { code } = req.body;
      let verified = verifyTotpCode(secret, code);
      let usedBackupCode = false;
      let nextBackupHashes = profile.mfaBackupCodesHash;

      if (!verified && profile.mfaEnabled) {
        const backupCheck = verifyAndConsumeBackupCode(code, profile.mfaBackupCodesHash);
        if (backupCheck.valid) {
          verified = true;
          usedBackupCode = true;
          nextBackupHashes = backupCheck.remainingHashes;
        }
      }

      if (!verified) {
        await securityEventsRepo.record?.({
          eventType: 'ADMIN_MFA_FAILED',
          severity: 'high',
          userId: req.user.id,
          ipAddress: req.ip,
          userAgent: req.headers?.['user-agent'],
          details: { roleSlug: req.admin?.roleSlug || '' },
        }).catch(() => {});

        throw new AppError({
          statusCode: 401,
          code: 'INVALID_MFA_CODE',
          message: 'Invalid MFA verification code.',
          expose: true,
        });
      }

      const nowIso = new Date().toISOString();
      let generatedBackupCodes = null;
      const patch = {
        lastAdminLoginAt: nowIso,
      };

      if (!profile.mfaEnabled) {
        const generated = generateBackupCodes();
        generatedBackupCodes = generated.plaintextCodes;
        patch.mfaEnabled = true;
        patch.mfaVerifiedAt = nowIso;
        patch.mfaBackupCodesHash = generated.hashedCodes;
      } else if (usedBackupCode) {
        patch.mfaBackupCodesHash = nextBackupHashes;
      }

      const updatedProfile = await adminProfilesRepo.updateByUserId(req.user.id, patch);
      const role = await adminRolesRepo.findById(updatedProfile.adminRoleId);

      const adminSessionToken = createAdminSessionToken({
        userId: req.user.id,
        roleSlug: role?.slug || req.admin?.roleSlug || '',
        adminTokenVersion: updatedProfile.adminTokenVersion,
        mfaVerified: true,
      });

      await recordSecurityAudit({
        userId: req.user.id,
        actorId: req.user.id,
        eventType: usedBackupCode ? 'ADMIN_MFA_BACKUP_USED' : 'ADMIN_MFA_VERIFIED',
        req,
        metadata: { roleSlug: role?.slug || '' },
        auditRepo,
      });

      res.json({
        ok: true,
        adminSessionToken,
        mfaEnabled: true,
        ...(generatedBackupCodes ? { backupCodes: generatedBackupCodes } : {}),
      });
    })
  );

  router.post(
    '/mfa/revoke-sessions',
    authMw,
    adminMw,
    writeLimiter,
    asyncHandler(async (req, res) => {
      const profile = await adminProfilesRepo.findByUserId(req.user.id);
      const nextVer = Number(profile?.adminTokenVersion ?? 0) + 1;
      await adminProfilesRepo.updateByUserId(req.user.id, {
        adminTokenVersion: nextVer,
      });

      await recordSecurityAudit({
        userId: req.user.id,
        actorId: req.user.id,
        eventType: 'ADMIN_SESSIONS_REVOKED',
        req,
        metadata: { newAdminTokenVersion: nextVer },
        auditRepo,
      });

      res.json({ ok: true, message: 'All active admin MFA sessions have been revoked.' });
    })
  );

  // ==================== 2. OVERVIEW STATS & AUDIT LOGS ====================
  router.get(
    '/stats',
    authMw,
    adminMw,
    requirePerm('dashboard.stats.read'),
    readLimiter,
    asyncHandler(async (req, res) => {
      const [userCount, resumeCount] = await Promise.all([usersRepo.count(), resumesRepo.count()]);
      await recordSecurityAudit({
        userId: req.user.id,
        actorId: req.user.id,
        eventType: 'ADMIN_ACTION',
        req,
        metadata: { action: 'view_stats', roleSlug: req.admin?.roleSlug || 'admin' },
        auditRepo,
      });
      res.json({ ok: true, users: userCount, resumes: resumeCount });
    })
  );

  router.get(
    '/audit-logs',
    authMw,
    adminMw,
    requirePerm('audit.logs.read'),
    readLimiter,
    asyncHandler(async (req, res) => {
      const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
      const userId = req.query.userId ? String(req.query.userId).trim() : null;
      const eventType = req.query.eventType ? String(req.query.eventType).trim() : null;
      const logs = await auditRepo.listRecent({ limit, userId, eventType });
      res.json({ ok: true, logs });
    })
  );

  // ==================== 3. ADMIN GOVERNANCE & ROLE ASSIGNMENT ====================
  router.get(
    '/admins',
    authMw,
    adminMw,
    requirePerm('admin.roles.assign'),
    readLimiter,
    asyncHandler(async (req, res) => {
      const [profiles, roles] = await Promise.all([
        adminProfilesRepo.listAll(),
        adminRolesRepo.listAll(),
      ]);
      const roleById = new Map(roles.map((r) => [r.id, r]));
      const enriched = await Promise.all(
        profiles.map(async (p) => {
          const u = await usersRepo.findById(p.userId);
          return sanitizeAdminProfileResponse(p, roleById.get(p.adminRoleId), u);
        })
      );
      res.json({ ok: true, admins: enriched, roles });
    })
  );

  router.put(
    '/admins/:id/role',
    authMw,
    adminMw,
    requirePerm('admin.roles.assign'),
    writeLimiter,
    validateParams(userIdParamSchema),
    validateBody(adminRoleAssignSchema),
    asyncHandler(async (req, res) => {
      const targetUserId = req.params.id;
      const { roleSlug, isActive, reason } = req.body;

      if (targetUserId === req.user.id && (!isActive || roleSlug !== 'super_admin')) {
        throw new AppError({
          statusCode: 400,
          code: 'CANNOT_DEMOTE_SELF',
          message: 'Super Admins cannot demote or deactivate their own admin profile.',
          expose: true,
        });
      }

      const [targetUser, targetRole, existingProfile] = await Promise.all([
        usersRepo.findById(targetUserId),
        adminRolesRepo.findBySlug(roleSlug),
        adminProfilesRepo.findByUserId(targetUserId),
      ]);

      if (!targetUser) {
        throw new AppError({ statusCode: 404, code: 'USER_NOT_FOUND', message: 'User not found', expose: true });
      }
      if (!targetRole) {
        throw new AppError({ statusCode: 400, code: 'INVALID_ADMIN_ROLE', message: 'Admin role not found', expose: true });
      }

      if (existingProfile) {
        const currentRole = await adminRolesRepo.findById(existingProfile.adminRoleId);
        const leavingSuperAdmin =
          currentRole?.slug === 'super_admin' &&
          existingProfile.isActive &&
          (!isActive || roleSlug !== 'super_admin');

        if (leavingSuperAdmin) {
          const activeSuperCount = await adminProfilesRepo.countActiveByRoleSlug('super_admin');
          if (activeSuperCount <= 1) {
            throw new AppError({
              statusCode: 409,
              code: 'LAST_SUPER_ADMIN',
              message: 'Cannot demote or deactivate the last active Super Admin.',
              expose: true,
            });
          }
        }
      }

      if (normalizeRole(targetUser.role) !== 'admin') {
        await usersRepo.update(targetUser.id, { role: 'admin' });
      }

      const savedProfile = await adminProfilesRepo.upsertProfile({
        userId: targetUser.id,
        adminRoleId: targetRole.id,
        isActive,
        assignedBy: req.user.id,
      });

      if (existingProfile) {
        await adminProfilesRepo.updateByUserId(targetUser.id, {
          adminTokenVersion: Number(existingProfile.adminTokenVersion ?? 0) + 1,
        });
      }

      await recordSecurityAudit({
        userId: targetUser.id,
        actorId: req.user.id,
        eventType: 'ADMIN_ROLE_ASSIGNED',
        req,
        metadata: { roleSlug, isActive, reason },
        auditRepo,
      });

      res.json({
        ok: true,
        admin: sanitizeAdminProfileResponse(savedProfile, targetRole, targetUser),
      });
    })
  );

  // ==================== 4. FOUNDER ENTITLEMENT & USER ROLE ====================
  router.post(
    '/users/:id/founder',
    authMw,
    adminMw,
    requirePerm('founder.entitlement.manage'),
    writeLimiter,
    validateParams(userIdParamSchema),
    validateBody(founderUpdateSchema),
    asyncHandler(async (req, res) => {
      const targetUser = await usersRepo.findById(req.params.id);
      if (!targetUser) {
        throw new AppError({ statusCode: 404, code: 'USER_NOT_FOUND', message: 'User not found', expose: true });
      }

      const nowIso = new Date().toISOString();
      const { granted, reason } = req.body;

      let patch;
      if (granted) {
        patch = {
          isFounderLifetime: true,
          entitlementTier: 'FOUNDER',
          founderGrantedAt: targetUser.founderGrantedAt || nowIso,
          founderGrantedBy: req.user.id,
          founderRevokedAt: null,
          plan: 'PRO',
          subscriptionStatus: 'active',
        };
      } else {
        const hasActivePaidSub =
          targetUser.subscriptionEndDate &&
          !Number.isNaN(new Date(targetUser.subscriptionEndDate).getTime()) &&
          new Date(targetUser.subscriptionEndDate).getTime() > Date.now() &&
          ['active', 'canceled'].includes(String(targetUser.subscriptionStatus || '').toLowerCase());

        patch = {
          isFounderLifetime: false,
          entitlementTier: hasActivePaidSub ? 'PRO' : 'FREE',
          founderRevokedAt: nowIso,
          plan: hasActivePaidSub ? 'PRO' : 'FREE',
          subscriptionStatus: hasActivePaidSub ? targetUser.subscriptionStatus : 'inactive',
        };
      }

      const updated = await usersRepo.update(targetUser.id, patch);

      await recordSecurityAudit({
        userId: targetUser.id,
        actorId: req.user.id,
        eventType: granted ? 'FOUNDER_GRANTED' : 'FOUNDER_REVOKED',
        req,
        metadata: { reason, targetRole: normalizeRole(updated.role) },
        auditRepo,
      });

      res.json({
        ok: true,
        user: getEffectiveUserResponse(updated),
      });
    })
  );

  router.patch(
    '/users/:id/role',
    authMw,
    adminMw,
    requirePerm('admin.roles.assign'),
    writeLimiter,
    validateParams(userIdParamSchema),
    validateBody(roleUpdateSchema),
    asyncHandler(async (req, res) => {
      const targetUser = await usersRepo.findById(req.params.id);
      if (!targetUser) {
        throw new AppError({ statusCode: 404, code: 'USER_NOT_FOUND', message: 'User not found', expose: true });
      }

      const nextRole = normalizeRole(req.body.role);
      const prevRole = normalizeRole(targetUser.role);
      if (targetUser.id === req.user.id && nextRole !== 'admin') {
        throw new AppError({
          statusCode: 400,
          code: 'CANNOT_DEMOTE_SELF',
          message: 'Administrators cannot remove their own admin role.',
          expose: true,
        });
      }

      if (!legacyMode && nextRole !== 'admin') {
        const existingProfile = await adminProfilesRepo.findByUserId(targetUser.id);
        if (existingProfile?.isActive) {
          const currentRole = await adminRolesRepo.findById(existingProfile.adminRoleId);
          if (currentRole?.slug === 'super_admin') {
            const activeSuperCount = await adminProfilesRepo.countActiveByRoleSlug('super_admin');
            if (activeSuperCount <= 1) {
              throw new AppError({
                statusCode: 409,
                code: 'LAST_SUPER_ADMIN',
                message: 'Cannot remove admin role from the last active Super Admin.',
                expose: true,
              });
            }
          }
          await adminProfilesRepo.updateByUserId(targetUser.id, {
            isActive: false,
            adminTokenVersion: Number(existingProfile.adminTokenVersion ?? 0) + 1,
          });
        }
      }

      const nextTokenVersion = Number(targetUser.tokenVersion ?? 0) + 1;
      const updated = await usersRepo.update(targetUser.id, {
        role: nextRole,
        tokenVersion: nextTokenVersion,
        refreshTokenHash: null,
      });

      await recordSecurityAudit({
        userId: targetUser.id,
        actorId: req.user.id,
        eventType: 'ROLE_CHANGED',
        req,
        metadata: { fromRole: prevRole, toRole: nextRole, reason: req.body.reason || '' },
        auditRepo,
      });

      res.json({
        ok: true,
        user: getEffectiveUserResponse(updated),
      });
    })
  );

  // ==================== 5. PHASE 4: OVERVIEW, USERS (PII-MASKED) & SECURITY EVENTS ====================
  router.get(
    '/overview',
    authMw,
    adminMw,
    requirePerm('dashboard.stats.read'),
    readLimiter,
    asyncHandler(async (req, res) => {
      const overview = await dbBuilder.getOverviewMetrics();
      res.json({ ok: true, ...overview });
    })
  );

  router.get(
    '/users',
    authMw,
    adminMw,
    requirePerm('users.read'),
    readLimiter,
    asyncHandler(async (req, res) => {
      const page = Math.max(1, Number(req.query.page) || 1);
      const pageSize = Math.min(50, Math.max(1, Number(req.query.pageSize) || 20));
      const search = String(req.query.search || '').trim();
      const from = (page - 1) * pageSize;
      const to = from + pageSize - 1;

      const isSuperAdmin = req.admin?.roleSlug === 'super_admin';
      const maskEmail = (email) => {
        if (!email || isSuperAdmin) return email || '';
        const [local, domain] = String(email).split('@');
        if (!domain) return '***';
        return `${local.slice(0, 2)}***@${domain}`;
      };

      if (!sbClient) {
        throw new AppError({ statusCode: 503, code: 'DB_UNAVAILABLE', message: 'Database is not configured.' });
      }

      let q = sbClient
        .from('users')
        .select('id, email, name, role, plan, entitlement_tier, is_founder_lifetime, account_status, email_verified, created_at', {
          count: 'exact',
        })
        .order('created_at', { ascending: false })
        .range(from, to);

      if (search) {
        const clean = search.replace(/[%_,().]/g, '');
        if (clean) q = q.or(`email.ilike.%${clean}%,name.ilike.%${clean}%`);
      }

      const { data, count, error } = await q;
      if (error) throw error;

      res.json({
        ok: true,
        users: (data || []).map((u) => ({
          id: u.id,
          email: maskEmail(u.email),
          name: u.name || '',
          role: normalizeRole(u.role),
          plan: u.plan || 'FREE',
          entitlementTier: u.entitlement_tier || 'FREE',
          isFounderLifetime: Boolean(u.is_founder_lifetime),
          status: u.account_status || 'active',
          emailVerified: Boolean(u.email_verified),
          createdAt: u.created_at,
        })),
        total: Number(count || 0),
        page,
        pageSize,
      });
    })
  );

  router.get(
    '/security-events',
    authMw,
    adminMw,
    requirePerm('audit.logs.read'),
    readLimiter,
    asyncHandler(async (req, res) => {
      const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
      const status = req.query.status ? String(req.query.status).trim() : null;
      const severity = req.query.severity ? String(req.query.severity).trim() : null;
      const events = await securityEventsRepo.listRecent({ limit, status, severity });
      res.json({ ok: true, events });
    })
  );

  router.patch(
    '/security-events/:id',
    authMw,
    adminMw,
    requirePerm('security.events.manage'),
    writeLimiter,
    validateParams(securityEventIdParamSchema),
    validateBody(z.object({ status: z.enum(['acknowledged', 'resolved']) })),
    asyncHandler(async (req, res) => {
      if (!sbClient) {
        throw new AppError({ statusCode: 503, code: 'DB_UNAVAILABLE', message: 'Database is not configured.' });
      }
      const { data, error } = await sbClient
        .from('security_events')
        .update({
          status: req.body.status,
          resolved_by: req.user.id,
          resolved_at: new Date().toISOString(),
        })
        .eq('id', req.params.id)
        .select()
        .single();
      if (error) throw error;
      res.json({ ok: true, event: data });
    })
  );

  // ==================== 6. PHASE 5: DATABASE BUILDER ====================
  router.get(
    '/db/entities',
    authMw,
    adminMw,
    requirePerm('taxonomy.read'),
    readLimiter,
    (req, res) => {
      const entities = Object.entries(MANAGED_ENTITIES).map(([key, cfg]) => ({
        key,
        label: cfg.label,
        writePermission: cfg.writePermission,
        searchColumns: cfg.searchColumns,
      }));
      res.json({ ok: true, entities });
    }
  );

  router.get(
    '/db/:entity',
    authMw,
    adminMw,
    requirePerm('taxonomy.read'),
    readLimiter,
    asyncHandler(async (req, res) => {
      const result = await dbBuilder.listManagedRecords(req.params.entity, {
        search: req.query.search,
        isActive: req.query.isActive,
        page: req.query.page,
        pageSize: req.query.pageSize,
        sortBy: req.query.sortBy,
        sortDir: req.query.sortDir,
      });
      res.json({ ok: true, ...result });
    })
  );

  router.get(
    '/db/:entity/duplicates',
    authMw,
    adminMw,
    requirePerm('taxonomy.read'),
    readLimiter,
    asyncHandler(async (req, res) => {
      const duplicates = await dbBuilder.detectEntityDuplicates(req.params.entity);
      res.json({ ok: true, duplicates });
    })
  );

  router.get(
    '/db/:entity/export',
    authMw,
    adminMw,
    requirePerm('data.import_export'),
    readLimiter,
    asyncHandler(async (req, res) => {
      const result = await dbBuilder.listManagedRecords(req.params.entity, { page: 1, pageSize: 1000 });
      if (sbClient) {
        await sbClient.from('data_import_jobs').insert({
          initiated_by: req.user.id,
          job_type: 'export',
          target_table: getEntityConfig(req.params.entity).table,
          file_format: 'json',
          total_rows: result.rows.length,
          processed_rows: result.rows.length,
          failed_rows: 0,
          status: 'completed',
          completed_at: new Date().toISOString(),
        }).catch(() => {});
      }
      res.json({ ok: true, entity: req.params.entity, rows: result.rows });
    })
  );

  router.post(
    '/db/:entity/import/preview',
    authMw,
    adminMw,
    requirePerm('data.import_export'),
    writeLimiter,
    validateBody(z.object({ rows: z.array(z.record(z.string(), z.unknown())).min(1).max(200) })),
    asyncHandler(async (req, res) => {
      const preview = await dbBuilder.previewBulkImport(req.params.entity, req.body.rows);
      res.json({ ok: true, ...preview });
    })
  );

  router.post(
    '/db/:entity/import',
    authMw,
    adminMw,
    requirePerm('data.import_export'),
    writeLimiter,
    validateBody(
      z.object({
        rows: z.array(z.record(z.string(), z.unknown())).min(1).max(200),
        approved: z.literal(true, { message: 'Explicit administrator approval is required before importing.' }),
        reason: z.string().trim().max(300).optional().default('Bulk JSON import'),
      })
    ),
    asyncHandler(async (req, res) => {
      const cfg = getEntityConfig(req.params.entity);
      const preview = await dbBuilder.previewBulkImport(req.params.entity, req.body.rows);
      if (!preview.canCommit) {
        throw new AppError({
          statusCode: 400,
          code: 'IMPORT_VALIDATION_FAILED',
          message: `Import aborted: ${preview.invalidRows} invalid and ${preview.conflictRows} conflicting row(s).`,
          expose: true,
          details: {
            invalidRows: preview.invalidRows,
            conflictRows: preview.conflictRows,
            previewRows: preview.previewRows.filter((r) => r.status !== 'valid').slice(0, 20),
          },
        });
      }

      let processed = 0;
      let failed = 0;
      const errors = [];

      for (let i = 0; i < req.body.rows.length; i += 1) {
        try {
          await dbBuilder.createManagedRecord(req.params.entity, req.body.rows[i], {
            actorId: req.user.id,
            reason: req.body.reason || 'Bulk JSON import',
          });
          processed += 1;
        } catch (err) {
          failed += 1;
          errors.push({ rowIndex: i, message: err?.message || 'Insert failed' });
        }
      }

      if (sbClient) {
        await sbClient.from('data_import_jobs').insert({
          initiated_by: req.user.id,
          job_type: 'import',
          target_table: cfg.table,
          file_format: 'json',
          total_rows: req.body.rows.length,
          processed_rows: processed,
          failed_rows: failed,
          status: failed > 0 && processed === 0 ? 'failed' : 'completed',
          validation_report: { errors: errors.slice(0, 25) },
          completed_at: new Date().toISOString(),
        }).catch(() => {});
      }

      await recordSecurityAudit({
        userId: req.user.id,
        actorId: req.user.id,
        eventType: 'ADMIN_BULK_IMPORT',
        req,
        metadata: { entity: req.params.entity, processed, failed, reason: req.body.reason },
        auditRepo,
      });

      res.status(201).json({ ok: true, processed, failed, errors });
    })
  );

  router.post(
    '/db/:entity',
    authMw,
    adminMw,
    requireEntityWritePerm,
    writeLimiter,
    asyncHandler(async (req, res) => {
      const created = await dbBuilder.createManagedRecord(req.params.entity, req.body?.data || req.body, {
        actorId: req.user.id,
        reason: req.body?.reason || '',
      });
      res.status(201).json({ ok: true, record: created });
    })
  );

  router.patch(
    '/db/:entity/:id',
    authMw,
    adminMw,
    requireEntityWritePerm,
    writeLimiter,
    validateParams(z.object({ entity: z.string().min(1), id: z.string().uuid('Invalid record ID') })),
    asyncHandler(async (req, res) => {
      const updated = await dbBuilder.updateManagedRecord(
        req.params.entity,
        req.params.id,
        req.body?.data || req.body,
        { actorId: req.user.id, reason: req.body?.reason || '' }
      );
      res.json({ ok: true, record: updated });
    })
  );

  router.get(
    '/db/:entity/:id/history',
    authMw,
    adminMw,
    requirePerm('taxonomy.read'),
    readLimiter,
    validateParams(z.object({ entity: z.string().min(1), id: z.string().uuid('Invalid record ID') })),
    asyncHandler(async (req, res) => {
      if (!sbClient) {
        throw new AppError({ statusCode: 503, code: 'DB_UNAVAILABLE', message: 'Database is not configured.' });
      }
      const cfg = getEntityConfig(req.params.entity);
      const { data, error } = await sbClient
        .from('data_change_history')
        .select('*')
        .eq('table_name', cfg.table)
        .eq('record_id', req.params.id)
        .order('created_at', { ascending: false })
        .limit(50);
      if (error) throw error;
      res.json({ ok: true, history: data || [] });
    })
  );

  router.post(
    '/db/:entity/:id/restore/:historyId',
    authMw,
    adminMw,
    requirePerm('records.restore'),
    writeLimiter,
    validateParams(
      z.object({
        entity: z.string().min(1),
        id: z.string().uuid('Invalid record ID'),
        historyId: z.string().uuid('Invalid history ID'),
      })
    ),
    asyncHandler(async (req, res) => {
      const restored = await dbBuilder.restoreRecordFromHistory(
        req.params.entity,
        req.params.id,
        req.params.historyId,
        { actorId: req.user.id, reason: req.body?.reason || '' }
      );
      res.json({ ok: true, record: restored });
    })
  );

  return router;
}

export default createAdminRouter();
