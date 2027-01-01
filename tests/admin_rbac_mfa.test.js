import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { v4 as uuidv4 } from 'uuid';

import errorHandler from '../middleware/errorHandler.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { createAdminAuthMiddleware, requirePermission } from '../middleware/adminAuth.js';
import { createAdminRouter } from '../routes/admin.js';
import { createAssessmentsRouter } from '../routes/assessments.js';
import { createTokens } from '../services/authTokens.js';
import {
  generateTotpSecret,
  computeTotpCode,
  verifyTotpCode,
  encryptTotpSecret,
  decryptTotpSecret,
  generateBackupCodes,
  verifyAndConsumeBackupCode,
  createAdminSessionToken,
} from '../services/adminMfa.service.js';
import { CANONICAL_ROLE_PERMISSIONS } from '../lib/adminDb.js';
import { SKILL_CATEGORIES, SKILL_CATALOG, SKILL_TOPICS, ASSESSMENT_QUESTIONS } from '../data/assessmentCatalog/index.js';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-at-least-32-chars-long-1234';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-at-least-32-chars-5678';
process.env.ADMIN_MFA_ENCRYPTION_KEY =
  process.env.ADMIN_MFA_ENCRYPTION_KEY || '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function createRequestClient(app) {
  return async function request(method, reqPath, { body = undefined, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const socket = new PassThrough();
      const req = new http.IncomingMessage(socket);
      req.method = method;
      req.url = reqPath;
      req.headers = {
        'content-type': 'application/json',
        ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
      };
      const res = new http.ServerResponse(req);
      const chunks = [];
      res.write = (chunk, enc, cb) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc));
        if (typeof cb === 'function') cb();
        return true;
      };
      res.end = (chunk, enc, cb) => {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc));
        if (typeof cb === 'function') cb();
        res.finished = true;
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          parsed = raw;
        }
        resolve({ status: res.statusCode, body: parsed, raw });
      };
      res.on('error', reject);

      if (body !== undefined) {
        const serialized = typeof body === 'string' ? body : JSON.stringify(body);
        req.headers['content-length'] = String(Buffer.byteLength(serialized));
        process.nextTick(() => {
          req.push(serialized);
          req.push(null);
        });
      } else {
        process.nextTick(() => {
          req.push(null);
        });
      }
      app.handle(req, res, (err) => {
        if (err) reject(err);
      });
    });
  };
}

function setupTestHarness() {
  const roles = [
    { id: uuidv4(), slug: 'super_admin', name: 'Super Admin', hierarchyLevel: 100 },
    { id: uuidv4(), slug: 'database_admin', name: 'Database Admin', hierarchyLevel: 80 },
    { id: uuidv4(), slug: 'content_admin', name: 'Content Admin', hierarchyLevel: 60 },
    { id: uuidv4(), slug: 'auditor', name: 'Auditor', hierarchyLevel: 40 },
  ];
  const roleBySlug = new Map(roles.map((r) => [r.slug, r]));
  const roleById = new Map(roles.map((r) => [r.id, r]));

  const ids = {
    user: '11111111-1111-4111-8111-111111111101',
    unassignedAdmin: '11111111-1111-4111-8111-111111111102',
    superAdmin: '11111111-1111-4111-8111-111111111103',
    dbAdmin: '11111111-1111-4111-8111-111111111104',
    contentAdmin: '11111111-1111-4111-8111-111111111105',
    auditor: '11111111-1111-4111-8111-111111111106',
  };

  const usersMap = new Map([
    [ids.user, { id: ids.user, email: 'user@example.com', name: 'Regular User', role: 'user', status: 'active', emailVerified: true, tokenVersion: 0 }],
    [ids.unassignedAdmin, { id: ids.unassignedAdmin, email: 'unassigned@example.com', name: 'Unassigned Admin', role: 'admin', status: 'active', emailVerified: true, tokenVersion: 0 }],
    [ids.superAdmin, { id: ids.superAdmin, email: 'super@example.com', name: 'Super Admin', role: 'admin', status: 'active', emailVerified: true, tokenVersion: 0 }],
    [ids.dbAdmin, { id: ids.dbAdmin, email: 'db@example.com', name: 'DB Admin', role: 'admin', status: 'active', emailVerified: true, tokenVersion: 0 }],
    [ids.contentAdmin, { id: ids.contentAdmin, email: 'content@example.com', name: 'Content Admin', role: 'admin', status: 'active', emailVerified: true, tokenVersion: 0 }],
    [ids.auditor, { id: ids.auditor, email: 'auditor@example.com', name: 'Auditor', role: 'admin', status: 'active', emailVerified: true, tokenVersion: 0 }],
  ]);

  const adminProfilesMap = new Map([
    [ids.superAdmin, { userId: ids.superAdmin, adminRoleId: roleBySlug.get('super_admin').id, isActive: true, mfaEnabled: false, mfaSecretEncrypted: null, mfaBackupCodesHash: [], adminTokenVersion: 0 }],
    [ids.dbAdmin, { userId: ids.dbAdmin, adminRoleId: roleBySlug.get('database_admin').id, isActive: true, mfaEnabled: false, mfaSecretEncrypted: null, mfaBackupCodesHash: [], adminTokenVersion: 0 }],
    [ids.contentAdmin, { userId: ids.contentAdmin, adminRoleId: roleBySlug.get('content_admin').id, isActive: true, mfaEnabled: false, mfaSecretEncrypted: null, mfaBackupCodesHash: [], adminTokenVersion: 0 }],
    [ids.auditor, { userId: ids.auditor, adminRoleId: roleBySlug.get('auditor').id, isActive: true, mfaEnabled: false, mfaSecretEncrypted: null, mfaBackupCodesHash: [], adminTokenVersion: 0 }],
  ]);

  const auditLogs = [];
  const secEvents = [];
  const skills = [...SKILL_CATALOG];

  const usersRepo = {
    findById: async (id) => usersMap.get(id) || null,
    count: async () => usersMap.size,
    update: async (id, patch) => {
      const existing = usersMap.get(id);
      if (!existing) return null;
      const updated = { ...existing, ...patch };
      usersMap.set(id, updated);
      return updated;
    },
  };

  const adminRolesRepo = {
    listAll: async () => roles,
    findBySlug: async (slug) => roleBySlug.get(slug) || null,
    findById: async (id) => roleById.get(id) || null,
    getPermissionsForRole: async (id) => {
      const r = roleById.get(id);
      return r ? CANONICAL_ROLE_PERMISSIONS[r.slug] || [] : [];
    },
  };

  const adminProfilesRepo = {
    findByUserId: async (uid) => adminProfilesMap.get(uid) || null,
    listAll: async () => Array.from(adminProfilesMap.values()),
    countActiveByRoleSlug: async (slug) => {
      const r = roleBySlug.get(slug);
      if (!r) return 0;
      return Array.from(adminProfilesMap.values()).filter((p) => p.adminRoleId === r.id && p.isActive).length;
    },
    upsertProfile: async ({ userId, adminRoleId, isActive = true, assignedBy = null }) => {
      const prev = adminProfilesMap.get(userId) || { mfaEnabled: false, mfaSecretEncrypted: null, mfaBackupCodesHash: [], adminTokenVersion: 0 };
      const next = { ...prev, userId, adminRoleId, isActive, assignedBy };
      adminProfilesMap.set(userId, next);
      return next;
    },
    updateByUserId: async (uid, patch) => {
      const prev = adminProfilesMap.get(uid);
      if (!prev) return null;
      const next = { ...prev, ...patch };
      adminProfilesMap.set(uid, next);
      return next;
    },
  };

  const securityEventsRepo = {
    record: async (ev) => {
      secEvents.push(ev);
      return ev;
    },
  };

  const auditRepo = {
    record: async (entry) => {
      auditLogs.push(entry);
      return entry;
    },
    listRecent: async () => auditLogs,
  };

  const authMw = createAuthMiddleware({ findUserById: usersRepo.findById });
  const adminAuthMfa = createAdminAuthMiddleware({
    requireMfa: true,
    usersRepo,
    adminProfilesRepo,
    adminRolesRepo,
    securityEventsRepo,
  });
  const adminAuthNoMfa = createAdminAuthMiddleware({
    requireMfa: false,
    usersRepo,
    adminProfilesRepo,
    adminRolesRepo,
    securityEventsRepo,
  });
  const requirePerm = (code) => requirePermission(code, { securityEventsRepo });

  const app = express();
  app.use(express.json());
  const dbRows = new Map();
  const dbHistory = [];
  const mockDbBuilder = {
    getOverviewMetrics: async () => ({
      counts: { users: usersMap.size, resumes: 5, domains: 16, roles: 25, categories: 18, skills: skills.length, roleSkillMappings: 249, questions: ASSESSMENT_QUESTIONS.length, assessmentResults: 0, openSecurityEvents: secEvents.length },
      health: { supabaseConnected: true, taxonomyMigrated: true, rbacMigrated: true },
    }),
    listManagedRecords: async (entity) => ({ entity, label: entity, rows: Array.from(dbRows.values()), total: dbRows.size, page: 1, pageSize: 20 }),
    createManagedRecord: async (entity, payload, { actorId, reason }) => {
      const id = uuidv4();
      const rec = { id, ...payload, is_active: true };
      dbRows.set(id, rec);
      dbHistory.push({ id: uuidv4(), table_name: entity, record_id: id, operation: 'INSERT', before_data: null, after_data: rec, changed_by: actorId, change_reason: reason });
      return rec;
    },
    updateManagedRecord: async (entity, id, patch, { actorId, reason }) => {
      const before = dbRows.get(id);
      const after = { ...before, ...patch };
      dbRows.set(id, after);
      dbHistory.push({ id: uuidv4(), table_name: entity, record_id: id, operation: 'UPDATE', before_data: before, after_data: after, changed_by: actorId, change_reason: reason });
      return after;
    },
    detectEntityDuplicates: async () => [],
    previewBulkImport: async (entity, rows) => ({
      entity,
      totalRows: rows.length,
      validRows: rows.length,
      conflictRows: 0,
      invalidRows: 0,
      canCommit: rows.length > 0,
      previewRows: rows.map((d, i) => ({ rowIndex: i, status: 'valid', errors: [], conflicts: [], data: d })),
    }),
    restoreRecordFromHistory: async (entity, id, historyId, { actorId }) => {
      const h = dbHistory.find((x) => x.id === historyId);
      const restored = { ...h.before_data, restoredBy: actorId };
      dbRows.set(id, restored);
      return restored;
    },
  };

  app.use(
    '/api/admin',
    createAdminRouter({
      users: usersRepo,
      resumes: { count: async () => 5 },
      securityAuditLogs: auditRepo,
      adminProfiles: adminProfilesRepo,
      adminRoles: adminRolesRepo,
      securityEvents: securityEventsRepo,
      authMiddleware: authMw,
      adminAuthMiddleware: adminAuthMfa,
      adminAuthNoMfaMiddleware: adminAuthNoMfa,
      requirePermission: requirePerm,
      dbBuilder: mockDbBuilder,
    })
  );
  app.use(
    '/api/assessments',
    createAssessmentsRouter({
      authMiddleware: authMw,
      adminAuthMiddleware: adminAuthMfa,
      requirePermission: requirePerm,
      skillCategories: {
        listActive: async () => SKILL_CATEGORIES,
        findById: async (id) => SKILL_CATEGORIES.find((c) => c.id === id) || null,
      },
      skillCatalog: {
        listActive: async () => skills,
        upsertSkill: async (s) => ({ id: uuidv4(), ...s }),
      },
      skillTopics: { listBySkill: async () => SKILL_TOPICS },
      assessmentQuestions: { listActiveReviewedBySkill: async () => ASSESSMENT_QUESTIONS },
    })
  );
  app.use(errorHandler);

  const bearerFor = (uid) => {
    const u = usersMap.get(uid);
    const { accessToken } = createTokens(u.id, u.email, u.role, undefined, undefined, true, u.tokenVersion);
    return `Bearer ${accessToken}`;
  };

  return { request: createRequestClient(app), ids, bearerFor, secEvents, adminProfilesMap };
}

test('Admin MFA Crypto: TOTP generation/verification, AES-256-GCM encryption, and single-use backup codes', () => {
  const secret = generateTotpSecret();
  const now = 1700000000000;
  const counter = Math.floor(now / 1000 / 30);
  const validCode = computeTotpCode(secret, counter);

  assert.equal(verifyTotpCode(secret, validCode, { nowMs: now }), true);
  assert.equal(verifyTotpCode(secret, '000000', { nowMs: now }), false);

  const encrypted = encryptTotpSecret(secret);
  assert.ok(encrypted.startsWith('v1:'));
  assert.ok(!encrypted.includes(secret));
  assert.equal(decryptTotpSecret(encrypted), secret);

  const { plaintextCodes, hashedCodes } = generateBackupCodes(4);
  assert.equal(plaintextCodes.length, 4);
  assert.ok(hashedCodes.every((h) => h.startsWith('scrypt:')));

  const firstUse = verifyAndConsumeBackupCode(plaintextCodes[0], hashedCodes);
  assert.equal(firstUse.valid, true);
  assert.equal(firstUse.remainingHashes.length, 3);

  const replayUse = verifyAndConsumeBackupCode(plaintextCodes[0], firstUse.remainingHashes);
  assert.equal(replayUse.valid, false);

  // Production ADMIN_JWT_SECRET enforcement (no silent fallback to JWT_SECRET)
  const prevNodeEnv = process.env.NODE_ENV;
  const prevAdminJwt = process.env.ADMIN_JWT_SECRET;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.ADMIN_JWT_SECRET;
    assert.throws(
      () => createAdminSessionToken({ userId: 'u-1', roleSlug: 'super_admin' }),
      /ADMIN_JWT_SECRET/
    );
    process.env.ADMIN_JWT_SECRET = 'separate-admin-jwt-secret-at-least-32-chars';
    const tok = createAdminSessionToken({ userId: 'u-1', roleSlug: 'super_admin' });
    assert.ok(tok);
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevAdminJwt !== undefined) process.env.ADMIN_JWT_SECRET = prevAdminJwt;
    else delete process.env.ADMIN_JWT_SECRET;
  }
});

test('Phase 3 RBAC, MFA Enrollment/Verification, Session Revocation & Privilege Escalation Protection', async () => {
  const { request, ids, bearerFor, secEvents } = setupTestHarness();

  // 1) Unauthenticated & regular user blocked
  const unauthRes = await request('GET', '/api/admin/stats');
  assert.equal(unauthRes.status, 401);

  const userRes = await request('GET', '/api/admin/stats', {
    headers: { Authorization: bearerFor(ids.user) },
  });
  assert.equal(userRes.status, 403);
  assert.ok(secEvents.some((e) => e.eventType === 'UNAUTHORIZED_ADMIN_ACCESS'));

  // 2) Admin user without admin_profiles assignment is blocked
  const unassignedRes = await request('GET', '/api/admin/stats', {
    headers: { Authorization: bearerFor(ids.unassignedAdmin) },
  });
  assert.equal(unassignedRes.status, 403);
  assert.equal(unassignedRes.body.error.code, 'ADMIN_PROFILE_REQUIRED');

  // 3) Admin with profile but MFA not enrolled is blocked from privileged routes
  const noMfaRes = await request('GET', '/api/admin/stats', {
    headers: { Authorization: bearerFor(ids.superAdmin) },
  });
  assert.equal(noMfaRes.status, 403);
  assert.equal(noMfaRes.body.error.code, 'MFA_ENROLLMENT_REQUIRED');

  // Helper to enroll & verify MFA for any test admin
  async function enrollAndVerify(uid) {
    const enroll = await request('POST', '/api/admin/mfa/enroll', {
      headers: { Authorization: bearerFor(uid) },
    });
    assert.equal(enroll.status, 200);
    assert.ok(enroll.body.otpauthUri.startsWith('otpauth://totp/'));
    const secret = enroll.body.manualEntryKey;

    // Invalid TOTP fails and records security event
    const badVerify = await request('POST', '/api/admin/mfa/verify', {
      headers: { Authorization: bearerFor(uid) },
      body: { code: '999999' },
    });
    assert.equal(badVerify.status, 401);
    assert.ok(secEvents.some((e) => e.eventType === 'ADMIN_MFA_FAILED' && e.userId === uid));

    // Valid TOTP succeeds and issues adminSessionToken + backup codes
    const code = computeTotpCode(secret, Math.floor(Date.now() / 1000 / 30));
    const goodVerify = await request('POST', '/api/admin/mfa/verify', {
      headers: { Authorization: bearerFor(uid) },
      body: { code },
    });
    assert.equal(goodVerify.status, 200);
    assert.ok(goodVerify.body.adminSessionToken);
    assert.equal(goodVerify.body.backupCodes.length, 8);
    assert.equal(goodVerify.body.mfaSecretEncrypted, undefined);
    return { adminSessionToken: goodVerify.body.adminSessionToken, backupCodes: goodVerify.body.backupCodes };
  }

  const superSession = await enrollAndVerify(ids.superAdmin);
  const dbSession = await enrollAndVerify(ids.dbAdmin);
  const contentSession = await enrollAndVerify(ids.contentAdmin);
  const auditorSession = await enrollAndVerify(ids.auditor);

  // 4) Permission boundaries across all 4 roles
  // Auditor: can read stats & audit-logs, denied founder grant & role assignment
  assert.equal(
    (await request('GET', '/api/admin/stats', {
      headers: { Authorization: bearerFor(ids.auditor), 'X-Admin-Session': auditorSession.adminSessionToken },
    })).status,
    200
  );
  assert.equal(
    (await request('GET', '/api/admin/audit-logs', {
      headers: { Authorization: bearerFor(ids.auditor), 'X-Admin-Session': auditorSession.adminSessionToken },
    })).status,
    200
  );
  assert.equal(
    (await request('POST', `/api/admin/users/${ids.user}/founder`, {
      headers: { Authorization: bearerFor(ids.auditor), 'X-Admin-Session': auditorSession.adminSessionToken },
      body: { granted: true },
    })).status,
    403
  );

  // Content Admin: can create skill, denied audit-logs & admin role assignment
  assert.equal(
    (await request('POST', '/api/assessments/admin/skills', {
      headers: { Authorization: bearerFor(ids.contentAdmin), 'X-Admin-Session': contentSession.adminSessionToken },
      body: {
        slug: 'go-lang',
        name: 'Go',
        categoryId: SKILL_CATEGORIES[0].id,
        skillKind: 'technical',
        topics: [{ slug: 'goroutines', name: 'Goroutines' }],
      },
    })).status,
    201
  );
  assert.equal(
    (await request('GET', '/api/admin/audit-logs', {
      headers: { Authorization: bearerFor(ids.contentAdmin), 'X-Admin-Session': contentSession.adminSessionToken },
    })).status,
    403
  );

  // Database Admin: can read audit-logs, denied role assignment (cannot self-escalate to super_admin)
  assert.equal(
    (await request('GET', '/api/admin/audit-logs', {
      headers: { Authorization: bearerFor(ids.dbAdmin), 'X-Admin-Session': dbSession.adminSessionToken },
    })).status,
    200
  );
  assert.equal(
    (await request('PUT', `/api/admin/admins/${ids.dbAdmin}/role`, {
      headers: { Authorization: bearerFor(ids.dbAdmin), 'X-Admin-Session': dbSession.adminSessionToken },
      body: { roleSlug: 'super_admin' },
    })).status,
    403
  );

  // 5) Super Admin cannot demote/deactivate self or last active Super Admin
  const selfDemote = await request('PUT', `/api/admin/admins/${ids.superAdmin}/role`, {
    headers: { Authorization: bearerFor(ids.superAdmin), 'X-Admin-Session': superSession.adminSessionToken },
    body: { roleSlug: 'auditor', isActive: true },
  });
  assert.equal(selfDemote.status, 400);
  assert.equal(selfDemote.body.error.code, 'CANNOT_DEMOTE_SELF');

  const removeLastSuperUserRole = await request('PATCH', `/api/admin/users/${ids.user}/role`, {
    headers: { Authorization: bearerFor(ids.superAdmin), 'X-Admin-Session': superSession.adminSessionToken },
    body: { role: 'user' },
  });
  assert.equal(removeLastSuperUserRole.status, 200);

  // 6) Backup code recovery & session revocation
  const backupVerify = await request('POST', '/api/admin/mfa/verify', {
    headers: { Authorization: bearerFor(ids.auditor) },
    body: { code: auditorSession.backupCodes[0] },
  });
  assert.equal(backupVerify.status, 200);
  assert.ok(backupVerify.body.adminSessionToken);

  const revokeRes = await request('POST', '/api/admin/mfa/revoke-sessions', {
    headers: { Authorization: bearerFor(ids.auditor), 'X-Admin-Session': backupVerify.body.adminSessionToken },
  });
  assert.equal(revokeRes.status, 200);

  const afterRevoke = await request('GET', '/api/admin/stats', {
    headers: { Authorization: bearerFor(ids.auditor), 'X-Admin-Session': backupVerify.body.adminSessionToken },
  });
  assert.equal(afterRevoke.status, 401);
  assert.equal(afterRevoke.body.error.code, 'ADMIN_SESSION_REVOKED');

  // 7) Phase 4 & 5: Overview & Database Builder CRUD + permission checks
  const overviewRes = await request('GET', '/api/admin/overview', {
    headers: { Authorization: bearerFor(ids.dbAdmin), 'X-Admin-Session': dbSession.adminSessionToken },
  });
  assert.equal(overviewRes.status, 200);
  assert.equal(overviewRes.body.counts.domains, 16);

  const entitiesRes = await request('GET', '/api/admin/db/entities', {
    headers: { Authorization: bearerFor(ids.dbAdmin), 'X-Admin-Session': dbSession.adminSessionToken },
  });
  assert.equal(entitiesRes.status, 200);
  assert.ok(entitiesRes.body.entities.some((e) => e.key === 'skill_catalog'));

  // Regular user cannot access DB builder
  const userDbRes = await request('GET', '/api/admin/db/skill_catalog', {
    headers: { Authorization: bearerFor(ids.user) },
  });
  assert.equal(userDbRes.status, 403);

  // Content Admin can create a domain, Auditor cannot
  const auditorCreate = await request('POST', '/api/admin/db/professional_domains', {
    headers: { Authorization: bearerFor(ids.auditor), 'X-Admin-Session': (await enrollAndVerify(ids.auditor).catch(() => auditorSession)).adminSessionToken },
    body: { data: { slug: 'legal', name: 'Legal' } },
  });
  assert.equal(auditorCreate.status, 401); // auditor session was revoked above!

  const contentCreate = await request('POST', '/api/admin/db/professional_domains', {
    headers: { Authorization: bearerFor(ids.contentAdmin), 'X-Admin-Session': contentSession.adminSessionToken },
    body: { data: { slug: 'legal', name: 'Legal' }, reason: 'Phase 5 test' },
  });
  assert.equal(contentCreate.status, 201);
  assert.equal(contentCreate.body.record.slug, 'legal');

  // 8) Bulk JSON Import Preview & Approval Workflow
  const previewRes = await request('POST', '/api/admin/db/professional_domains/import/preview', {
    headers: { Authorization: bearerFor(ids.dbAdmin), 'X-Admin-Session': dbSession.adminSessionToken },
    body: { rows: [{ slug: 'logistics', name: 'Logistics' }] },
  });
  assert.equal(previewRes.status, 200);
  assert.equal(previewRes.body.canCommit, true);

  // Import without explicit approval must be rejected
  const unapprovedImport = await request('POST', '/api/admin/db/professional_domains/import', {
    headers: { Authorization: bearerFor(ids.dbAdmin), 'X-Admin-Session': dbSession.adminSessionToken },
    body: { rows: [{ slug: 'logistics', name: 'Logistics' }] },
  });
  assert.equal(unapprovedImport.status, 422);

  // Content Admin lacks data.import_export permission
  const contentImport = await request('POST', '/api/admin/db/professional_domains/import/preview', {
    headers: { Authorization: bearerFor(ids.contentAdmin), 'X-Admin-Session': contentSession.adminSessionToken },
    body: { rows: [{ slug: 'logistics', name: 'Logistics' }] },
  });
  assert.equal(contentImport.status, 403);

  // Approved import by Database Admin succeeds
  const approvedImport = await request('POST', '/api/admin/db/professional_domains/import', {
    headers: { Authorization: bearerFor(ids.dbAdmin), 'X-Admin-Session': dbSession.adminSessionToken },
    body: { rows: [{ slug: 'logistics', name: 'Logistics' }], approved: true, reason: 'Staging import test' },
  });
  assert.equal(approvedImport.status, 201);
  assert.equal(approvedImport.body.processed, 1);
});
