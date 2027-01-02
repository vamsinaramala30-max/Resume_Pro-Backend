# Resume PRO — Stage 0B: Direct SQL Verification Audit Report

**Audit Mode:** Static, offline inspection only (no database connection, no SQL execution, no migrations applied, no repository code or migration files modified).  
**Target PostgreSQL Version:** PostgreSQL 16 (Supabase).  
**Pre-existing Git Working Tree:** Preserved untouched (`config/email.js`, `config/env.js`, `render.yaml`, `routes/admin.js`, `routes/ai.js`, `routes/auth.js`, `routes/subscriber.js`, `services/ai.service.js`, `services/otpTokens.service.js`, `migrations/028_otp_purpose_isolation.sql`, and existing `scripts/*.sql` / `tests/*.test.js`).

---

## 1. Files Inspected

### Primary SQL Verification Scripts (`Resume_Pro-Backend/scripts/`)
1. `Resume_Pro-Backend/scripts/productionMigrationGapAudit.sql` (790 lines)
2. `Resume_Pro-Backend/scripts/preflightProduction022_026.sql` (1,139 lines)
3. `Resume_Pro-Backend/scripts/preflightVerifySupabase.sql` (160 lines)
4. `Resume_Pro-Backend/scripts/verifyMigrations022_028.sql` (253 lines)
5. `Resume_Pro-Backend/scripts/postMigrationVerify022_026.sql` (98 lines)
6. `Resume_Pro-Backend/scripts/postMigrationVerify022_027.sql` (63 lines)
7. `Resume_Pro-Backend/scripts/postMigrationVerify027.sql` (42 lines)

### Migrations & Application Files Inspected for Ground-Truth Schema & Behavior
- `Resume_Pro-Backend/migrations/001_create_tables.sql`
- `Resume_Pro-Backend/migrations/002_auth_otp_token_tables.sql`
- `Resume_Pro-Backend/migrations/004_phase2_schema_v2_and_repairs.sql`
- `Resume_Pro-Backend/migrations/008_harden_user_profiles_and_rpc.sql`
- `Resume_Pro-Backend/migrations/012_audit_hardening.sql`
- `Resume_Pro-Backend/migrations/013_phase2_security_and_entitlements.sql`
- `Resume_Pro-Backend/migrations/016_subscription_billing_hardening.sql`
- `Resume_Pro-Backend/migrations/017_skill_taxonomy_and_role_mapping.sql`
- `Resume_Pro-Backend/migrations/019_admin_rbac_and_security_tables.sql`
- `Resume_Pro-Backend/migrations/021_secure_get_user_by_email_rpc.sql`
- `Resume_Pro-Backend/migrations/022_repair_users_and_trigger_search_path.sql`
- `Resume_Pro-Backend/migrations/023_onboarding_and_resume_levels.sql`
- `Resume_Pro-Backend/migrations/024_resume_usage_and_subscription_plans.sql`
- `Resume_Pro-Backend/migrations/025_manual_payments_and_approvals.sql`
- `Resume_Pro-Backend/migrations/026_notifications_and_storage_buckets.sql`
- `Resume_Pro-Backend/migrations/027_owner_bootstrap_verification.sql`
- `Resume_Pro-Backend/migrations/028_otp_purpose_isolation.sql`
- `Resume_Pro-Backend/services/otpTokens.service.js`
- Migration inventory across `001`–`028` (confirming `014` and `015` do not exist in the repository).

### Read-Only Confirmation
All 7 SQL scripts in `Resume_Pro-Backend/scripts/` contain **only** `SELECT` / `WITH ... SELECT` statements (plus read-only `query_to_xml` / `xmltable` introspection in `productionMigrationGapAudit.sql` and `preflightProduction022_026.sql`). None contain DDL (`CREATE`, `ALTER`, `DROP`), DML (`INSERT`, `UPDATE`, `DELETE`), or privilege mutations (`GRANT`, `REVOKE`).

---

## 2. Findings with Severity

| ID | Severity | Area | Summary |
|---|---|---|---|
| **F-01** | **HIGH** | PII / Sensitive Data | `postMigrationVerify022_027.sql`, `postMigrationVerify027.sql`, and `verifyMigrations022_028.sql` select raw `u.id` and `u.email` and hardcode a personal owner email literal. |
| **F-02** | **HIGH** | SQL Correctness | `verifyMigrations022_028.sql` filters `c.conrelid::regclass::text IN ('public.resume_usage', ...)` — PostgreSQL omits `public.` when `public` is in `search_path`, causing a silent 0-row false negative for 024–026 constraints. |
| **F-03** | **HIGH** | Missing-Object Handling | `postMigrationVerify022_026.sql`, `postMigrationVerify022_027.sql`, `postMigrationVerify027.sql`, and `verifyMigrations022_028.sql` run unguarded `SELECT ... FROM` on application/storage tables, aborting with `42P01` if any table is missing. |
| **F-04** | **HIGH** | Entitlement Consistency | Migration `025` (`approve_payment_request`) sets `entitlement_tier = 'PRO'` instead of `v_req.plan_id` (`PRO_MONTHLY`/`PRO_YEARLY`) used by Migration `016` (`activate_verified_order` & `record_payment_refund`), and no verification script checks for this drift. |
| **F-05** | **HIGH** | Storage Security (026) | Migration `026` provisions `avatars`, `career-documents`, and `payment-proofs` buckets but creates no `storage.objects` RLS policies; none of the 7 scripts verify `storage.objects` `relrowsecurity` / `relforcerowsecurity` or flag permissive policies on private buckets. |
| **F-06** | **MEDIUM** | Dynamic SQL Guards | `productionMigrationGapAudit.sql` Section 9 queries `storage.buckets` via `query_to_xml` without checking that `storage.buckets.id` exists; `preflightProduction022_026.sql` Section 4B casts `(metadata->>'size')::bigint` without guarding non-numeric values. |
| **F-07** | **MEDIUM** | Migration 017 Gaps | Migration `017` tables (`professional_domains`, `professional_roles`, `role_skill_mappings`) lack `updated_at` triggers and `REVOKE ALL` grants; `productionMigrationGapAudit.sql` Sections 7 and 8C omit these checks. |
| **F-08** | **MEDIUM** | Audit Immutability (019/025) | `productionMigrationGapAudit.sql` Section 7 and `verifyMigrations022_028.sql` Section 6 check trigger existence on `data_change_history`, `security_audit_logs`, and `payment_approvals`, but do not verify `t.tgenabled <> 'D'` or `BEFORE UPDATE OR DELETE` (`tgtype`). |
| **F-09** | **MEDIUM** | OTP Isolation (028) | `verifyMigrations022_028.sql` checks `increment_otp_attempt_atomic` metadata (`prosecdef`, `proconfig`, grants), which are identical in `013` and `028`; it does not inspect `pg_get_functiondef(p.oid)` for `evt.purpose = p_token_type` to confirm `028` replaced `013`. |
| **F-10** | **MEDIUM** | `get_user_by_email` (021) | `preflightVerifySupabase.sql` checks `get_user_by_email` without filtering signature `text` or `aclexplode`; `preflightProduction022_026.sql` Section 1C (`SEC_INVOKER_CHECK`) does not verify `REVOKE EXECUTE` or hash redaction. |
| **F-11** | **LOW** | Owner Bootstrap (027) | No standalone read-only **pre-027** prerequisite check exists to verify `001`–`026` readiness, `super_admin` role seeding, and `active super_admin count = 0` without exposing PII. |

---

## 3. Exact File and Line References

- **F-01 (PII & hardcoded email):**
  - `Resume_Pro-Backend/scripts/postMigrationVerify022_027.sql`: lines 58–63 (`SELECT u.id, u.email, ... WHERE lower(u.email) = 'vamsinaramala30@gmail.com'`)
  - `Resume_Pro-Backend/scripts/postMigrationVerify027.sql`: lines 12–26 (`SELECT u.id, u.email, ... WHERE lower(u.email) = 'vamsinaramala30@gmail.com'`)
  - `Resume_Pro-Backend/scripts/verifyMigrations022_028.sql`: lines 241–253 (`SELECT u.id, u.email, ... WHERE lower(u.email) = 'vamsinaramala30@gmail.com'`)
- **F-02 (`regclass::text` bug):**
  - `Resume_Pro-Backend/scripts/verifyMigrations022_028.sql`: lines 60–67 (`c.conrelid::regclass::text IN ('public.resume_usage', ...)`)
- **F-03 (Unguarded direct table queries):**
  - `Resume_Pro-Backend/scripts/postMigrationVerify022_026.sql`: lines 58–60 (`subscription_plans`), 63–65 (`resume_usage`, `resumes`), 95–98 (`storage.buckets`)
  - `Resume_Pro-Backend/scripts/postMigrationVerify022_027.sql`: lines 32–34 (`subscription_plans`), 52–55 (`storage.buckets`), 59–63 (`users`, `admin_profiles`, `admin_roles`)
  - `Resume_Pro-Backend/scripts/postMigrationVerify027.sql`: lines 12–26 (`users`, `admin_profiles`, `admin_roles`), 36–42 (`admin_profiles`, `admin_roles`)
  - `Resume_Pro-Backend/scripts/verifyMigrations022_028.sql`: lines 201–220 (`subscription_plans`, `resume_usage`, `resumes`), 223–229 (`storage.buckets`), 241–253 (`users`, `admin_profiles`, `admin_roles`)
- **F-04 (Entitlement 016 vs 025 drift):**
  - `Resume_Pro-Backend/migrations/016_subscription_billing_hardening.sql`: lines 162 (`entitlement_tier = p_plan_id`), 272 (`AND u.entitlement_tier = v_payment.plan_id`)
  - `Resume_Pro-Backend/migrations/025_manual_payments_and_approvals.sql`: lines 176–186 (`entitlement_tier = CASE WHEN v_plan.db_plan = 'FREE' THEN 'FREE' ELSE 'PRO' END`, overwriting `subscription_start_date`/`subscription_end_date` from `NOW()`)
- **F-05 (Storage RLS & 026):**
  - `Resume_Pro-Backend/migrations/026_notifications_and_storage_buckets.sql`: lines 34–48 (buckets only, no `storage.objects` policies)
  - `Resume_Pro-Backend/scripts/preflightProduction022_026.sql`: lines 1131–1139 (Section 4C lists `pg_policies`, omits `storage.objects.relrowsecurity`)
  - `Resume_Pro-Backend/scripts/verifyMigrations022_028.sql`: lines 231–239 (omits `storage.objects.relrowsecurity`)
  - `Resume_Pro-Backend/scripts/productionMigrationGapAudit.sql`: lines 644–650 (omits `storage.objects.relrowsecurity`)
- **F-06 (Dynamic SQL guards):**
  - `Resume_Pro-Backend/scripts/productionMigrationGapAudit.sql`: lines 615–642 (Section 9 checks `storage.buckets` table, not `id` column; Section 10C line 732 uses `to_regclass('public.' || st.tbl)`)
  - `Resume_Pro-Backend/scripts/preflightProduction022_026.sql`: lines 1075–1129 (Section 4B checks `storage.objects`, `bucket_id`, `metadata`, but `(metadata->>'size')::bigint` assumes numeric `size` if present)
- **F-07 (Migration 017 RLS/triggers):**
  - `Resume_Pro-Backend/migrations/017_skill_taxonomy_and_role_mapping.sql`: lines 22–65 (tables have `updated_at` with no triggers), 67–106 (no `REVOKE ALL` from `PUBLIC, anon, authenticated`)
  - `Resume_Pro-Backend/scripts/productionMigrationGapAudit.sql`: lines 432–466 (Section 7), 586–610 (Section 8C)
- **F-08 (Audit immutability triggers):**
  - `Resume_Pro-Backend/migrations/019_admin_rbac_and_security_tables.sql`: lines 105–126
  - `Resume_Pro-Backend/migrations/025_manual_payments_and_approvals.sql`: lines 52–55
  - `Resume_Pro-Backend/scripts/productionMigrationGapAudit.sql`: lines 452–453
  - `Resume_Pro-Backend/scripts/verifyMigrations022_028.sql`: lines 147–166
- **F-09 (Migration 028 OTP purpose isolation):**
  - `Resume_Pro-Backend/migrations/028_otp_purpose_isolation.sql`: lines 49–101
  - `Resume_Pro-Backend/services/otpTokens.service.js`: lines 5–25, 195–210
  - `Resume_Pro-Backend/scripts/verifyMigrations022_028.sql`: lines 168–198
- **F-10 (`get_user_by_email` checks):**
  - `Resume_Pro-Backend/migrations/021_secure_get_user_by_email_rpc.sql`: lines 33–77
  - `Resume_Pro-Backend/scripts/preflightVerifySupabase.sql`: lines 118–132
  - `Resume_Pro-Backend/scripts/preflightProduction022_026.sql`: lines 206–253
- **F-11 (Owner bootstrap pre-027):**
  - `Resume_Pro-Backend/migrations/027_owner_bootstrap_verification.sql`: lines 1–29

---

## 4. SQL Correctness Issues

1. **Silent `regclass::text` mismatch (`verifyMigrations022_028.sql:60-67`):**
   - `c.conrelid::regclass::text IN ('public.resume_usage', ...)` never matches when `public` is in `search_path`, because `regclass::text` strips `public.` and returns `'resume_usage'`.
2. **PostgreSQL 16 compatibility:**
   - All `query_to_xml(...)` + `xmltable(...)`, `pg_get_constraintdef`, `pg_get_functiondef`, `pg_get_function_identity_arguments`, `oidvectortypes`, `aclexplode`, `has_function_privilege`, `has_table_privilege`, and `COUNT(*) FILTER (...)` constructs used across the scripts are valid in PostgreSQL 16.
   - `preflightVerifySupabase.sql:100` uses `information_schema.routines`, which does not include argument types and therefore collapses overloaded functions; `pg_proc` + `pg_get_function_identity_arguments(p.oid)` (as used in `productionMigrationGapAudit.sql` and `preflightProduction022_026.sql`) is preferred.

---

## 5. Missing Dependency Guards

1. **Unguarded post-migration scripts:** `postMigrationVerify022_026.sql`, `postMigrationVerify022_027.sql`, `postMigrationVerify027.sql`, and `verifyMigrations022_028.sql` fail immediately with `42P01` if run before all target tables exist.
2. **`productionMigrationGapAudit.sql` Section 9 (`storage.buckets`):** Guards table existence (`pg_tables`), but does not check `information_schema.columns` for `id` before executing `WHERE b.id IN (...)` inside `query_to_xml`.
3. **`preflightProduction022_026.sql` Section 4B (`storage.objects`):** Guards `storage.objects`, `bucket_id`, and `metadata` existence (fixing the earlier dynamic SQL gap), but `(metadata->>'size')::bigint` is not guarded against non-integer `metadata->>'size'` strings (e.g., `CASE WHEN (metadata->>'size') ~ '^[0-9]+$' THEN (metadata->>'size')::bigint ELSE 0 END`).

---

## 6. Security Risks

1. **PII exposure in verification outputs:** `postMigrationVerify022_027.sql`, `postMigrationVerify027.sql`, and `verifyMigrations022_028.sql` output raw `users.id` and `users.email` and embed a personal email address in source-controlled SQL.
2. **Private storage bucket exposure risk (`026`):** `career-documents` and `payment-proofs` are `public = false`, but `026` does not assert `storage.objects` RLS is enabled or audit existing `storage.objects` policies. Any pre-existing broad `SELECT` policy on `storage.objects` in production would expose private documents or payment proofs.
3. **Migration `017` table privilege & trigger gap:** `professional_domains`, `professional_roles`, and `role_skill_mappings` rely on RLS policies using `auth.jwt() ->> 'role' = 'service_role'` without `REVOKE ALL FROM PUBLIC, anon, authenticated` (unlike `019`, `024`, `025`, `026`) and lack `updated_at` triggers.
4. **Entitlement inconsistency (`016` vs `025`):** If a payment is settled/approved via `025` (`entitlement_tier = 'PRO'`) and later refunded via `016` (`record_payment_refund`), the check `u.entitlement_tier = v_payment.plan_id` (`'PRO' = 'PRO_MONTHLY'`) fails to match, leaving the refunded user with active `PRO` access. Additionally, `025` does not preserve `'FOUNDER'` (`is_founder_lifetime = true`).

---

## 7. Required Corrections

1. **Replace `regclass::text` in `verifyMigrations022_028.sql:60-67`** with an explicit `pg_class` + `pg_namespace` join (`cn.nspname = 'public' AND cls.relname IN (...)`).
2. **Remove raw `u.id`, `u.email`, and hardcoded personal email literals** from `postMigrationVerify022_027.sql`, `postMigrationVerify027.sql`, and `verifyMigrations022_028.sql`; replace with non-PII aggregate/boolean checks.
3. **Guard all direct table queries** in `postMigrationVerify022_026.sql`, `postMigrationVerify022_027.sql`, `postMigrationVerify027.sql`, and `verifyMigrations022_028.sql` using `to_regclass` / `pg_tables` + `information_schema.columns` + `query_to_xml`.
4. **Add `storage.objects` RLS (`relrowsecurity`, `relforcerowsecurity`) and permissive-policy checks** to the storage verification sections.
5. **Harden `productionMigrationGapAudit.sql` Section 9** (`storage.buckets.id` column guard) and **`preflightProduction022_026.sql` Section 4B** (`~ '^[0-9]+$'` guard on `metadata->>'size'`).
6. **Expand trigger & privilege checks** to include `tgenabled <> 'D'` and `tgtype` on immutable audit tables (`019`, `025`), `017` tables in privilege/trigger audits, `028` function body verification (`evt.purpose = p_token_type`), and `016`/`025` entitlement consistency checks.

---

## 8. Production Verification Queries That Need to Be Prepared

The following read-only, PG16-compatible, PII-free queries should be executed manually in Supabase SQL Editor (after reviewing and without modifying the database):

### Q1. Corrected Migration 024–026 Constraint Check (Fixes F-02)
```sql
SELECT
  cn.nspname || '.' || cls.relname AS table_name,
  c.conname AS constraint_name,
  c.contype AS constraint_type,
  pg_get_constraintdef(c.oid) AS definition
FROM pg_constraint c
JOIN pg_class cls ON cls.oid = c.conrelid
JOIN pg_namespace cn ON cn.oid = cls.relnamespace
WHERE cn.nspname = 'public'
  AND (
    c.conname IN (
      'career_profiles_onboarding_status_check',
      'career_profiles_recommended_level_check',
      'resumes_resume_level_check',
      'resumes_resume_format_check',
      'email_verification_tokens_purpose_check'
    )
    OR cls.relname IN (
      'resume_usage',
      'subscription_plans',
      'user_subscriptions',
      'payment_requests',
      'payment_approvals',
      'notifications'
    )
  )
ORDER BY table_name, constraint_name;
```

### Q2. Storage `storage.objects` RLS & Safe Bucket Object Metrics (Fixes F-05, F-06)
```sql
SELECT
  n.nspname AS schema_name,
  c.relname AS table_name,
  c.relrowsecurity AS rls_enabled,
  c.relforcerowsecurity AS rls_forced
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'storage'
  AND c.relname IN ('buckets', 'objects')
ORDER BY c.relname;

SELECT
  policyname,
  permissive,
  roles,
  cmd,
  qual,
  with_check
FROM pg_policies
WHERE schemaname = 'storage'
  AND tablename = 'objects'
ORDER BY policyname;
```

### Q3. Audit Immutability Trigger State & Migration 028 / 021 Function Verification (Fixes F-08, F-09, F-10)
```sql
SELECT
  c.relname AS table_name,
  t.tgname AS trigger_name,
  t.tgenabled AS trigger_enabled_mode,
  (t.tgtype & 2) <> 0 AS is_before_trigger,
  (t.tgtype & 8) <> 0 AS fires_on_delete,
  (t.tgtype & 16) <> 0 AS fires_on_update,
  p.proname AS trigger_function
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_proc p ON p.oid = t.tgfoid
WHERE n.nspname = 'public'
  AND NOT t.tgisinternal
  AND c.relname IN ('data_change_history', 'security_audit_logs', 'payment_approvals')
ORDER BY c.relname, t.tgname;

SELECT
  p.proname,
  pg_get_function_identity_arguments(p.oid) AS identity_args,
  p.prosecdef AS is_security_definer,
  p.proconfig,
  (pg_get_functiondef(p.oid) ILIKE '%evt.purpose = p_token_type%') AS has_028_purpose_isolation,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_can_exec,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_can_exec,
  has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_can_exec
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN ('increment_otp_attempt_atomic', 'get_user_by_email', 'bootstrap_initial_super_admin')
ORDER BY p.proname, identity_args;
```

### Q4. Guarded, PII-Free Entitlement Consistency & Pre-027 / Post-027 Readiness (Fixes F-01, F-03, F-04, F-11)
```sql
WITH prereqs AS (
  SELECT
    (to_regclass('public.users') IS NOT NULL) AS has_users,
    (to_regclass('public.admin_roles') IS NOT NULL) AS has_admin_roles,
    (to_regclass('public.admin_profiles') IS NOT NULL) AS has_admin_profiles,
    (to_regprocedure('public.bootstrap_initial_super_admin(text)') IS NOT NULL) AS has_bootstrap_fn
)
SELECT
  p.has_users,
  p.has_admin_roles,
  p.has_admin_profiles,
  p.has_bootstrap_fn,
  CASE
    WHEN p.has_admin_roles AND p.has_admin_profiles THEN (
      SELECT (xpath('/table/row/cnt/text()', query_to_xml(
        'SELECT count(*) AS cnt FROM public.admin_profiles ap JOIN public.admin_roles ar ON ar.id = ap.admin_role_id WHERE ar.slug = ''super_admin'' AND ap.is_active = true',
        false, false, ''
      )))[1]::text::bigint
    )
    ELSE NULL
  END AS active_super_admin_count
FROM prereqs p;

-- Guarded entitlement drift check (013/016 vs 025) - zero PII
WITH cols AS (
  SELECT
    (to_regclass('public.users') IS NOT NULL) AS has_users,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='entitlement_tier') AS has_ent,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='is_founder_lifetime') AS has_founder
)
SELECT x.plan, x.entitlement_tier, x.subscription_status, x.is_founder_lifetime, x.user_count
FROM cols c
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING CASE
    WHEN c.has_users AND c.has_ent AND c.has_founder THEN query_to_xml(
      'SELECT plan::text, entitlement_tier::text, subscription_status::text, is_founder_lifetime, count(*)::bigint AS user_count FROM public.users GROUP BY 1, 2, 3, 4 ORDER BY 5 DESC',
      false, false, ''
    )
    ELSE NULL::xml
  END
  COLUMNS
    plan TEXT PATH 'plan',
    entitlement_tier TEXT PATH 'entitlement_tier',
    subscription_status TEXT PATH 'subscription_status',
    is_founder_lifetime BOOLEAN PATH 'is_founder_lifetime',
    user_count BIGINT PATH 'user_count'
) x
WHERE c.has_users AND c.has_ent AND c.has_founder;
```

---

## 9. Items That Cannot Be Confirmed Without Live Database Execution

1. Which migrations (`001`–`028`) have actually been applied in production (`supabase_migrations.schema_migrations` state vs actual schema objects).
2. Whether production `public.users`, `public.payments`, `public.document_versions`, and `public.resume_versions` contain legacy/duplicate rows that would block unique indexes or CHECK constraints.
3. Exact live `storage.objects` RLS status and any pre-existing dashboard-created policies on `storage.objects` or `storage.buckets`.
4. Whether `public.get_user_by_email(text)` and `public.increment_otp_attempt_atomic(text, uuid, integer)` in production match migrations `021` and `028` rather than older `001`/`013` definitions.
5. Whether `admin_profiles` currently has 0 active `super_admin` rows (prerequisite for `027`) or already has an active `super_admin` with `mfa_enabled = true`.
6. Actual row counts in seeded taxonomy/assessment tables (`011`, `018`, `019`, `024`) and `resume_usage` backfill parity.

---

## Final Decision

**NOT READY — BLOCKERS REMAIN**

Existing scripts `postMigrationVerify022_027.sql`, `postMigrationVerify027.sql`, and `verifyMigrations022_028.sql` contain PII-exposing queries, unguarded table references that abort on missing objects, and a `regclass::text` bug in `verifyMigrations022_028.sql` that silently hides 024–026 constraints. Do **not** run those unpatched scripts as-is against production; use `productionMigrationGapAudit.sql`, `preflightProduction022_026.sql`, and the corrected read-only queries in Section 8 once authorized.
