import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';

import { createResumeRouter } from '../routes/resume.js';
import { createAiRouter, deleteCoverLetterWithVersions } from '../routes/ai.js';
import { createCareerRouter } from '../routes/career.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import errorHandler from '../middleware/errorHandler.js';
import AppError from '../shared/errors/AppError.js';

const USER_A = {
  id: 'user-p1-a',
  email: 'p1-a@example.com',
  name: 'Alice P1',
  role: 'user',
  plan: 'PRO',
  isPremium: true,
  isActive: true,
};

const USER_B = {
  id: 'user-p1-b',
  email: 'p1-b@example.com',
  name: 'Bob P1',
  role: 'user',
  plan: 'PRO',
  isPremium: true,
  isActive: true,
};

const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8');
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('IHDR-test-image-data'),
]);
const DOCX_ZIP_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const MD_BYTES = Buffer.from('# Career Notes\n\n- Built resilient backend services.\n', 'utf8');

function signUserToken(userId, secret) {
  return jwt.sign({ id: userId, role: 'user', type: 'access' }, secret, { expiresIn: '1h' });
}

function createMultipartBody(fieldName, filename, mimeType, fileBuffer) {
  const boundary = '----ResumeProP1Boundary' + randomUUID().replace(/-/g, '');
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
    'utf8'
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    buffer: Buffer.concat([header, fileBuffer, footer]),
  };
}

function createRequestClient(app) {
  return function request(path, { method = 'GET', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const reqStream = new PassThrough();
      reqStream.remoteAddress = '127.0.0.1';
      const req = new http.IncomingMessage(reqStream);
      req.method = method;
      req.url = path;

      const normalizedHeaders = {};
      for (const [k, v] of Object.entries(headers)) {
        normalizedHeaders[k.toLowerCase()] = v;
      }

      let rawBody = null;
      if (Buffer.isBuffer(body)) {
        rawBody = body;
      } else if (typeof body === 'string') {
        rawBody = Buffer.from(body, 'utf8');
      } else if (body !== undefined) {
        rawBody = Buffer.from(JSON.stringify(body), 'utf8');
        if (!normalizedHeaders['content-type']) {
          normalizedHeaders['content-type'] = 'application/json';
        }
      }

      if (rawBody) {
        normalizedHeaders['content-length'] = String(rawBody.length);
      }
      req.headers = normalizedHeaders;

      const res = new http.ServerResponse(req);
      const chunks = [];
      const outSocket = new PassThrough();
      outSocket.writable = true;
      outSocket.write = (chunk, encoding, cb) => {
        if (chunk) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
        }
        if (typeof encoding === 'function') encoding();
        else if (typeof cb === 'function') cb();
        return true;
      };
      res.assignSocket(outSocket);

      res.on('finish', () => {
        const rawBuf = Buffer.concat(chunks);
        const sepIdx = rawBuf.indexOf(Buffer.from('\r\n\r\n', 'ascii'));
        const buffer = sepIdx !== -1 ? rawBuf.subarray(sepIdx + 4) : rawBuf;
        const text = buffer.toString('utf8');
        const outHeaders = {};
        for (const [k, v] of Object.entries(res.getHeaders())) {
          outHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
        }
        let json = null;
        if ((outHeaders['content-type'] || '').includes('application/json')) {
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
        }
        resolve({ status: res.statusCode, headers: outHeaders, buffer, text, json });
      });
      res.on('error', reject);

      app(req, res);
      if (rawBody !== null) req.push(rawBody);
      req.complete = true;
      req.push(null);
    });
  };
}

function createInMemoryStorage({ failRemove = false, failBuckets = [] } = {}) {
  const buckets = new Map();
  const state = {
    failRemove,
    failBuckets: new Set(failBuckets),
    removeCalls: [],
    downloadCalls: [],
  };

  function getBucketMap(bucketName) {
    if (!buckets.has(bucketName)) buckets.set(bucketName, new Map());
    return buckets.get(bucketName);
  }

  const client = {
    storage: {
      from(bucketName) {
        const map = getBucketMap(bucketName);
        return {
          async upload(path, data) {
            const buf = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data);
            map.set(path, buf);
            return { data: { path }, error: null };
          },
          async download(path) {
            state.downloadCalls.push({ bucket: bucketName, path });
            if (!map.has(path)) {
              return { data: null, error: { message: 'Object not found', statusCode: '404' } };
            }
            const buf = map.get(path);
            return {
              data: {
                async arrayBuffer() {
                  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
                },
              },
              error: null,
            };
          },
          async copy(fromPath, toPath) {
            if (!map.has(fromPath)) {
              return { data: null, error: { message: 'Source not found', statusCode: '404' } };
            }
            map.set(toPath, Buffer.from(map.get(fromPath)));
            return { data: { path: toPath }, error: null };
          },
          async remove(paths) {
            state.removeCalls.push({ bucket: bucketName, paths: [...paths] });
            if (state.failRemove || state.failBuckets.has(bucketName)) {
              return {
                data: null,
                error: { message: `Simulated storage outage on ${bucketName}`, statusCode: '503' },
              };
            }
            for (const p of paths) map.delete(p);
            return { data: [], error: null };
          },
        };
      },
    },
  };

  return { client, buckets, state };
}

function createInMemoryRepos() {
  const db = {
    users: new Map([
      [USER_A.id, USER_A],
      [USER_B.id, USER_B],
    ]),
    coverLetters: [],
    documents: [],
    versions: [],
    activities: [],
  };

  const repos = {
    users: {
      async findById(id) {
        return db.users.get(id) || null;
      },
    },
    resumes: {
      async find() { return []; },
      async findOne() { return null; },
    },
    careerProfiles: {
      async findByUser() { return null; },
    },
    documentFolders: {
      async listByUser() { return []; },
      async findById() { return null; },
    },
    jobApplications: {
      async listByUser() { return []; },
    },
    interviews: {
      async listByUser() { return []; },
    },
    coverLetters: {
      async findByUser(userId) {
        return db.coverLetters.filter((c) => c.userId === userId);
      },
      async findById(id, userId) {
        return db.coverLetters.find((c) => c.id === id && c.userId === userId) || null;
      },
      async create(data) {
        const row = {
          id: randomUUID(),
          highlightsUsed: [],
          tags: [],
          isFavorite: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          ...data,
        };
        db.coverLetters.push(row);
        return { ...row };
      },
      async update(id, userId, patch) {
        const idx = db.coverLetters.findIndex((c) => c.id === id && c.userId === userId);
        if (idx === -1) return null;
        db.coverLetters[idx] = { ...db.coverLetters[idx], ...patch, updatedAt: new Date().toISOString() };
        return { ...db.coverLetters[idx] };
      },
      async delete(id, userId) {
        const idx = db.coverLetters.findIndex((c) => c.id === id && c.userId === userId);
        if (idx === -1) return null;
        const [removed] = db.coverLetters.splice(idx, 1);
        return removed;
      },
      async deleteAtomic(id, userId) {
        const idx = db.coverLetters.findIndex((c) => c.id === id && c.userId === userId);
        if (idx === -1) return null;
        if (db.failCoverLetterAtomicDelete) {
          throw new Error('Simulated atomic cover letter transaction rollback');
        }
        const versionsRemoved = await repos.documentVersions.deleteByEntity(userId, 'cover_letter', id);
        db.coverLetters.splice(idx, 1);
        return { id, versionsDeleted: versionsRemoved.length };
      },
    },
    careerDocuments: {
      async listByUser(userId) {
        return db.documents
          .filter((d) => d.userId === userId && !d.deletedAt)
          .map((d) => ({ ...d }));
      },
      async findById(id, userId) {
        const found = db.documents.find((d) => d.id === id && d.userId === userId && !d.deletedAt);
        return found ? { ...found } : null;
      },
      async create(data) {
        const row = {
          id: randomUUID(),
          deletedAt: null,
          storageCleanupStatus: 'active',
          storageCleanupPaths: [],
          storageCleanupError: '',
          storageCleanupAttempts: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          ...data,
        };
        db.documents.push(row);
        return { ...row };
      },
      async update(id, userId, patch) {
        const idx = db.documents.findIndex((d) => d.id === id && d.userId === userId && !d.deletedAt);
        if (idx === -1) return null;
        db.documents[idx] = { ...db.documents[idx], ...patch, updatedAt: new Date().toISOString() };
        return { ...db.documents[idx] };
      },
      async updateActiveVersionIfNewer(id, userId, patch) {
        const idx = db.documents.findIndex((d) => d.id === id && d.userId === userId && !d.deletedAt);
        if (idx === -1) return { updated: null, superseded: false };
        const current = db.documents[idx];
        if ((current.versionNumber || 0) >= patch.versionNumber) {
          return { updated: { ...current }, superseded: true };
        }
        db.documents[idx] = { ...current, ...patch, updatedAt: new Date().toISOString() };
        return { updated: { ...db.documents[idx] }, superseded: false };
      },
      async createVersionAtomic({
        userId,
        docId,
        label = '',
        labelPrefix = 'Upload v',
        title,
        fileName,
        mimeType,
        sizeBytes,
        storageBucket,
        storagePath,
      }) {
        const idx = db.documents.findIndex((d) => d.id === docId && d.userId === userId && !d.deletedAt);
        if (idx === -1) return null;
        const version = await repos.documentVersions.create({
          userId,
          entityType: 'career_document',
          entityId: docId,
          label,
          labelPrefix,
          snapshot: {
            title: title || db.documents[idx].title,
            fileName,
            mimeType,
            sizeBytes,
            storageBucket,
            storagePath,
          },
        });
        const ptr = await this.updateActiveVersionIfNewer(docId, userId, {
          fileName,
          mimeType,
          sizeBytes,
          storageBucket,
          storagePath,
          versionNumber: version.versionNumber,
        });
        return { document: ptr.updated, version, superseded: ptr.superseded };
      },
      async softDelete(id, userId) {
        if (db.failSoftDelete) {
          throw new Error('Simulated DB softDelete failure');
        }
        const idx = db.documents.findIndex((d) => d.id === id && d.userId === userId && !d.deletedAt);
        if (idx === -1) return null;
        const doc = db.documents[idx];
        const versions = db.versions.filter(
          (v) => v.userId === userId && v.entityType === 'career_document' && v.entityId === id
        );
        const deduped = new Map();
        for (const entry of [
          { bucket: doc.storageBucket || 'career-documents', path: doc.storagePath },
          ...versions.map((v) => ({
            bucket: v.snapshot?.storageBucket || doc.storageBucket || 'career-documents',
            path: v.snapshot?.storagePath,
          })),
        ]) {
          if (entry.bucket && entry.path) {
            deduped.set(`${entry.bucket}:${entry.path}`, entry);
          }
        }
        const cleanupPaths = Array.from(deduped.values());
        db.documents[idx] = {
          ...doc,
          deletedAt: new Date().toISOString(),
          storageCleanupStatus: 'pending_storage_delete',
          storageCleanupPaths: cleanupPaths,
          storageCleanupError: '',
          updatedAt: new Date().toISOString(),
        };
        return { id: doc.id, title: doc.title, cleanupPaths, cleanupAttempts: doc.storageCleanupAttempts || 0 };
      },
      async markStorageCleanupResult(id, userId, { status, remainingPaths = [], errorMessage = '', attempts = 1 } = {}) {
        const idx = db.documents.findIndex((d) => d.id === id && d.userId === userId && Boolean(d.deletedAt));
        if (idx === -1) return null;
        db.documents[idx] = {
          ...db.documents[idx],
          storageCleanupStatus: status,
          storageCleanupPaths: remainingPaths,
          storageCleanupError: errorMessage,
          storageCleanupAttempts: attempts,
          updatedAt: new Date().toISOString(),
        };
        return { ...db.documents[idx] };
      },
      async finalizeDelete(id, userId) {
        if (db.failFinalizeDelete) {
          throw new Error('Simulated DB finalizeDelete outage');
        }
        const idx = db.documents.findIndex((d) => d.id === id && d.userId === userId && Boolean(d.deletedAt));
        if (idx === -1) return null;
        const removedVersions = await repos.documentVersions.deleteByEntity(userId, 'career_document', id);
        db.documents.splice(idx, 1);
        return { id, versionsDeleted: removedVersions.length };
      },
      async listPendingCleanups(userId, { limit = 50 } = {}) {
        return db.documents
          .filter((d) => d.userId === userId && Boolean(d.deletedAt))
          .slice(0, limit)
          .map((d) => ({
            id: d.id,
            title: d.title,
            cleanupPaths: Array.isArray(d.storageCleanupPaths) ? d.storageCleanupPaths : [],
            cleanupStatus: d.storageCleanupStatus,
            cleanupAttempts: d.storageCleanupAttempts || 0,
            deletedAt: d.deletedAt,
          }));
      },
      async delete(id, userId) {
        const idx = db.documents.findIndex((d) => d.id === id && d.userId === userId);
        if (idx === -1) return null;
        const [removed] = db.documents.splice(idx, 1);
        return removed;
      },
    },
    documentVersions: {
      async listByEntity(userId, entityType, entityId, { limit = 30 } = {}) {
        const rows = db.versions
          .filter((v) => v.userId === userId && v.entityType === entityType && v.entityId === entityId)
          .sort((a, b) => b.versionNumber - a.versionNumber)
          .map((v) => ({ ...v }));
        return typeof limit === 'number' && limit > 0 ? rows.slice(0, limit) : rows;
      },
      async findById(id, userId, entityType, entityId) {
        const v = db.versions.find(
          (row) => row.id === id && row.userId === userId && row.entityType === entityType && row.entityId === entityId
        );
        return v ? { ...v } : null;
      },
      async create({ userId, entityType, entityId, label = '', labelPrefix = 'Version', snapshot }) {
        const existing = db.versions.filter(
          (v) => v.userId === userId && v.entityType === entityType && v.entityId === entityId
        );
        const maxVersion = existing.reduce((max, row) => Math.max(max, row.versionNumber || 0), 0);
        const nextVersion = maxVersion + 1;
        const cleanLabel = String(label || '').trim().slice(0, 120);
        const prefix = String(labelPrefix || 'Version');
        const resolvedLabel =
          cleanLabel || `${prefix}${prefix.endsWith(' ') || prefix.endsWith('v') ? '' : ' '}${nextVersion}`;
        const created = {
          id: randomUUID(),
          userId,
          entityType,
          entityId,
          versionNumber: nextVersion,
          label: resolvedLabel,
          snapshot,
          createdAt: new Date().toISOString(),
        };
        db.versions.push(created);
        return { ...created };
      },
      async deleteById(id, userId) {
        const idx = db.versions.findIndex((v) => v.id === id && v.userId === userId);
        if (idx === -1) return null;
        const [removed] = db.versions.splice(idx, 1);
        return removed;
      },
      async deleteByEntity(userId, entityType, entityId) {
        const kept = [];
        const removed = [];
        for (const v of db.versions) {
          if (v.userId === userId && v.entityType === entityType && v.entityId === entityId) {
            removed.push(v);
          } else {
            kept.push(v);
          }
        }
        db.versions = kept;
        return removed;
      },
    },
    careerActivities: {
      async listRecent(userId) {
        return db.activities.filter((a) => a.userId === userId);
      },
      async record(payload) {
        const row = { id: randomUUID(), createdAt: new Date().toISOString(), ...payload };
        db.activities.push(row);
        return row;
      },
    },
  };

  return { db, repos };
}

test('P1: POST /api/resume/import requires authentication and accepts valid JWT', async () => {
  const prevSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'p1-resume-import-secret';

  try {
    const authMw = createAuthMiddleware({
      findUserById: async (id) => (id === USER_A.id ? USER_A : null),
    });

    let importerCalls = 0;
    const app = express();
    app.use(
      '/api/resume',
      createResumeRouter({
        authMiddleware: authMw,
        importResumeFromBuffer: async (buf, mimetype, originalname) => {
          importerCalls += 1;
          return {
            payload: {
              schemaVersion: 2,
              basics: { fullName: 'Alice P1', email: 'p1-a@example.com' },
              experience: [{ id: 'e1', achievements: ['Cut latency 40%'] }],
              skills: [],
              certifications: [],
            },
            meta: { fileName: originalname, size: buf.length, mimeType: mimetype },
          };
        },
      })
    );
    app.use(errorHandler);

    const request = createRequestClient(app);
    const multipartUnauth = createMultipartBody('file', 'resume.pdf', 'application/pdf', PDF_BYTES);

    const unauth = await request('/api/resume/import', {
      method: 'POST',
      headers: { 'content-type': multipartUnauth.contentType },
      body: multipartUnauth.buffer,
    });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.json?.error?.code, 'NO_TOKEN');
    assert.equal(importerCalls, 0);

    const multipartAuth = createMultipartBody('file', 'resume.pdf', 'application/pdf', PDF_BYTES);
    const token = signUserToken(USER_A.id, process.env.JWT_SECRET);
    const authed = await request('/api/resume/import', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': multipartAuth.contentType,
      },
      body: multipartAuth.buffer,
    });

    assert.equal(authed.status, 200);
    assert.equal(authed.json?.ok, true);
    assert.equal(authed.json?.payload?.basics?.fullName, 'Alice P1');
    assert.equal(importerCalls, 1);
  } finally {
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
});

test('P1.1: DELETE /api/ai/cover-letters/:id executes atomically with ownership check and leaves zero partial wipes on failure', async () => {
  const prevSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'p1-ai-delete-secret';

  try {
    const { db, repos } = createInMemoryRepos();
    const clA = await repos.coverLetters.create({ userId: USER_A.id, title: 'CL A', body: 'Body for user A letter' });
    const clB = await repos.coverLetters.create({ userId: USER_B.id, title: 'CL B', body: 'Body for user B letter' });

    await repos.documentVersions.create({ userId: USER_A.id, entityType: 'cover_letter', entityId: clA.id, snapshot: { body: 'v1' } });
    await repos.documentVersions.create({ userId: USER_A.id, entityType: 'cover_letter', entityId: clA.id, snapshot: { body: 'v2' } });
    await repos.documentVersions.create({ userId: USER_B.id, entityType: 'cover_letter', entityId: clB.id, snapshot: { body: 'b1' } });

    const authMw = createAuthMiddleware({ findUserById: async (id) => repos.users.findById(id) });
    const app = express();
    app.use(express.json());
    app.use('/api/ai', createAiRouter({
      authMiddleware: authMw,
      users: repos.users,
      coverLetters: repos.coverLetters,
    }));
    app.use(errorHandler);

    const request = createRequestClient(app);
    const tokenA = signUserToken(USER_A.id, process.env.JWT_SECRET);
    const tokenB = signUserToken(USER_B.id, process.env.JWT_SECRET);

    // 1. Cross-user delete must 404 and leave A's cover letter + versions untouched
    const crossDelete = await request(`/api/ai/cover-letters/${clA.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    assert.equal(crossDelete.status, 404);
    assert.equal(db.versions.filter((v) => v.entityId === clA.id).length, 2);

    // 2. Simulated atomic transaction failure preserves cover letter AND ALL versions intact
    db.failCoverLetterAtomicDelete = true;
    const txFailDelete = await request(`/api/ai/cover-letters/${clA.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(txFailDelete.status, 500);
    assert.equal(db.coverLetters.length, 2);
    assert.equal(db.versions.filter((v) => v.entityId === clA.id).length, 2);
    db.failCoverLetterAtomicDelete = false;

    // 3. Owner delete removes cover letter AND all matching document_versions atomically
    const ownerDelete = await request(`/api/ai/cover-letters/${clA.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(ownerDelete.status, 200);
    assert.equal(db.coverLetters.length, 1);
    assert.equal(db.coverLetters[0].id, clB.id);
    assert.equal(db.versions.filter((v) => v.entityId === clA.id).length, 0);
    assert.equal(db.versions.filter((v) => v.entityId === clB.id).length, 1);

    // 4. Missing atomic RPC rejects cleanly with 503 CAREER_MIGRATION_REQUIRED without partial wipe
    await assert.rejects(
      () => deleteCoverLetterWithVersions(clB.id, USER_B.id, { coverLetters: { delete: repos.coverLetters.delete } }),
      (err) => err instanceof AppError && err.statusCode === 503 && err.code === 'CAREER_MIGRATION_REQUIRED'
    );
    assert.equal(db.coverLetters.length, 1);
    assert.equal(db.versions.filter((v) => v.entityId === clB.id).length, 1);
  } finally {
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
});

test('P1.1: DELETE /api/career/documents/:id uses DB-first soft-delete tombstones across >30 versions, multi-bucket Storage failure, and DB finalize failures', async () => {
  const prevSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'p1-career-delete-secret';

  try {
    const { db, repos } = createInMemoryRepos();
    const { client: storageClient, buckets, state: storageState } = createInMemoryStorage({ failRemove: true });

    const doc = await repos.careerDocuments.create({
      userId: USER_A.id,
      title: 'Large Versioned Doc',
      fileName: 'cv.pdf',
      docType: 'resume',
      mimeType: 'application/pdf',
      sizeBytes: PDF_BYTES.length,
      storageBucket: 'career-documents',
      storagePath: `${USER_A.id}/v35.pdf`,
      versionNumber: 35,
    });

    const primaryBucket = buckets.get('career-documents') || new Map();
    buckets.set('career-documents', primaryBucket);

    for (let i = 1; i <= 35; i += 1) {
      const p = `${USER_A.id}/v${i}.pdf`;
      primaryBucket.set(p, PDF_BYTES);
      await repos.documentVersions.create({
        userId: USER_A.id,
        entityType: 'career_document',
        entityId: doc.id,
        snapshot: {
          title: doc.title,
          fileName: doc.fileName,
          mimeType: doc.mimeType,
          sizeBytes: PDF_BYTES.length,
          storageBucket: 'career-documents',
          storagePath: p,
        },
      });
    }

    const authMw = createAuthMiddleware({ findUserById: async (id) => repos.users.findById(id) });
    const app = express();
    app.use(express.json());
    app.use('/api/career', createCareerRouter({
      authMiddleware: authMw,
      users: repos.users,
      resumes: repos.resumes,
      coverLetters: repos.coverLetters,
      careerProfiles: repos.careerProfiles,
      documentFolders: repos.documentFolders,
      careerDocuments: repos.careerDocuments,
      documentVersions: repos.documentVersions,
      jobApplications: repos.jobApplications,
      interviews: repos.interviews,
      careerActivities: repos.careerActivities,
      storageClient,
    }));
    app.use(errorHandler);

    const request = createRequestClient(app);
    const tokenA = signUserToken(USER_A.id, process.env.JWT_SECRET);

    // 1. Failure Point A: DB softDelete failure -> NEVER calls Storage removal; all blobs & versions stay intact
    db.failSoftDelete = true;
    const softFail = await request(`/api/career/documents/${doc.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(softFail.status, 500);
    assert.equal(storageState.removeCalls.length, 0);
    assert.equal(primaryBucket.size, 35);
    assert.equal(db.versions.length, 35);
    db.failSoftDelete = false;

    // 2. Failure Point B: DB softDelete commits, Storage is down -> doc hidden from active reads, ALL 35 versions preserved
    const softOkStorageDown = await request(`/api/career/documents/${doc.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(softOkStorageDown.status, 200);
    assert.equal(softOkStorageDown.json.cleanupPending, true);
    assert.equal(softOkStorageDown.json.failedCount, 35);
    assert.equal((await repos.careerDocuments.listByUser(USER_A.id)).length, 0);
    assert.equal(await repos.careerDocuments.findById(doc.id, USER_A.id), null);
    assert.equal(primaryBucket.size, 35);
    assert.equal(db.versions.length, 35);
    assert.equal(db.documents[0].storageCleanupStatus, 'storage_failed');

    // 3. Failure Point C: Recover Storage, but inject finalizeDelete DB outage -> Storage cleared, tombstone kept for retry
    storageState.failRemove = false;
    db.failFinalizeDelete = true;
    const retryFinalizeDown = await request('/api/career/documents/cleanup-pending', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(retryFinalizeDown.status, 200);
    assert.equal(retryFinalizeDown.json.processed, 1);
    assert.equal(retryFinalizeDown.json.finalized, 0);
    assert.equal(retryFinalizeDown.json.pending, 1);
    assert.equal(primaryBucket.size, 0);
    assert.equal(db.documents[0].storageCleanupStatus, 'storage_cleared');
    assert.deepEqual(db.documents[0].storageCleanupPaths, []);

    // 4. Recover DB and retry -> tombstone + all 35 document_versions permanently purged
    db.failFinalizeDelete = false;
    const retryRecover = await request('/api/career/documents/cleanup-pending', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(retryRecover.status, 200);
    assert.equal(retryRecover.json.finalized, 1);
    assert.equal(retryRecover.json.pending, 0);
    assert.equal(db.documents.length, 0);
    assert.equal(db.versions.length, 0);

    // 5. Partial multi-bucket failure: bucket 1 succeeds while bucket 2 fails -> only failed bucket retained & retried
    const legacyBucket = buckets.get('career-document') || new Map();
    buckets.set('career-document', legacyBucket);
    primaryBucket.set(`${USER_A.id}/new.pdf`, PDF_BYTES);
    legacyBucket.set(`${USER_A.id}/legacy.pdf`, PDF_BYTES);

    const multiDoc = await repos.careerDocuments.create({
      userId: USER_A.id,
      title: 'Multi-Bucket Doc',
      fileName: 'multi.pdf',
      docType: 'resume',
      mimeType: 'application/pdf',
      sizeBytes: PDF_BYTES.length,
      storageBucket: 'career-documents',
      storagePath: `${USER_A.id}/new.pdf`,
      versionNumber: 2,
    });
    await repos.documentVersions.create({
      userId: USER_A.id,
      entityType: 'career_document',
      entityId: multiDoc.id,
      snapshot: { storageBucket: 'career-document', storagePath: `${USER_A.id}/legacy.pdf`, fileName: 'multi.pdf', mimeType: 'application/pdf', sizeBytes: PDF_BYTES.length },
    });
    await repos.documentVersions.create({
      userId: USER_A.id,
      entityType: 'career_document',
      entityId: multiDoc.id,
      snapshot: { storageBucket: 'career-documents', storagePath: `${USER_A.id}/new.pdf`, fileName: 'multi.pdf', mimeType: 'application/pdf', sizeBytes: PDF_BYTES.length },
    });

    storageState.failBuckets.add('career-document');
    const partialDel = await request(`/api/career/documents/${multiDoc.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(partialDel.status, 200);
    assert.equal(partialDel.json.cleanupPending, true);
    assert.equal(partialDel.json.failedCount, 1);
    assert.equal(primaryBucket.has(`${USER_A.id}/new.pdf`), false);
    assert.equal(legacyBucket.has(`${USER_A.id}/legacy.pdf`), true);
    assert.deepEqual(db.documents[0].storageCleanupPaths, [
      { bucket: 'career-document', path: `${USER_A.id}/legacy.pdf` },
    ]);

    storageState.failBuckets.delete('career-document');
    const partialRetry = await request('/api/career/documents/cleanup-pending', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(partialRetry.status, 200);
    assert.equal(partialRetry.json.finalized, 1);
    assert.equal(legacyBucket.size, 0);
    assert.equal(db.documents.length, 0);
    assert.equal(db.versions.filter((v) => v.entityId === multiDoc.id).length, 0);
  } finally {
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
});

test('P1: Upload, duplicate, and version upload roll back partial Storage/DB artifacts on failure and resolve missing extensions', async () => {
  const prevSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'p1-rollback-secret';

  try {
    const { db, repos } = createInMemoryRepos();
    const { client: storageClient, buckets } = createInMemoryStorage();

    let failNextVersionCreate = false;
    let failNextDocUpdate = false;
    const wrappedVersions = {
      ...repos.documentVersions,
      async create(args) {
        if (failNextVersionCreate) {
          failNextVersionCreate = false;
          throw new Error('Simulated version insert failure');
        }
        return repos.documentVersions.create(args);
      },
    };
    const wrappedDocs = {
      ...repos.careerDocuments,
      async createVersionAtomic(args) {
        if (failNextVersionCreate) {
          failNextVersionCreate = false;
          throw new Error('Simulated version insert failure');
        }
        const version = await repos.documentVersions.create({
          userId: args.userId,
          entityType: 'career_document',
          entityId: args.docId,
          label: args.label,
          labelPrefix: args.labelPrefix,
          snapshot: {
            title: args.title,
            fileName: args.fileName,
            mimeType: args.mimeType,
            sizeBytes: args.sizeBytes,
            storageBucket: args.storageBucket,
            storagePath: args.storagePath,
          },
        });
        try {
          const ptr = await wrappedDocs.updateActiveVersionIfNewer(args.docId, args.userId, {
            fileName: args.fileName,
            mimeType: args.mimeType,
            sizeBytes: args.sizeBytes,
            storageBucket: args.storageBucket,
            storagePath: args.storagePath,
            versionNumber: version.versionNumber,
          });
          return { document: ptr.updated, version, superseded: ptr.superseded };
        } catch (err) {
          await repos.documentVersions.deleteById(version.id, args.userId);
          throw err;
        }
      },
      async updateActiveVersionIfNewer(id, userId, patch) {
        if (failNextDocUpdate) {
          failNextDocUpdate = false;
          throw new Error('Simulated doc update failure');
        }
        return repos.careerDocuments.updateActiveVersionIfNewer(id, userId, patch);
      },
      async update(id, userId, patch) {
        if (failNextDocUpdate) {
          failNextDocUpdate = false;
          throw new Error('Simulated doc update failure');
        }
        return repos.careerDocuments.update(id, userId, patch);
      },
    };

    const authMw = createAuthMiddleware({ findUserById: async (id) => repos.users.findById(id) });
    const app = express();
    app.use(express.json());
    app.use('/api/career', createCareerRouter({
      authMiddleware: authMw,
      users: repos.users,
      resumes: repos.resumes,
      coverLetters: repos.coverLetters,
      careerProfiles: repos.careerProfiles,
      documentFolders: repos.documentFolders,
      careerDocuments: wrappedDocs,
      documentVersions: wrappedVersions,
      jobApplications: repos.jobApplications,
      interviews: repos.interviews,
      careerActivities: repos.careerActivities,
      storageClient,
    }));
    app.use(errorHandler);

    const request = createRequestClient(app);
    const tokenA = signUserToken(USER_A.id, process.env.JWT_SECRET);

    // 1. Upload failure in documentVersions.create rolls back career_documents row AND Storage blob
    failNextVersionCreate = true;
    const badUpload = createMultipartBody('file', 'cert.pdf', 'application/pdf', PDF_BYTES);
    const resUploadFail = await request('/api/career/documents/upload', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': badUpload.contentType },
      body: badUpload.buffer,
    });
    assert.equal(resUploadFail.status, 500);
    assert.equal(db.documents.length, 0);
    assert.equal(db.versions.length, 0);
    assert.equal((buckets.get('career-documents') || new Map()).size, 0);

    // 2. Upload PNG without extension cleanly and verify duplicate resolves `.png`
    const noExtUpload = createMultipartBody('file', 'PortfolioBadge', 'image/png', PNG_BYTES);
    const uploadOk = await request('/api/career/documents/upload', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': noExtUpload.contentType },
      body: noExtUpload.buffer,
    });
    assert.equal(uploadOk.status, 201);
    const docId = uploadOk.json.document.id;

    // 3. Duplicate failure rolls back duplicated DB row + copied blob
    failNextVersionCreate = true;
    const dupFail = await request(`/api/career/documents/${docId}/duplicate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(dupFail.status, 500);
    assert.equal(db.documents.length, 1);
    assert.equal((buckets.get('career-documents') || new Map()).size, 1);

    // 4. Duplicate success uses `.png` extension instead of `.portfoliobadge`
    const dupOk = await request(`/api/career/documents/${docId}/duplicate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(dupOk.status, 201);
    assert.ok(dupOk.json.document.storagePath.endsWith('.png'));

    // 5. Version upload failure on careerDocuments.update rolls back inserted version row AND Storage blob
    failNextDocUpdate = true;
    const verFail = createMultipartBody('file', 'badge-v2.png', 'image/png', PNG_BYTES);
    const verFailRes = await request(`/api/career/documents/${docId}/versions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': verFail.contentType },
      body: verFail.buffer,
    });
    assert.equal(verFailRes.status, 500);
    assert.equal(db.versions.filter((v) => v.entityId === docId).length, 1);
    assert.equal((buckets.get('career-documents') || new Map()).size, 2); // orig + dup only
  } finally {
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
});

test('P1: Document & cover letter version numbering and restore preserve sequential labels and avoid backup spam', async () => {
  const prevSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'p1-versioning-secret';

  try {
    const { db, repos } = createInMemoryRepos();
    const { client: storageClient } = createInMemoryStorage();
    const authMw = createAuthMiddleware({ findUserById: async (id) => repos.users.findById(id) });

    const app = express();
    app.use(express.json());
    app.use('/api/career', createCareerRouter({
      authMiddleware: authMw,
      users: repos.users,
      resumes: repos.resumes,
      coverLetters: repos.coverLetters,
      careerProfiles: repos.careerProfiles,
      documentFolders: repos.documentFolders,
      careerDocuments: repos.careerDocuments,
      documentVersions: repos.documentVersions,
      jobApplications: repos.jobApplications,
      interviews: repos.interviews,
      careerActivities: repos.careerActivities,
      storageClient,
    }));
    app.use(errorHandler);

    const request = createRequestClient(app);
    const tokenA = signUserToken(USER_A.id, process.env.JWT_SECRET);

    const v1Form = createMultipartBody('file', 'notes-v1.md', 'text/markdown', Buffer.from('# v1', 'utf8'));
    const v1Res = await request('/api/career/documents/upload', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': v1Form.contentType },
      body: v1Form.buffer,
    });
    assert.equal(v1Res.status, 201);
    const docId = v1Res.json.document.id;

    const v2Form = createMultipartBody('file', 'notes-v2.md', 'text/markdown', MD_BYTES);
    const v2Res = await request(`/api/career/documents/${docId}/versions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': v2Form.contentType },
      body: v2Form.buffer,
    });
    assert.equal(v2Res.status, 201);
    assert.equal(v2Res.json.version.versionNumber, 2);
    assert.equal(v2Res.json.version.label, 'Upload v2');

    const versionsList = await request(`/api/career/documents/${docId}/versions`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    const v1Row = versionsList.json.versions.find((v) => v.versionNumber === 1);

    // Restore v1 -> no redundant backup created (since v2 is already snapshotted)
    const restoreRes = await request(`/api/career/documents/${docId}/versions/${v1Row.id}/restore`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.json.document.versionNumber, 1);
    assert.equal(db.versions.filter((v) => v.entityId === docId).length, 2);

    // Upload new version AFTER restoring v1 -> must be v3 with label 'Upload v3' (not 'Upload v2')
    const v3Form = createMultipartBody('file', 'notes-v3.md', 'text/markdown', Buffer.from('# v3', 'utf8'));
    const v3Res = await request(`/api/career/documents/${docId}/versions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': v3Form.contentType },
      body: v3Form.buffer,
    });
    assert.equal(v3Res.status, 201);
    assert.equal(v3Res.json.version.versionNumber, 3);
    assert.equal(v3Res.json.version.label, 'Upload v3');
    assert.equal(v3Res.json.document.versionNumber, 3);

    // If active document storagePath lacks a matching snapshot, restoring v1 must create 'Pre-restore backup' first
    await repos.careerDocuments.update(docId, USER_A.id, {
      storagePath: `${USER_A.id}/unsnapshotted-active.md`,
      fileName: 'unsnapshotted.md',
    });
    const backupRestoreRes = await request(`/api/career/documents/${docId}/versions/${v1Row.id}/restore`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(backupRestoreRes.status, 200);
    const afterBackupVersions = db.versions.filter((v) => v.entityId === docId);
    assert.equal(afterBackupVersions.length, 4);
    assert.ok(afterBackupVersions.some((v) => v.label === 'Pre-restore backup'));

    // Cover letter restore: creates Pre-restore backup once when active edits are unsnapshotted, skips repeat backup
    const cl = await repos.coverLetters.create({
      userId: USER_A.id,
      title: 'Initial Title',
      targetRole: 'Backend Engineer',
      companyName: 'Acme',
      tone: 'confident',
      subject: 'Hello',
      greeting: 'Hi,',
      body: 'Original body text',
      signOff: 'Best,',
      highlightsUsed: ['Built APIs'],
    });
    const clSnapRes = await request(`/api/career/cover-letters/${cl.id}/versions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}` },
      body: { label: 'Initial' },
    });
    assert.equal(clSnapRes.status, 201);
    const snapV1Id = clSnapRes.json.version.id;

    // Edit in-place, then restore snapV1 -> backup is created and highlightsUsed is preserved
    await repos.coverLetters.update(cl.id, USER_A.id, { title: 'Edited Title', body: 'Edited body text' });
    const clRestore1 = await request(`/api/career/cover-letters/${cl.id}/versions/${snapV1Id}/restore`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(clRestore1.status, 200);
    assert.equal(clRestore1.json.coverLetter.title, 'Initial Title');
    assert.deepEqual(clRestore1.json.coverLetter.highlightsUsed, ['Built APIs']);
    assert.equal(db.versions.filter((v) => v.entityId === cl.id).length, 2);

    // Repeat restore when active matches v1 -> no duplicate backup row created
    const clRestore2 = await request(`/api/career/cover-letters/${cl.id}/versions/${snapV1Id}/restore`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(clRestore2.status, 200);
    assert.equal(db.versions.filter((v) => v.entityId === cl.id).length, 2);
  } finally {
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
});

test('P1: Protected inline document preview serves sandboxed inline streams, blocks DOCX with 415, and enforces ownership', async () => {
  const prevSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'p1-preview-secret';

  try {
    const { repos } = createInMemoryRepos();
    const { client: storageClient, state: storageState } = createInMemoryStorage();
    const authMw = createAuthMiddleware({ findUserById: async (id) => repos.users.findById(id) });

    const app = express();
    app.use(express.json());
    app.use('/api/career', createCareerRouter({
      authMiddleware: authMw,
      users: repos.users,
      resumes: repos.resumes,
      coverLetters: repos.coverLetters,
      careerProfiles: repos.careerProfiles,
      documentFolders: repos.documentFolders,
      careerDocuments: repos.careerDocuments,
      documentVersions: repos.documentVersions,
      jobApplications: repos.jobApplications,
      interviews: repos.interviews,
      careerActivities: repos.careerActivities,
      storageClient,
    }));
    app.use(errorHandler);

    const request = createRequestClient(app);
    const tokenA = signUserToken(USER_A.id, process.env.JWT_SECRET);
    const tokenB = signUserToken(USER_B.id, process.env.JWT_SECRET);

    // Upload Markdown v1, then DOCX v2 on same document
    const mdForm = createMultipartBody('file', 'notes.md', 'text/markdown', MD_BYTES);
    const mdRes = await request('/api/career/documents/upload', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': mdForm.contentType },
      body: mdForm.buffer,
    });
    assert.equal(mdRes.status, 201);
    const docId = mdRes.json.document.id;

    // Preview v1 Markdown
    const previewMd = await request(`/api/career/documents/${docId}/preview`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(previewMd.status, 200);
    assert.equal(previewMd.headers['content-type'], 'text/markdown; charset=utf-8');
    assert.match(previewMd.headers['content-disposition'], /^inline; filename=/);
    assert.equal(previewMd.headers['x-content-type-options'], 'nosniff');
    assert.equal(previewMd.headers['cache-control'], 'private, no-store');
    assert.equal(previewMd.headers['content-security-policy'], "default-src 'none'; sandbox");
    assert.deepEqual(previewMd.buffer, MD_BYTES);

    // Upload DOCX v2
    const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const docxForm = createMultipartBody('file', 'resume.docx', docxMime, DOCX_ZIP_BYTES);
    const docxRes = await request(`/api/career/documents/${docId}/versions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': docxForm.contentType },
      body: docxForm.buffer,
    });
    assert.equal(docxRes.status, 201);

    // Active document is now DOCX -> 415 PREVIEW_UNSUPPORTED without triggering Storage download
    const downloadsBefore415 = storageState.downloadCalls.length;
    const docxPreview = await request(`/api/career/documents/${docId}/preview`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(docxPreview.status, 415);
    assert.equal(docxPreview.json?.error?.code, 'PREVIEW_UNSUPPORTED');
    assert.equal(storageState.downloadCalls.length, downloadsBefore415);

    // Historical v1 Markdown preview remains 200 inline even while v2 is DOCX
    const versionsList = await request(`/api/career/documents/${docId}/versions`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    const v1 = versionsList.json.versions.find((v) => v.versionNumber === 1);
    const v1Preview = await request(`/api/career/documents/${docId}/versions/${v1.id}/preview`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(v1Preview.status, 200);
    assert.deepEqual(v1Preview.buffer, MD_BYTES);
    assert.equal(v1Preview.headers['content-security-policy'], "default-src 'none'; sandbox");

    // Unauthenticated & wrong-user checks
    const unauth = await request(`/api/career/documents/${docId}/preview`);
    assert.equal(unauth.status, 401);
    const wrongOwner = await request(`/api/career/documents/${docId}/preview`, {
      headers: { authorization: `Bearer ${tokenB}` },
    });
    assert.equal(wrongOwner.status, 404);

    // PNG image inline preview returns raw PNG bytes + inline CSP headers
    const pngForm = createMultipartBody('file', 'cert.png', 'image/png', PNG_BYTES);
    const pngUpload = await request('/api/career/documents/upload', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': pngForm.contentType },
      body: pngForm.buffer,
    });
    assert.equal(pngUpload.status, 201);
    const pngPreview = await request(`/api/career/documents/${pngUpload.json.document.id}/preview`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(pngPreview.status, 200);
    assert.equal(pngPreview.headers['content-type'], 'image/png');
    assert.match(pngPreview.headers['content-disposition'], /^inline; filename=/);
    assert.equal(pngPreview.headers['content-security-policy'], "default-src 'none'; sandbox");
    assert.deepEqual(pngPreview.buffer, PNG_BYTES);
  } finally {
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
});

test('P1.1: Concurrent version uploads never regress active document pointer, map 23505 conflicts to 409, and guard restore null update', async () => {
  const prevSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'p1-concurrency-secret';

  try {
    const { db, repos } = createInMemoryRepos();
    const { client: storageClient, buckets } = createInMemoryStorage();
    const authMw = createAuthMiddleware({ findUserById: async (id) => repos.users.findById(id) });

    let simulateUniqueConflict = false;
    let simulateNullRestoreUpdate = false;
    let releaseSecondVersion = null;
    let signalFirstStarted = null;

    const firstVersionStarted = new Promise((r) => {
      signalFirstStarted = r;
    });
    const allowSecondComplete = new Promise((r) => {
      releaseSecondVersion = r;
    });

    const racingDocs = {
      ...repos.careerDocuments,
      async update(id, userId, patch) {
        if (simulateNullRestoreUpdate) {
          simulateNullRestoreUpdate = false;
          return null;
        }
        return repos.careerDocuments.update(id, userId, patch);
      },
      async createVersionAtomic(args) {
        if (simulateUniqueConflict) {
          simulateUniqueConflict = false;
          throw new AppError({
            statusCode: 409,
            code: 'VERSION_CONFLICT',
            message: 'Concurrent version conflict detected. Please retry.',
            expose: true,
          });
        }
        // Create v2 vs v3 concurrently where v2 updates pointer AFTER v3 already updated active doc to v3
        if (args.label === 'race-slow') {
          const vSlow = await repos.documentVersions.create({
            userId: args.userId,
            entityType: 'career_document',
            entityId: args.docId,
            label: args.label,
            labelPrefix: args.labelPrefix,
            snapshot: {
              title: args.title,
              fileName: args.fileName,
              mimeType: args.mimeType,
              sizeBytes: args.sizeBytes,
              storageBucket: args.storageBucket,
              storagePath: args.storagePath,
            },
          });
          signalFirstStarted();
          await allowSecondComplete;
          const ptr = await repos.careerDocuments.updateActiveVersionIfNewer(args.docId, args.userId, {
            fileName: args.fileName,
            mimeType: args.mimeType,
            sizeBytes: args.sizeBytes,
            storageBucket: args.storageBucket,
            storagePath: args.storagePath,
            versionNumber: vSlow.versionNumber,
          });
          return { document: ptr.updated, version: vSlow, superseded: ptr.superseded };
        }
        return repos.careerDocuments.createVersionAtomic(args);
      },
    };

    const app = express();
    app.use(express.json());
    app.use('/api/career', createCareerRouter({
      authMiddleware: authMw,
      users: repos.users,
      resumes: repos.resumes,
      coverLetters: repos.coverLetters,
      careerProfiles: repos.careerProfiles,
      documentFolders: repos.documentFolders,
      careerDocuments: racingDocs,
      documentVersions: repos.documentVersions,
      jobApplications: repos.jobApplications,
      interviews: repos.interviews,
      careerActivities: repos.careerActivities,
      storageClient,
    }));
    app.use(errorHandler);

    const request = createRequestClient(app);
    const tokenA = signUserToken(USER_A.id, process.env.JWT_SECRET);

    const initialForm = createMultipartBody('file', 'v1.pdf', 'application/pdf', PDF_BYTES);
    const initRes = await request('/api/career/documents/upload', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': initialForm.contentType },
      body: initialForm.buffer,
    });
    assert.equal(initRes.status, 201);
    const docId = initRes.json.document.id;

    // 1. Concurrent upload race: slow v2 finishes pointer write AFTER fast v3 commits
    const slowForm = createMultipartBody('file', 'v2-slow.pdf', 'application/pdf', PDF_BYTES);
    const boundary = slowForm.contentType.split('boundary=')[1];
    const labelPart = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="label"\r\n\r\nrace-slow\r\n`,
      'utf8'
    );
    const slowRaceBody = Buffer.concat([labelPart, slowForm.buffer]);

    const slowPromise = request(`/api/career/documents/${docId}/versions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': slowForm.contentType },
      body: slowRaceBody,
    });
    await firstVersionStarted;

    const fastForm = createMultipartBody('file', 'v3-fast.pdf', 'application/pdf', PDF_BYTES);
    const fastRes = await request(`/api/career/documents/${docId}/versions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': fastForm.contentType },
      body: fastForm.buffer,
    });
    assert.equal(fastRes.status, 201);
    assert.equal(fastRes.json.version.versionNumber, 3);
    assert.equal(fastRes.json.document.versionNumber, 3);
    assert.equal(fastRes.json.document.fileName, 'v3-fast.pdf');

    releaseSecondVersion();
    const slowRes = await slowPromise;
    assert.equal(slowRes.status, 201);
    assert.equal(slowRes.json.version.versionNumber, 2);
    assert.equal(slowRes.json.superseded, true);
    // Active document MUST stay on v3 (v2 MUST NOT regress active pointer)
    assert.equal(slowRes.json.document.versionNumber, 3);
    assert.equal(slowRes.json.document.fileName, 'v3-fast.pdf');
    assert.equal(db.documents[0].versionNumber, 3);
    assert.equal(db.documents[0].fileName, 'v3-fast.pdf');

    // 2. Exhausted 23505 conflict returns controlled 409 VERSION_CONFLICT and cleans up uploaded Storage blob
    const bucketBeforeConflict = (buckets.get('career-documents') || new Map()).size;
    simulateUniqueConflict = true;
    const conflictForm = createMultipartBody('file', 'v4-conflict.pdf', 'application/pdf', PDF_BYTES);
    const conflictRes = await request(`/api/career/documents/${docId}/versions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': conflictForm.contentType },
      body: conflictForm.buffer,
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.json?.error?.code, 'VERSION_CONFLICT');
    assert.equal((buckets.get('career-documents') || new Map()).size, bucketBeforeConflict);

    // 3. Restore returns 404 DOCUMENT_NOT_FOUND cleanly if careerDocuments.update returns null concurrently
    const v1 = db.versions.find((v) => v.entityId === docId && v.versionNumber === 1);
    simulateNullRestoreUpdate = true;
    const nullRestore = await request(`/api/career/documents/${docId}/versions/${v1.id}/restore`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(nullRestore.status, 404);
    assert.equal(nullRestore.json?.error?.code, 'DOCUMENT_NOT_FOUND');
  } finally {
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
});
