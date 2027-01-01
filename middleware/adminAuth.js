import AppError from '../shared/errors/AppError.js';
import { users } from '../lib/db.js';
import {
  adminProfiles,
  adminRoles,
  securityEvents,
  CANONICAL_ROLE_PERMISSIONS,
} from '../lib/adminDb.js';
import { isAdminRole } from '../utils/premium.js';
import { verifyAdminSessionToken } from '../services/adminMfa.service.js';

async function safeRecordSecurityEvent(eventsRepo, payload) {
  try {
    if (eventsRepo?.record) await eventsRepo.record(payload);
  } catch {
    // Best-effort security event telemetry
  }
}

export function extractAdminSessionToken(req) {
  const headerToken = req.headers?.['x-admin-session'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  const cookieToken = req.cookies?.admin_session;
  if (typeof cookieToken === 'string' && cookieToken.trim()) {
    return cookieToken.trim();
  }
  return null;
}

/**
 * Creates server-side Admin Authentication & RBAC middleware.
 * Must run AFTER authMiddleware so req.user / req.dbUser is already verified.
 *
 * - Enforces active admin_profiles row and valid admin_roles assignment.
 * - When requireMfa = true (default for all privileged operations):
 *   - Requires mfaEnabled = true on admin_profiles (403 MFA_ENROLLMENT_REQUIRED otherwise)
 *   - Requires a valid, non-revoked X-Admin-Session / admin_session JWT matching adminTokenVersion.
 */
export function createAdminAuthMiddleware({
  requireMfa = true,
  usersRepo = users,
  adminProfilesRepo = adminProfiles,
  adminRolesRepo = adminRoles,
  securityEventsRepo = securityEvents,
} = {}) {
  return async function adminAuthMiddleware(req, res, next) {
    try {
      const user = req.dbUser || (req.user?.id ? await usersRepo.findById(req.user.id) : null);
      if (!user || !isAdminRole(user)) {
        await safeRecordSecurityEvent(securityEventsRepo, {
          eventType: 'UNAUTHORIZED_ADMIN_ACCESS',
          severity: 'medium',
          userId: req.user?.id || null,
          ipAddress: req.ip,
          userAgent: req.headers?.['user-agent'],
          details: { path: req.originalUrl, method: req.method },
        });
        return next(
          new AppError({
            statusCode: 403,
            code: 'FORBIDDEN',
            message: 'Admin access required',
            expose: true,
          })
        );
      }

      const profile = await adminProfilesRepo.findByUserId(user.id);
      if (!profile || !profile.isActive) {
        await safeRecordSecurityEvent(securityEventsRepo, {
          eventType: 'INACTIVE_OR_UNASSIGNED_ADMIN',
          severity: 'high',
          userId: user.id,
          ipAddress: req.ip,
          userAgent: req.headers?.['user-agent'],
          details: { path: req.originalUrl },
        });
        return next(
          new AppError({
            statusCode: 403,
            code: 'ADMIN_PROFILE_REQUIRED',
            message: 'Active administrator role assignment is required.',
            expose: true,
          })
        );
      }

      const role = await adminRolesRepo.findById(profile.adminRoleId);
      if (!role) {
        return next(
          new AppError({
            statusCode: 403,
            code: 'ADMIN_ROLE_INVALID',
            message: 'Administrator role configuration is invalid.',
            expose: true,
          })
        );
      }

      let dbPerms = [];
      try {
        dbPerms = await adminRolesRepo.getPermissionsForRole(role.id);
      } catch {
        dbPerms = [];
      }
      const permList = dbPerms.length > 0
        ? dbPerms
        : (CANONICAL_ROLE_PERMISSIONS[role.slug] || []);

      let mfaSessionVerified = false;
      if (requireMfa) {
        if (!profile.mfaEnabled) {
          return next(
            new AppError({
              statusCode: 403,
              code: 'MFA_ENROLLMENT_REQUIRED',
              message: 'Multi-factor authentication (MFA) must be enrolled and verified before accessing admin resources.',
              expose: true,
            })
          );
        }

        const sessionToken = extractAdminSessionToken(req);
        if (!sessionToken) {
          return next(
            new AppError({
              statusCode: 401,
              code: 'ADMIN_MFA_REQUIRED',
              message: 'Admin MFA session verification is required.',
              expose: true,
            })
          );
        }

        let decoded;
        try {
          decoded = verifyAdminSessionToken(sessionToken);
        } catch (err) {
          const isExpired = err?.name === 'TokenExpiredError';
          return next(
            new AppError({
              statusCode: 401,
              code: isExpired ? 'ADMIN_SESSION_EXPIRED' : 'ADMIN_SESSION_INVALID',
              message: isExpired
                ? 'Admin MFA session expired. Please verify your MFA code again.'
                : 'Invalid admin MFA session.',
              expose: true,
            })
          );
        }

        if (
          decoded.userId !== user.id ||
          decoded.mfaVerified !== true ||
          Number(decoded.adminTokenVersion ?? 0) !== Number(profile.adminTokenVersion ?? 0)
        ) {
          return next(
            new AppError({
              statusCode: 401,
              code: 'ADMIN_SESSION_REVOKED',
              message: 'Admin session has been revoked or invalidated. Please verify MFA again.',
              expose: true,
            })
          );
        }
        mfaSessionVerified = true;
      }

      req.dbUser = user;
      req.admin = {
        userId: user.id,
        roleId: role.id,
        roleSlug: role.slug,
        roleName: role.name,
        hierarchyLevel: role.hierarchyLevel,
        permissions: new Set(permList),
        mfaEnabled: Boolean(profile.mfaEnabled),
        mfaSessionVerified,
        adminTokenVersion: Number(profile.adminTokenVersion ?? 0),
      };

      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requirePermission(permissionCode, { securityEventsRepo = securityEvents } = {}) {
  return async function permissionMiddleware(req, res, next) {
    if (!req.admin || !req.admin.permissions?.has(permissionCode)) {
      await safeRecordSecurityEvent(securityEventsRepo, {
        eventType: 'ADMIN_PERMISSION_DENIED',
        severity: 'medium',
        userId: req.user?.id || null,
        ipAddress: req.ip,
        userAgent: req.headers?.['user-agent'],
        details: {
          requiredPermission: permissionCode,
          roleSlug: req.admin?.roleSlug || 'none',
          path: req.originalUrl,
        },
      });
      return next(
        new AppError({
          statusCode: 403,
          code: 'PERMISSION_DENIED',
          message: `Missing required permission: ${permissionCode}`,
          expose: true,
        })
      );
    }
    return next();
  };
}

export const adminAuthMiddleware = createAdminAuthMiddleware({ requireMfa: true });
export const adminAuthNoMfaMiddleware = createAdminAuthMiddleware({ requireMfa: false });
