import express from 'express';
import { z } from 'zod';
import { users, resumes, securityAuditLogs } from '../lib/db.js';
import authMiddleware from '../middleware/auth.js';
import adminMiddleware from '../middleware/admin.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { validateBody, validateParams } from '../middleware/validate.js';
import AppError from '../shared/errors/AppError.js';
import { recordSecurityAudit } from '../services/auditLog.service.js';
import { getEffectiveUserResponse, normalizeRole } from '../utils/premium.js';

const userIdParamSchema = z.object({
  id: z.string().uuid('Invalid user ID'),
});

const founderUpdateSchema = z.object({
  granted: z.boolean(),
  reason: z.string().trim().max(300).optional().default(''),
});

const roleUpdateSchema = z.object({
  role: z.enum(['user', 'admin']),
  reason: z.string().trim().max(300).optional().default(''),
});

export function createAdminRouter(deps = {}) {
  const usersRepo = deps.users || users;
  const resumesRepo = deps.resumes || resumes;
  const auditRepo = deps.securityAuditLogs || securityAuditLogs;
  const authMw = deps.authMiddleware || authMiddleware;
  const adminMw = deps.adminMiddleware || adminMiddleware;

  const router = express.Router();

  router.get(
    '/stats',
    authMw,
    adminMw,
    asyncHandler(async (req, res) => {
      const [userCount, resumeCount] = await Promise.all([usersRepo.count(), resumesRepo.count()]);
      await recordSecurityAudit({
        userId: req.user.id,
        actorId: req.user.id,
        eventType: 'ADMIN_ACTION',
        req,
        metadata: { action: 'view_stats' },
        auditRepo,
      });
      res.json({ ok: true, users: userCount, resumes: resumeCount });
    })
  );

  router.get(
    '/audit-logs',
    authMw,
    adminMw,
    asyncHandler(async (req, res) => {
      const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
      const userId = req.query.userId ? String(req.query.userId).trim() : null;
      const eventType = req.query.eventType ? String(req.query.eventType).trim() : null;
      const logs = await auditRepo.listRecent({ limit, userId, eventType });
      res.json({ ok: true, logs });
    })
  );

  router.post(
    '/users/:id/founder',
    authMw,
    adminMw,
    validateParams(userIdParamSchema),
    validateBody(founderUpdateSchema),
    asyncHandler(async (req, res) => {
      const targetUser = await usersRepo.findById(req.params.id);
      if (!targetUser) {
        throw new AppError({ statusCode: 404, code: 'USER_NOT_FOUND', message: 'User not found', expose: true });
      }

      const founderUserId = String(process.env.FOUNDER_USER_ID || '').trim();
      if (!founderUserId) {
        throw new AppError({
          statusCode: 503,
          code: 'FOUNDER_NOT_CONFIGURED',
          message: 'Founder provisioning is unavailable until FOUNDER_USER_ID is configured privately.',
          expose: true,
        });
      }
      if (targetUser.id !== founderUserId) {
        throw new AppError({
          statusCode: 403,
          code: 'FOUNDER_TARGET_NOT_ALLOWED',
          message: 'Founder entitlement can only be managed for the configured owner account.',
          expose: true,
        });
      }

      const nowIso = new Date().toISOString();
      const { granted, reason } = req.body;

      let patch;
      if (granted) {
        if (!targetUser.emailVerified) {
          throw new AppError({
            statusCode: 403,
            code: 'FOUNDER_EMAIL_NOT_VERIFIED',
            message: 'Founder entitlement requires a verified owner account.',
            expose: true,
          });
        }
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

  return router;
}

export default createAdminRouter();
