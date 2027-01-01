import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKEND_ROOT = path.resolve(__dirname, '..');
const FRONTEND_SRC = path.resolve(BACKEND_ROOT, '../Resume_Pro_Frontend/src');

const sql021 = fs.readFileSync(
  path.join(BACKEND_ROOT, 'migrations/021_secure_get_user_by_email_rpc.sql'),
  'utf8'
);

function walkFiles(dir, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, results);
    else if (/\.(js|jsx|ts|tsx)$/i.test(entry.name)) results.push(full);
  }
  return results;
}

test('Migration 021 revokes EXECUTE from PUBLIC, anon, authenticated, and service_role without destructive SQL', () => {
  const executableSql = sql021.replace(/--.*$/gm, '');
  assert.ok(!/\bDROP\s+TABLE\b/i.test(executableSql));
  assert.ok(!/\bDROP\s+FUNCTION\b/i.test(executableSql));
  assert.ok(!/\bTRUNCATE\b/i.test(executableSql));
  assert.ok(!/\bDELETE\s+FROM\b/i.test(executableSql));

  assert.ok(!sql021.includes('$fn$'), '021 must avoid nested dollar-quoting for SQL editor compatibility');
  assert.ok(
    sql021.includes('REVOKE ALL ON FUNCTION public.get_user_by_email(TEXT) FROM PUBLIC, anon, authenticated, service_role;')
  );
  assert.ok(!/\bGRANT\s+EXECUTE\b/i.test(executableSql), '021 must not grant EXECUTE to any role');
});

test('Migration 021 removes SECURITY DEFINER, pins search_path, schema-qualifies public.users, and redacts hashes', () => {
  const executableSql = sql021.replace(/--.*$/gm, '');
  assert.ok(!/\bSECURITY\s+DEFINER\b/i.test(executableSql), '021 must not use SECURITY DEFINER');
  assert.ok(/\bSECURITY\s+INVOKER\b/i.test(executableSql));
  assert.ok(/\bSET\s+search_path\s*=\s*public,\s*pg_temp\b/i.test(executableSql));
  assert.ok(/\bFROM\s+public\.users\s+u\b/i.test(executableSql));

  assert.ok(sql021.includes('NULL::TEXT AS password'));
  assert.ok(sql021.includes('NULL::TEXT AS email_otp_hash'));
  assert.ok(sql021.includes('NULL::TEXT AS password_reset_otp_hash'));
});

test('No backend or frontend application code depends on get_user_by_email RPC', () => {
  const files = [...walkFiles(BACKEND_ROOT), ...walkFiles(FRONTEND_SRC)];
  const callers = [];
  for (const file of files) {
    if (file.endsWith('migration_021_security.test.js')) continue;
    const content = fs.readFileSync(file, 'utf8');
    if (content.includes('get_user_by_email')) {
      callers.push(file);
    }
  }
  assert.deepEqual(callers, [], `Unexpected callers of get_user_by_email: ${callers.join(', ')}`);
});
