import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import express from 'express';
import jwt from 'jsonwebtoken';

import {
  normalizeCareerProfile,
  computeCareerProfileCompleteness,
} from '../schemas/career.schema.js';
import { careerProfiles as careerProfilesRepo, resumes as resumesRepo } from '../lib/db.js';
import {
  buildUnifiedProfileState,
  buildResumeImportPreview,
} from '../services/careerProfile.service.js';
import { createCareerRouter } from '../routes/career.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import errorHandler from '../middleware/errorHandler.js';

function createRequestClient(app) {
  return async function request(path, { method = 'GET', headers = {}, body } = {}) {
    const reqStream = new PassThrough();
    reqStream.remoteAddress = '127.0.0.1';
    const req = new http.IncomingMessage(reqStream);
    req.method = method;
    req.url = path;
    const normalizedHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    let payloadStr = null;
    if (body !== undefined) {
      payloadStr = typeof body === 'string' ? body : JSON.stringify(body);
      normalizedHeaders['content-length'] = String(Buffer.byteLength(payloadStr));
      if (!normalizedHeaders['content-type']) {
        normalizedHeaders['content-type'] = 'application/json';
      }
    }
    req.headers = normalizedHeaders;

    const res = new http.ServerResponse(req);
    const chunks = [];
    const outSocket = new PassThrough();
    outSocket.writable = true;
    outSocket.write = (chunk, encoding, cb) => {
      if (chunk) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
        chunks.push(buf);
      }
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();
      return true;
    };
    res.assignSocket(outSocket);

    const responsePromise = new Promise((resolve, reject) => {
      res.on('finish', () => {
        const rawText = Buffer.concat(chunks).toString('utf8');
        const headerEnd = rawText.indexOf('\r\n\r\n');
        const bodyText = headerEnd !== -1 ? rawText.slice(headerEnd + 4) : rawText;
        resolve({
          status: res.statusCode,
          text: bodyText,
          async json() {
            return JSON.parse(bodyText);
          },
        });
      });
      res.on('error', reject);
    });

    app(req, res);
    if (payloadStr !== null) req.push(payloadStr);
    req.push(null);
    return responsePromise;
  };
}

test('buildUnifiedProfileState uses legacy fallback only when no saved career_profiles row exists and omits private user fields', () => {
  const userWithLegacy = {
    id: 'u1',
    name: 'Neha Rao',
    email: 'neha@example.com',
    password: 'hashed-secret-password',
    refreshTokenHash: 'hashed-refresh',
    phone: '+91 90000 11111',
    location: 'Hyderabad',
    profession: 'Data Engineer',
    bio: 'Built reliable ETL pipelines.',
  };

  // No saved career profile -> legacy fallback displayed, account sanitized
  const initial = buildUnifiedProfileState({ storedProfile: null, user: userWithLegacy });
  assert.equal(initial.hasSavedProfile, false);
  assert.equal(initial.profile.headline, 'Data Engineer');
  assert.equal(initial.profile.phone, '+91 90000 11111');
  assert.equal(initial.legacyDefaults.hasLegacyData, true);
  assert.equal(initial.account.fullName, 'Neha Rao');
  assert.equal(initial.account.email, 'neha@example.com');
  assert.equal(initial.account.password, undefined);
  assert.equal(initial.account.refreshTokenHash, undefined);

  // Saved career profile with intentionally cleared phone -> legacy phone must NOT overwrite it
  const saved = buildUnifiedProfileState({
    storedProfile: {
      headline: 'Staff Data Architect',
      summary: 'Architected multi-region warehouse systems for analytics teams.',
      phone: '',
      location: 'Bengaluru',
    },
    user: userWithLegacy,
  });
  assert.equal(saved.hasSavedProfile, true);
  assert.equal(saved.profile.headline, 'Staff Data Architect');
  assert.equal(saved.profile.phone, '');
  assert.equal(saved.profile.location, 'Bengaluru');
});

test('normalizeCareerProfile preserves extended Phase 2 fields and skill levels cleanly', () => {
  const normalized = normalizeCareerProfile({
    headline: 'Full Stack Developer',
    careerInterests: ['Developer Tools', 'Cloud Native'],
    preferredLocations: ['Remote', 'Bengaluru'],
    workMode: 'hybrid',
    experience: [
      {
        role: 'Software Engineer',
        company: 'Acme',
        employmentType: 'Full-time',
        location: 'Remote',
        startDate: '2023-01',
        current: true,
        summary: 'Owned backend APIs',
        bullets: ['Reduced P95 latency by 35%'],
        achievements: ['Promoted within 12 months'],
      },
    ],
    skills: [
      {
        category: 'Technical',
        items: ['Node.js', 'React'],
        entries: [
          { name: 'Node.js', level: 'expert', yearsOfExperience: 5 },
          { name: 'React', level: 'advanced', yearsOfExperience: 4 },
        ],
      },
    ],
    certifications: [
      {
        name: 'AWS Solutions Architect',
        issuer: 'AWS',
        issueDate: '2025-05',
        credentialId: 'AWS-12345',
        credentialUrl: 'https://aws.amazon.com/verify/123',
      },
    ],
  });

  assert.deepEqual(normalized.careerInterests, ['Developer Tools', 'Cloud Native']);
  assert.deepEqual(normalized.preferredLocations, ['Remote', 'Bengaluru']);
  assert.equal(normalized.workMode, 'hybrid');
  assert.deepEqual(normalized.experience[0].achievements, ['Promoted within 12 months']);
  assert.equal(normalized.skills[0].entries[0].level, 'expert');
  assert.equal(normalized.skills[0].entries[0].yearsOfExperience, 5);
  assert.equal(normalized.certifications[0].credentialId, 'AWS-12345');

  const comp = computeCareerProfileCompleteness(normalized);
  assert.equal(comp.sections.length, 10);
  assert.equal(comp.sections.find((s) => s.key === 'preferences')?.done, true);
});

test('Phase 2 Unified Career Profile HTTP routes enforce ownership, CRUD, validation, preview-only import, and resume independence', async () => {
  const prevJwt = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-jwt-secret-phase2-unified-profile-32';

  const dbState = {
    users: {
      'user-a': {
        id: 'user-a',
        name: 'Asha Verma',
        email: 'asha@example.com',
        role: 'user',
        plan: 'FREE',
        accountStatus: 'active',
        phone: '+91 98765 43210',
        location: 'Chennai',
        profession: 'Legacy Title',
        bio: 'Legacy account bio',
      },
      'user-b': {
        id: 'user-b',
        name: 'Vikram Sen',
        email: 'vikram@example.com',
        role: 'user',
        plan: 'FREE',
        accountStatus: 'active',
      },
    },
    profiles: new Map(),
    resumes: new Map([
      [
        '11111111-1111-4111-8111-111111111111',
        {
          id: '11111111-1111-4111-8111-111111111111',
          userId: 'user-a',
          title: 'Platform Resume',
          templateId: 'ats',
          payload: {
            schemaVersion: 2,
            basics: { fullName: 'Asha Verma', headline: 'Platform Engineer', location: 'Bengaluru' },
            summary: { content: 'Built resilient cloud infrastructure and CI/CD systems.' },
            experience: [
              { id: 'exp-r1', role: 'Platform Engineer', company: 'ScaleOps', startDate: '2022-01', bullets: ['Automated Terraform pipelines.'] },
            ],
            education: [{ id: 'ed-r1', degree: 'B.E.', fieldOfStudy: 'CS', institution: 'Anna University', endDate: '2021' }],
            projects: [{ id: 'pr-r1', name: 'KubeWatch', techStack: ['Go', 'Kubernetes'], description: 'Cluster monitor', bullets: [] }],
            skills: [{ id: 'sk-r1', category: 'Technical', items: ['Kubernetes', 'Terraform'] }],
          },
        },
      ],
    ]),
    activities: [],
  };

  let idSeq = 1;
  const nextUuid = () => `00000000-0000-4000-9000-${String(++idSeq).padStart(12, '0')}`;

  const careerRouter = createCareerRouter({
    authMiddleware: createAuthMiddleware({ findUserById: async (id) => dbState.users[id] || null }),
    users: { findById: async (id) => dbState.users[id] || null },
    resumes: {
      find: async ({ userId }) => Array.from(dbState.resumes.values()).filter((r) => r.userId === userId),
      findOne: async ({ id, userId }) => {
        const r = dbState.resumes.get(id);
        return r && r.userId === userId ? r : null;
      },
    },
    careerProfiles: {
      findByUser: async (userId) => dbState.profiles.get(userId) || null,
      upsert: async (userId, data) => {
        const existing = dbState.profiles.get(userId);
        const row = {
          id: existing?.id || nextUuid(),
          userId,
          ...data,
          createdAt: existing?.createdAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        dbState.profiles.set(userId, row);
        return row;
      },
    },
    careerActivities: {
      record: async (data) => {
        const act = { id: nextUuid(), ...data, createdAt: new Date().toISOString() };
        dbState.activities.unshift(act);
        return act;
      },
      listRecent: async (userId) => dbState.activities.filter((a) => a.userId === userId),
    },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/career', careerRouter);
  app.use(errorHandler);

  const request = createRequestClient(app);
  const tokenA = jwt.sign({ id: 'user-a', email: 'asha@example.com', role: 'user' }, process.env.JWT_SECRET);
  const tokenB = jwt.sign({ id: 'user-b', email: 'vikram@example.com', role: 'user' }, process.env.JWT_SECRET);

  try {
    // 1. Missing profile returns hasSavedProfile=false + initial legacy fallback without writing DB
    const initialRes = await request('/api/career/profile', {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const initialJson = await initialRes.json();
    assert.equal(initialRes.status, 200);
    assert.equal(initialJson.hasSavedProfile, false);
    assert.equal(initialJson.profile.headline, 'Legacy Title');
    assert.equal(dbState.profiles.size, 0);

    // 2. Preview-only import from resume performs ZERO DB writes
    const previewRes = await request('/api/career/profile/import-from-resume/11111111-1111-4111-8111-111111111111', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { mode: 'merge', sections: ['experience', 'skills'], previewOnly: true },
    });
    const previewJson = await previewRes.json();
    assert.equal(previewRes.status, 200);
    assert.equal(previewJson.previewOnly, true);
    assert.equal(previewJson.profile.experience.length, 1);
    assert.equal(previewJson.profile.education.length, 0);
    assert.equal(dbState.profiles.size, 0);

    // 3. Create/update profile via POST/PUT ignores forged userId in body and does not mutate resumes
    const saveRes = await request('/api/career/profile', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: {
        userId: 'user-b', // must be ignored
        headline: 'Principal Cloud Engineer',
        summary: 'Designing fault-tolerant distributed cloud platforms.',
        phone: '',
        location: 'Bengaluru',
        careerInterests: ['Platform Engineering'],
        workMode: 'remote',
      },
    });
    const saveJson = await saveRes.json();
    assert.equal(saveRes.status, 200);
    assert.equal(saveJson.profile.userId, 'user-a');
    assert.equal(dbState.profiles.has('user-b'), false);
    assert.equal(saveJson.profile.phone, '');

    // Subsequent GET does NOT let legacy users.phone overwrite cleared career_profiles.phone
    const afterSaveGet = await request('/api/career/profile', {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const afterSaveJson = await afterSaveGet.json();
    assert.equal(afterSaveJson.hasSavedProfile, true);
    assert.equal(afterSaveJson.profile.phone, '');
    assert.equal(afterSaveJson.profile.headline, 'Principal Cloud Engineer');

    // Resume A remains an independent untouched snapshot
    assert.equal(
      dbState.resumes.get('11111111-1111-4111-8111-111111111111').payload.basics.headline,
      'Platform Engineer',
    );

    // 4. Granular section CRUD (experience & education add/update/delete) + skills + preferences
    const addExpRes = await request('/api/career/profile/sections/experience', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: {
        role: 'Senior SRE',
        company: 'CloudCore',
        employmentType: 'Full-time',
        startDate: '2024-02',
        current: true,
        bullets: ['Managed multi-region Kubernetes clusters'],
        achievements: ['Cut incident MTTR by 40%'],
      },
    });
    const addExpJson = await addExpRes.json();
    assert.equal(addExpRes.status, 201);
    assert.equal(addExpJson.profile.experience.length, 1);
    const expId = addExpJson.profile.experience[0].id;

    const editExpRes = await request(`/api/career/profile/sections/experience/${expId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: {
        role: 'Staff SRE',
        company: 'CloudCore',
        employmentType: 'Full-time',
        startDate: '2024-02',
        current: true,
      },
    });
    assert.equal(editExpRes.status, 200);
    assert.equal((await editExpRes.json()).profile.experience[0].role, 'Staff SRE');

    const delExpRes = await request(`/api/career/profile/sections/experience/${expId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(delExpRes.status, 200);
    assert.equal((await delExpRes.json()).profile.experience.length, 0);

    const addEdRes = await request('/api/career/profile/sections/education', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { degree: 'M.Tech', fieldOfStudy: 'Distributed Systems', institution: 'IISc', endDate: '2020' },
    });
    assert.equal(addEdRes.status, 201);
    assert.equal((await addEdRes.json()).profile.education.length, 1);

    const prefRes = await request('/api/career/profile/preferences', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { targetRoles: ['Staff SRE'], preferredLocations: ['Bengaluru', 'Remote'], workMode: 'hybrid' },
    });
    const prefJson = await prefRes.json();
    assert.equal(prefRes.status, 200);
    assert.deepEqual(prefJson.profile.targetRoles, ['Staff SRE']);
    assert.equal(prefJson.profile.workMode, 'hybrid');
    // Unchanged sections preserved
    assert.equal(prefJson.profile.education.length, 1);

    // 5. Validation rejection (invalid workMode -> 422)
    const badRes = await request('/api/career/profile/preferences', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { workMode: 'invalid-mode' },
    });
    assert.equal(badRes.status, 422);

    // 6. Cross-user isolation: User B gets empty profile and cannot access User A's resume
    const getB = await request('/api/career/profile', {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    const getBJson = await getB.json();
    assert.equal(getB.status, 200);
    assert.equal(getBJson.hasSavedProfile, false);
    assert.equal(getBJson.profile.headline, '');

    const idorImport = await request('/api/career/profile/import-from-resume/11111111-1111-4111-8111-111111111111', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}` },
      body: { previewOnly: true },
    });
    assert.equal(idorImport.status, 404);

    // 7. Reject unsafe/malformed URLs with HTTP 422 across profile and section endpoints
    const badWebsite = await request('/api/career/profile', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { headline: 'Engineer', website: 'javascript:alert(1)' },
    });
    assert.equal(badWebsite.status, 422);

    const badProjectUrl = await request('/api/career/profile/sections/projects', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { name: 'Demo', repoUrl: 'data:text/html,<script>1</script>' },
    });
    assert.equal(badProjectUrl.status, 422);

    const badCertUrl = await request('/api/career/profile/sections/certifications', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: { name: 'Cert', credentialUrl: 'not a valid url' },
    });
    assert.equal(badCertUrl.status, 422);

    // 8. PUT /profile/skills persists skill entries & levels cleanly
    const skillsRes = await request('/api/career/profile/skills', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: {
        skills: [
          {
            category: 'Technical',
            items: ['Go', 'PostgreSQL'],
            entries: [
              { name: 'Go', level: 'advanced', yearsOfExperience: 3 },
              { name: 'PostgreSQL', level: 'expert', yearsOfExperience: 5 },
            ],
          },
        ],
      },
    });
    assert.equal(skillsRes.status, 200);
    assert.equal((await skillsRes.json()).profile.skills[0].entries[0].level, 'advanced');

    // 9. POST /profile/import-preview strips unsafe URLs safely without touching DB
    const pdfPreview = await request('/api/career/profile/import-preview', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: {
        mode: 'merge',
        sections: ['basics', 'projects'],
        payload: {
          schemaVersion: 2,
          basics: { website: 'javascript:evil()', github: 'https://github.com/asha' },
          projects: [{ name: 'ExtractedProj', url: 'https://demo.example.com' }],
        },
      },
    });
    assert.equal(pdfPreview.status, 200);
    const pdfPreviewJson = await pdfPreview.json();
    assert.equal(pdfPreviewJson.previewOnly, true);
    assert.equal(pdfPreviewJson.profile.github, 'https://github.com/asha');
    assert.equal(pdfPreviewJson.profile.website, '');
    assert.equal(dbState.profiles.get('user-a').projects.length, 0);
  } finally {
    if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
  }
});

test('careerProfiles.mapProfile detects missing migration 007 columns cleanly', () => {
  const rowWithout007 = {
    id: 'p-1',
    user_id: 'u-1',
    headline: 'Engineer',
    summary: '',
    links: [],
    target_roles: [],
    experience: [],
    education: [],
    skills: [],
    projects: [],
    certifications: [],
    achievements: [],
    languages: [],
  };
  const mapped006 = careerProfilesRepo.mapProfile(rowWithout007);
  const state006 = buildUnifiedProfileState({ storedProfile: mapped006, user: { id: 'u-1', name: 'A' } });
  assert.equal(state006.migration007Required, true);
  assert.equal(Object.prototype.propertyIsEnumerable.call(mapped006, '_migration007Required'), false);

  const rowWith007 = {
    ...rowWithout007,
    career_interests: ['Systems'],
    preferred_locations: ['Remote'],
    work_mode: 'remote',
  };
  const mapped007 = careerProfilesRepo.mapProfile(rowWith007);
  const state007 = buildUnifiedProfileState({ storedProfile: mapped007, user: { id: 'u-1', name: 'A' } });
  assert.equal(state007.migration007Required, false);
  assert.deepEqual(state007.profile.careerInterests, ['Systems']);
  assert.equal(state007.profile.workMode, 'remote');
});

test('buildResumeImportPreview preserves existing entries in merge mode and isolates selective sections', () => {
  const existing = normalizeCareerProfile({
    headline: 'Existing Headline',
    skills: [{ id: 's1', category: 'Technical', items: ['Python'] }],
    education: [{ id: 'e1', degree: 'B.Sc', institution: 'Delhi University' }],
  });

  const preview = buildResumeImportPreview({
    existingProfile: existing,
    resumePayload: {
      basics: { headline: 'New Headline' },
      skills: [{ category: 'Technical', items: ['Python', 'SQL'] }],
      projects: [{ name: 'DataMesh', description: 'Built analytics catalog', techStack: ['Python'] }],
    },
    mode: 'merge',
    sections: ['skills', 'projects'],
  });

  // Unselected headline & education remain untouched
  assert.equal(preview.profile.headline, 'Existing Headline');
  assert.equal(preview.profile.education.length, 1);
  // Selected skills merged without duplicate Python
  const tech = preview.profile.skills.find((g) => g.category === 'Technical');
  assert.equal(tech.items.length, 2);
  assert.deepEqual(tech.items, ['Python', 'SQL']);
  assert.equal(preview.profile.projects.length, 1);
});

test('careerProfiles.findByUser, careerProfiles.upsert, and resumes.findOne emit expected PostgREST queries and fallbacks', async () => {
  const calls = [];
  let upsertAttempt = 0;

  const stubClient = {
    from(table) {
      const state = { table, eqs: [], isFilters: [] };
      const chain = {
        select(_cols, selectOpts) {
          state.selectOpts = selectOpts;
          return chain;
        },
        update(payload) {
          state.updatePayload = payload;
          return chain;
        },
        eq(col, val) {
          state.eqs.push([col, val]);
          return chain;
        },
        is(col, val) {
          state.isFilters.push([col, val]);
          return chain;
        },
        limit() { return chain; },
        then(resolve, reject) {
          if (state.selectOpts?.head) {
            calls.push(state);
            if (state.table === 'resumes' && state.isFilters.length > 0) {
              return Promise.resolve({ count: null, error: { code: '42703', message: 'column resumes.deleted_at does not exist' } }).then(resolve, reject);
            }
            return Promise.resolve({ count: 2, error: null }).then(resolve, reject);
          }
          return Promise.resolve({ data: null, error: null }).then(resolve, reject);
        },
        upsert(payload, opts) {
          state.upsertPayload = payload;
          state.upsertOpts = opts;
          return chain;
        },
        async maybeSingle() {
          calls.push(state);
          if (state.table === 'career_profiles') {
            return {
              data: {
                id: 'cp-1',
                user_id: 'user-1',
                headline: 'Backend Lead',
                career_interests: ['API Design'],
                preferred_locations: ['Remote'],
                work_mode: 'remote',
              },
              error: null,
            };
          }
          if (state.table === 'resumes' && state.isFilters.length > 0) {
            return { data: null, error: { code: '42703', message: 'column resumes.deleted_at does not exist' } };
          }
          return {
            data: { id: 'res-1', user_id: 'user-1', title: 'Master Resume', payload: { schemaVersion: 2 } },
            error: null,
          };
        },
        async single() {
          calls.push(state);
          upsertAttempt += 1;
          if (upsertAttempt === 1) {
            return { data: state.upsertPayload, error: null };
          }
          if (upsertAttempt === 2) {
            return { data: null, error: { code: 'PGRST204', message: "Could not find the 'career_interests' column of 'career_profiles'" } };
          }
          return { data: state.upsertPayload, error: null };
        },
      };
      return chain;
    },
  };

  // 1. findByUser maps Phase 2 / 007 columns cleanly
  const found = await careerProfilesRepo.findByUser('user-1', stubClient);
  assert.equal(found.headline, 'Backend Lead');
  assert.deepEqual(found.careerInterests, ['API Design']);
  assert.equal(found.workMode, 'remote');
  assert.equal(Object.prototype.propertyIsEnumerable.call(found, '_migration007Required'), false);
  assert.equal(Boolean(found._migration007Required), false);

  // 2. upsert targets onConflict: 'user_id' and includes Phase 2 / 007 columns
  const saved = await careerProfilesRepo.upsert(
    'user-1',
    {
      headline: 'Staff Engineer',
      careerInterests: ['Distributed Systems'],
      preferredLocations: ['Bengaluru'],
      workMode: 'hybrid',
    },
    stubClient
  );
  const upsertCall = calls.find((c) => c.upsertPayload);
  assert.deepEqual(upsertCall.upsertOpts, { onConflict: 'user_id' });
  assert.equal(upsertCall.upsertPayload.work_mode, 'hybrid');
  assert.deepEqual(upsertCall.upsertPayload.career_interests, ['Distributed Systems']);
  assert.equal(Boolean(saved._migration007Required), false);

  // 3. upsert falls back cleanly on missing 007 column and flags _migration007Required
  const fallbackSaved = await careerProfilesRepo.upsert(
    'user-1',
    { headline: 'Staff Engineer', careerInterests: ['Systems'], workMode: 'remote' },
    stubClient
  );
  assert.equal(fallbackSaved._migration007Required, true);

  // 4. resumes.findOne, resumes.update, and resumes.countByUserId fall back cleanly if deleted_at column is absent
  const resumeOwned = await resumesRepo.findOne({ id: 'res-1', userId: 'user-1' }, { client: stubClient });
  assert.equal(resumeOwned.id, 'res-1');
  const resumeRetryCall = calls[calls.length - 1];
  assert.deepEqual(resumeRetryCall.eqs, [['id', 'res-1'], ['user_id', 'user-1']]);

  const updatedResume = await resumesRepo.update('res-1', 'user-1', { title: 'Updated Title' }, { client: stubClient });
  assert.equal(updatedResume.id, 'res-1');

  const resumeCount = await resumesRepo.countByUserId('user-1', { client: stubClient });
  assert.equal(resumeCount, 2);
});

test('POST /api/career/assistance/match returns 503 CAREER_MIGRATION_REQUIRED when job_applications table is missing', async () => {
  const prevJwt = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-jwt-secret-phase25-migration-503';
  const careerRouter = createCareerRouter({
    authMiddleware: createAuthMiddleware({
      findUserById: async () => ({ id: 'user-a', email: 'a@example.com', role: 'user', accountStatus: 'active' }),
    }),
    jobApplications: {
      findById: async () => {
        const err = new Error("Could not find the table 'public.job_applications' in the schema cache");
        err.code = 'PGRST205';
        throw err;
      },
    },
  });
  const app = express();
  app.use(express.json());
  app.use('/api/career', careerRouter);
  app.use(errorHandler);
  const request = createRequestClient(app);
  const token = jwt.sign({ id: 'user-a', email: 'a@example.com', role: 'user' }, process.env.JWT_SECRET);

  try {
    const res = await request('/api/career/assistance/match', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { applicationId: '11111111-1111-4111-8111-111111111111' },
    });
    assert.equal(res.status, 503);
    const json = await res.json();
    assert.equal(json.error?.code, 'CAREER_MIGRATION_REQUIRED');
  } finally {
    if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
  }
});

test('Resume-to-Career-Profile import preserves experience achievements, skill entries metadata, and certification credentialId in merge and replace modes', async () => {
  const prevJwt = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-jwt-secret-phase2-roundtrip-32c';

  const resumeId = '11111111-1111-4111-8111-111111111112';
  const resumePayload = {
    schemaVersion: 2,
    basics: { fullName: 'Meera Iyer', headline: 'Principal Engineer' },
    summary: { content: 'Built cloud infrastructure at scale.' },
    experience: [
      {
        id: 'exp-1',
        role: 'Principal Engineer',
        company: 'CloudGrid',
        startDate: '2021-01',
        bullets: ['Designed multi-region failover'],
        achievements: ['Winner of Engineering Excellence 2024', 'Saved $250k annually'],
      },
    ],
    skills: [
      {
        id: 'sk-1',
        category: 'Technical',
        items: ['Go', 'Kubernetes'],
        entries: [
          { name: 'Go', level: 'expert', yearsOfExperience: 6 },
          { name: 'Kubernetes', level: 'advanced', yearsOfExperience: 4 },
        ],
      },
    ],
    certifications: [
      {
        id: 'cert-1',
        name: 'CKA',
        issuer: 'CNCF',
        issueDate: '2024-03',
        credentialId: 'LF-CKA-4455',
        credentialUrl: 'https://training.linuxfoundation.org/verify/4455',
      },
    ],
  };

  // Merge preview into profile that already has Go without metadata
  const existingProfile = normalizeCareerProfile({
    skills: [{ id: 'sk-existing', category: 'Technical', items: ['Go'], entries: [{ name: 'Go', level: '', yearsOfExperience: null }] }],
  });
  const mergePreview = buildResumeImportPreview({
    existingProfile,
    resumePayload,
    mode: 'merge',
  });
  assert.deepEqual(mergePreview.profile.experience[0].achievements, [
    'Winner of Engineering Excellence 2024',
    'Saved $250k annually',
  ]);
  assert.equal(mergePreview.profile.certifications[0].credentialId, 'LF-CKA-4455');
  assert.deepEqual(
    mergePreview.profile.skills[0].entries.find((e) => e.name === 'Go'),
    { name: 'Go', level: 'expert', yearsOfExperience: 6 }
  );
  assert.deepEqual(
    mergePreview.profile.skills[0].entries.find((e) => e.name === 'Kubernetes'),
    { name: 'Kubernetes', level: 'advanced', yearsOfExperience: 4 }
  );

  // HTTP route replace mode persistence round-trip
  const dbProfiles = new Map();
  const careerRouter = createCareerRouter({
    authMiddleware: createAuthMiddleware({
      findUserById: async () => ({ id: 'user-a', name: 'Meera Iyer', email: 'meera@example.com', role: 'user', accountStatus: 'active' }),
    }),
    users: {
      findById: async () => ({ id: 'user-a', name: 'Meera Iyer', email: 'meera@example.com', role: 'user', accountStatus: 'active' }),
    },
    resumes: {
      findOne: async ({ id, userId }) => (id === resumeId && userId === 'user-a' ? { id: resumeId, userId, title: 'Principal CV', payload: resumePayload } : null),
    },
    careerProfiles: {
      findByUser: async (uid) => dbProfiles.get(uid) || null,
      upsert: async (uid, data) => {
        const saved = { id: 'cp-saved-1', userId: uid, ...data };
        dbProfiles.set(uid, saved);
        return saved;
      },
    },
    careerActivities: { record: async () => ({}) },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/career', careerRouter);
  app.use(errorHandler);
  const request = createRequestClient(app);
  const token = jwt.sign({ id: 'user-a', email: 'meera@example.com', role: 'user' }, process.env.JWT_SECRET);

  try {
    const res = await request(`/api/career/profile/import-from-resume/${resumeId}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { mode: 'replace' },
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.deepEqual(json.profile.experience[0].achievements, [
      'Winner of Engineering Excellence 2024',
      'Saved $250k annually',
    ]);
    assert.equal(json.profile.certifications[0].credentialId, 'LF-CKA-4455');
    assert.deepEqual(json.profile.skills[0].entries, [
      { name: 'Go', level: 'expert', yearsOfExperience: 6 },
      { name: 'Kubernetes', level: 'advanced', yearsOfExperience: 4 },
    ]);
  } finally {
    if (prevJwt !== undefined) process.env.JWT_SECRET = prevJwt;
  }
});
