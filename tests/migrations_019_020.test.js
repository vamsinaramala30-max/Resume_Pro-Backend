import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');

const sql019 = fs.readFileSync(path.join(MIGRATIONS_DIR, '019_admin_rbac_and_security_tables.sql'), 'utf8');
const sql020 = fs.readFileSync(path.join(MIGRATIONS_DIR, '020_skill_versioning_and_ai_builder_tables.sql'), 'utf8');

const TABLES_019 = [
  'admin_roles',
  'admin_permissions',
  'admin_role_permissions',
  'admin_profiles',
  'data_change_history',
  'security_events',
];

const TABLES_020 = [
  'skill_prerequisites',
  'skill_versions',
  'assessment_test_configurations',
  'ai_generation_jobs',
  'ai_review_queue',
  'ai_generation_logs',
  'data_import_jobs',
];

test('Migrations 019 and 020 are idempotent and contain zero destructive statements', () => {
  for (const [label, sql] of [['019', sql019], ['020', sql020]]) {
    const executableSql = sql.replace(/--.*$/gm, '');
    assert.ok(!/\bDROP\s+TABLE\b/i.test(executableSql), `${label} must not contain DROP TABLE`);
    assert.ok(!/\bTRUNCATE\b/i.test(executableSql), `${label} must not contain TRUNCATE`);
    assert.ok(!/\bDELETE\s+FROM\b/i.test(executableSql), `${label} must not contain DELETE FROM`);
  }

  for (const tbl of TABLES_019) {
    assert.ok(sql019.includes(`CREATE TABLE IF NOT EXISTS public.${tbl}`), `019 missing CREATE TABLE IF NOT EXISTS ${tbl}`);
    assert.ok(sql019.includes(`'${tbl}'`), `019 missing RLS loop entry for ${tbl}`);
  }

  for (const tbl of TABLES_020) {
    assert.ok(sql020.includes(`CREATE TABLE IF NOT EXISTS public.${tbl}`), `020 missing CREATE TABLE IF NOT EXISTS ${tbl}`);
    assert.ok(sql020.includes(`'${tbl}'`), `020 missing RLS loop entry for ${tbl}`);
  }
});

test('Migration 019 enforces strict RLS, grants, append-only audit triggers, and controlled Super Admin bootstrap', () => {
  assert.ok(sql019.includes('ENABLE ROW LEVEL SECURITY'));
  assert.ok(sql019.includes('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated'));
  assert.ok(sql019.includes("auth.jwt() ->> ''role'' = ''service_role''"));

  // Append-only triggers
  assert.ok(sql019.includes('CREATE OR REPLACE FUNCTION public.prevent_audit_history_mutation()'));
  assert.ok(sql019.includes('trg_data_change_history_immutable'));
  assert.ok(sql019.includes('trg_security_audit_logs_immutable'));

  // 4 roles and controlled bootstrap
  for (const role of ['super_admin', 'database_admin', 'content_admin', 'auditor']) {
    assert.ok(sql019.includes(`'${role}'`), `Missing role ${role}`);
  }
  assert.ok(sql019.includes('bootstrap_initial_super_admin'));
  assert.ok(sql019.includes('v_existing_super_count > 0'));
  assert.ok(sql019.includes('REVOKE ALL ON FUNCTION public.bootstrap_initial_super_admin(TEXT) FROM PUBLIC, anon, authenticated'));
});

test('Migration 020 enforces strict RLS, grants, and AI review queue staging constraints', () => {
  assert.ok(sql020.includes('ENABLE ROW LEVEL SECURITY'));
  assert.ok(sql020.includes('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated'));
  assert.ok(sql020.includes("auth.jwt() ->> ''role'' = ''service_role''"));
  assert.ok(sql020.includes("CHECK (skill_id <> prerequisite_skill_id)"));
  assert.ok(sql020.includes("CHECK (review_status IN ('pending', 'approved', 'rejected', 'saved', 'failed'))"));
});
