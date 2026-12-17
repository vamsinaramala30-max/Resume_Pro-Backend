import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

import {
  normalizeResumePayload,
  unescapeLegacyEntities,
  computeResumeAtsHeuristic,
} from '../schemas/resume.schema.js';
import { isAccountActive, isActivePremium, isOwnerRole, isAdminRole } from '../utils/premium.js';
import { verifyHmacSignature } from '../utils/crypto.js';
import { getBillingConfig, resolveCheckoutPlan } from '../config/plans.js';
import { assertTemplateAccess, isPremiumTemplate, normalizeTemplateId } from '../config/templates.js';
import { createTokens } from '../services/authTokens.js';
import { subscriberLimiter, publicShareLimiter } from '../middleware/rateLimiters.js';
import errorHandler from '../middleware/errorHandler.js';

test('unescapeLegacyEntities repairs legacy sanitizeInput corruption', () => {
  assert.equal(unescapeLegacyEntities('https:&#x2F;&#x2F;github.com&#x2F;me'), 'https://github.com/me');
  assert.equal(unescapeLegacyEntities('CI&#x2F;CD &amp; Node&#x27;s &quot;API&quot;'), 'CI/CD &amp; Node\'s "API"');
});

test('normalizeResumePayload migrates v1 flat resume to v2 cleanly without data loss', () => {
  const v1 = {
    fullName: 'Aarav Sharma',
    email: 'aarav@example.com',
    phone: '+91 9876543210',
    linkedIn: 'https:&#x2F;&#x2F;linkedin.com&#x2F;in&#x2F;aarav',
    careerObjective: 'Senior software engineer with over five years of experience designing, scaling, and operating distributed web platforms, APIs, and cloud infrastructure for high-growth teams.',
    experienceRole: 'Staff Engineer',
    experienceCompany: 'Acme Tech',
    experienceDuration: '2022 - Present',
    experienceWorkDetails: '- Built API gateway reducing latency by 40%\n- Led 6 engineers',
    educationDegree: 'B.Tech CSE',
    educationCollege: 'IIT Delhi',
    educationYearCgpa: '2020 | 8.9 CGPA',
    educationIntermediate: '95% MPC',
    educationSSC: '9.8 GPA',
    skillsTechnical: 'React, TypeScript, Node.js, PostgreSQL, GraphQL, CI&#x2F;CD',
    skillsTools: 'Docker, AWS',
    skillsSoft: 'Leadership',
    projects1: 'Resume Builder\nBuilt fullstack SaaS with React and Postgres',
    personalCertifications: 'AWS Solutions Architect',
    personalAchievements: 'Hackathon Winner 2023',
    personalLanguages: 'English, Hindi',
    templateId: 'classic',
  };

  const v2 = normalizeResumePayload(v1);
  assert.equal(v2.schemaVersion, 2);
  assert.equal(v2.basics.fullName, 'Aarav Sharma');
  assert.equal(v2.basics.linkedin, 'https://linkedin.com/in/aarav');
  assert.equal(v2.experience.length, 1);
  assert.equal(v2.experience[0].bullets.length, 2);
  assert.equal(v2.education.length, 3);
  assert.deepEqual(v2.skills[0].items, ['React', 'TypeScript', 'Node.js', 'PostgreSQL', 'GraphQL', 'CI/CD']);
  assert.equal(v2.projects[0].name, 'Resume Builder');
  assert.equal(v2.certifications[0].name, 'AWS Solutions Architect');
  assert.equal(v2.meta.design.templateId, 'corporate');
  assert.ok(computeResumeAtsHeuristic(v2) >= 80);
});

test('database-managed founder/admin/premium checks separate Founder lifetime entitlement from admin privileges', () => {
  assert.equal(isActivePremium({ email: 'vamsinaramala30@gmail.com', role: 'user', plan: 'FREE', subscriptionStatus: 'inactive' }), false);
  assert.equal(isActivePremium({ email: 'founder@example.com', role: 'user', isFounderLifetime: true, entitlementTier: 'FOUNDER', plan: 'FREE', subscriptionStatus: 'inactive' }), true);
  assert.equal(isOwnerRole({ role: 'user', isFounderLifetime: true }), true);
  assert.equal(isAdminRole({ role: 'admin' }), true);
  assert.equal(isAdminRole({ role: 'owner' }), false);
  assert.equal(isAdminRole({ role: 'user', isFounderLifetime: true, entitlementTier: 'FOUNDER' }), false);

  const future = new Date(Date.now() + 86400_000).toISOString();
  const past = new Date(Date.now() - 86400_000).toISOString();
  assert.equal(isActivePremium({ role: 'user', plan: 'PRO', subscriptionStatus: 'active', subscriptionEndDate: future }), true);
  assert.equal(isActivePremium({ role: 'user', plan: 'PRO', subscriptionStatus: 'active', subscriptionEndDate: past }), false);
  assert.equal(isActivePremium({ role: 'user', plan: 'PRO', subscriptionStatus: 'canceled', subscriptionEndDate: future }), true);
  assert.equal(isActivePremium({ role: 'user', plan: 'PRO', subscriptionStatus: 'canceled', subscriptionEndDate: past }), false);
});

test('verifyHmacSignature validates signatures safely without throwing on mismatched lengths', () => {
  const secret = 'test_secret_123';
  const payload = 'order_123|pay_456';
  const validSig = crypto.createHmac('sha256', secret).update(payload).digest('hex');

  assert.equal(verifyHmacSignature(payload, validSig, secret), true);
  assert.equal(verifyHmacSignature(payload, 'short', secret), false);
  assert.equal(verifyHmacSignature(payload, '', secret), false);
});

test('billing config defaults to INR and resolves monthly/yearly plans', () => {
  const cfg = getBillingConfig();
  assert.equal(cfg.currency, 'INR');
  assert.equal(cfg.symbol, '₹');
  assert.equal(resolveCheckoutPlan('PRO')?.id, 'PRO_MONTHLY');
  assert.equal(resolveCheckoutPlan('PRO_YEARLY')?.durationDays, 365);
  assert.equal(resolveCheckoutPlan('UNKNOWN'), null);
});

test('normalizeResumePayload preserves v2 data when fields exceed limits or contain legacy entities', () => {
  const oversizedV2 = {
    schemaVersion: 2,
    basics: {
      fullName: 'Priya Nair',
      email: 'priya@example.com',
      photoUrl: 'data:image/png;base64,' + 'A'.repeat(130000),
      showPhoto: true,
    },
    summary: { content: 'Experienced engineer working on CI&#x2F;CD &quot;cloud&quot; systems.' },
    experience: [
      {
        id: 'exp-1',
        role: 'Engineer',
        company: 'Acme&#x2F;Corp',
        bullets: ['Built API ' + 'x'.repeat(600)],
      },
    ],
    meta: {
      design: { templateId: 'classic', fontSizePt: 99 },
    },
  };

  const normalized = normalizeResumePayload(oversizedV2);
  assert.equal(normalized.schemaVersion, 2);
  assert.equal(normalized.basics.fullName, 'Priya Nair');
  assert.equal(normalized.basics.photoUrl.length, 120000);
  assert.equal(normalized.summary.content, 'Experienced engineer working on CI/CD "cloud" systems.');
  assert.equal(normalized.experience.length, 1);
  assert.equal(normalized.experience[0].company, 'Acme/Corp');
  assert.equal(normalized.experience[0].bullets[0].length, 500);
  assert.equal(normalized.meta.design.templateId, 'corporate');
  assert.equal(normalized.meta.design.fontSizePt, 14);
});

test('errorHandler maps MulterError LIMIT_FILE_SIZE to 413 and CORS error to 403', () => {
  function mockRes() {
    return {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    };
  }

  const multerErr = new Error('File too large');
  multerErr.name = 'MulterError';
  multerErr.code = 'LIMIT_FILE_SIZE';
  const res1 = mockRes();
  errorHandler(multerErr, { requestId: 'req-1' }, res1, () => {});
  assert.equal(res1.statusCode, 413);
  assert.equal(res1.body.ok, false);
  assert.equal(res1.body.error.code, 'LIMIT_FILE_SIZE');

  const corsErr = new Error('CORS policy blocked origin: https://evil.example');
  const res2 = mockRes();
  errorHandler(corsErr, { requestId: 'req-2' }, res2, () => {});
  assert.equal(res2.statusCode, 403);
  assert.equal(res2.body.error.code, 'CORS_BLOCKED');
});

test('isAccountActive blocks suspended/inactive accounts and allows active or default accounts', () => {
  assert.equal(isAccountActive({ id: '1', accountStatus: 'active' }), true);
  assert.equal(isAccountActive({ id: '1' }), true);
  assert.equal(isAccountActive({ id: '1', accountStatus: 'suspended' }), false);
  assert.equal(isAccountActive({ id: '1', accountStatus: 'banned' }), false);
  assert.equal(isAccountActive({ id: '1', accountStatus: 'disabled' }), false);
  assert.equal(isAccountActive(null), false);
});

test('createTokens preserves rememberMe preference in refresh token payload', () => {
  const { refreshToken: rtTrue } = createTokens('u1', 'a@b.com', 'user', 'jwt_secret_123', 'ref_secret_123', true);
  const { refreshToken: rtFalse } = createTokens('u1', 'a@b.com', 'user', 'jwt_secret_123', 'ref_secret_123', false);

  const decodedTrue = jwt.verify(rtTrue, 'ref_secret_123');
  const decodedFalse = jwt.verify(rtFalse, 'ref_secret_123');
  assert.equal(decodedTrue.rememberMe, true);
  assert.equal(decodedFalse.rememberMe, false);
});

test('assertTemplateAccess enforces premium template gating while preserving legacy existing templates', () => {
  const freeUser = { role: 'user', plan: 'FREE', subscriptionStatus: 'inactive' };
  const proUser = { role: 'user', plan: 'PRO', subscriptionStatus: 'active', subscriptionEndDate: new Date(Date.now() + 86400_000).toISOString() };
  const founderUser = { role: 'user', isFounderLifetime: true, entitlementTier: 'FOUNDER', plan: 'FREE', subscriptionStatus: 'inactive' };

  assert.equal(normalizeTemplateId('classic'), 'corporate');
  assert.equal(isPremiumTemplate('ats'), false);
  assert.equal(isPremiumTemplate('corporate'), false);
  assert.equal(isPremiumTemplate('minimal'), false);
  assert.equal(isPremiumTemplate('royal'), true);
  assert.equal(isPremiumTemplate('modern'), true);

  // Free user can use free templates
  assert.equal(assertTemplateAccess(freeUser, 'ats'), 'ats');
  assert.equal(assertTemplateAccess(freeUser, 'classic'), 'corporate');

  // Free user blocked from creating/switching to premium templates
  assert.throws(() => assertTemplateAccess(freeUser, 'royal'), { code: 'PREMIUM_TEMPLATE_REQUIRED', statusCode: 403 });
  assert.throws(() => assertTemplateAccess(freeUser, 'royal', 'ats'), { code: 'PREMIUM_TEMPLATE_REQUIRED', statusCode: 403 });

  // Backward compatibility: free user editing an existing resume whose template was already 'modern'
  assert.equal(assertTemplateAccess(freeUser, 'modern', 'modern'), 'modern');

  // Pro and Founder users can use any premium template
  assert.equal(assertTemplateAccess(proUser, 'royal'), 'royal');
  assert.equal(assertTemplateAccess(founderUser, 'luxury'), 'luxury');
});

test('subscriberLimiter and publicShareLimiter are valid express middlewares', () => {
  assert.equal(typeof subscriberLimiter, 'function');
  assert.equal(typeof publicShareLimiter, 'function');
});

test('normalizeResumePayload preserves experience achievements, skills entries, and certification credentialId across round-trips', () => {
  const richV2 = {
    schemaVersion: 2,
    basics: { fullName: 'Kavya Nair', email: 'kavya@example.com' },
    summary: { content: 'Staff platform engineer.' },
    experience: [
      {
        id: 'exp-rich-1',
        role: 'Staff Engineer',
        company: 'ScaleCloud',
        bullets: ['Built distributed queue'],
        achievements: ['Promoted in 12 months', 'Cut CI&#x2F;CD time by 50%'],
      },
    ],
    skills: [
      {
        id: 'sk-tech',
        category: 'Technical Skills',
        items: ['Node.js', 'PostgreSQL'],
        entries: [
          { name: 'Node.js', level: 'EXPERT', yearsOfExperience: 6 },
          { name: 'PostgreSQL', level: 'advanced', yearsOfExperience: 5 },
        ],
      },
      {
        id: 'sk-entries-only',
        category: 'Cloud',
        entries: [{ name: 'Kubernetes', level: 'intermediate', yearsOfExperience: 2.5 }],
      },
      {
        id: 'sk-invalid-meta',
        category: 'Security',
        items: ['OAuth'],
        entries: [{ name: 'OAuth', level: 'unknown-level', yearsOfExperience: 99 }],
      },
    ],
    certifications: [
      {
        id: 'cert-1',
        name: 'AWS Solutions Architect',
        issuer: 'AWS',
        issueDate: '2025-01',
        credentialId: 'AWS-SA-98765',
        credentialUrl: 'https://aws.amazon.com/verify/98765',
      },
    ],
  };

  const firstPass = normalizeResumePayload(richV2);
  const roundTripped = normalizeResumePayload(JSON.parse(JSON.stringify(firstPass)));

  assert.deepEqual(roundTripped.experience[0].achievements, [
    'Promoted in 12 months',
    'Cut CI/CD time by 50%',
  ]);
  assert.deepEqual(roundTripped.skills[0].items, ['Node.js', 'PostgreSQL']);
  assert.deepEqual(roundTripped.skills[0].entries, [
    { name: 'Node.js', level: 'expert', yearsOfExperience: 6 },
    { name: 'PostgreSQL', level: 'advanced', yearsOfExperience: 5 },
  ]);
  assert.deepEqual(roundTripped.skills[1].items, ['Kubernetes']);
  assert.equal(roundTripped.skills[1].entries[0].yearsOfExperience, 2.5);
  assert.equal(roundTripped.skills[2].entries[0].level, '');
  assert.equal(roundTripped.skills[2].entries[0].yearsOfExperience, 60);
  assert.equal(roundTripped.certifications[0].credentialId, 'AWS-SA-98765');
});

test('normalizeResumePayload keeps legacy v1 and minimal v2 payloads compatible with default subfields', () => {
  const legacyV2 = normalizeResumePayload({
    schemaVersion: 2,
    basics: { fullName: 'Legacy User' },
    experience: [{ id: 'e1', role: 'Dev', company: 'OldCo', bullets: ['Shipped v1'] }],
    skills: [{ id: 's1', category: 'Core', items: ['JavaScript'] }],
    certifications: [{ id: 'c1', name: 'Scrum Master', issuer: 'Scrum' }],
  });

  assert.deepEqual(legacyV2.experience[0].achievements, []);
  assert.deepEqual(legacyV2.skills[0].entries, []);
  assert.equal(legacyV2.certifications[0].credentialId, '');

  const legacyV1 = normalizeResumePayload({
    fullName: 'Flat User',
    experienceRole: 'Analyst',
    skillsTechnical: 'SQL, Python',
    personalCertifications: 'CPA',
  });
  assert.deepEqual(legacyV1.experience[0].achievements, []);
  assert.deepEqual(legacyV1.skills[0].entries, []);
  assert.equal(legacyV1.certifications[0].credentialId, '');
});
