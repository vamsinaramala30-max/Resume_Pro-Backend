# Resume PRO — Stage 0B.1: Critical Findings Validation & Corrective Engineering Plan

**Phase:** Planning and Verification Only (no implementation, no database connection, no SQL execution, no edits to application code, migrations, existing SQL scripts, or CI workflows).  
**Input Report:** `Resume_Pro-Backend/scripts/stage_0b_direct_sql_audit_report.md`  
**Pre-existing Git Working Tree:** Preserved untouched.

---

## 1. Independent Validation Summary (Areas A–E)

### A. PII and Sensitive-Data Exposure
- **Confirmed:** Three verification scripts (`postMigrationVerify022_027.sql:58-63`, `postMigrationVerify027.sql:12-26`, `verifyMigrations022_028.sql:241-253`) select raw `u.id` (UUID) and `u.email` (PII) and embed a hardcoded personal email literal (`'vamsinaramala30@gmail.com'`).
- **Diagnostic-preserving replacement:** Replace raw user row projections with non-PII boolean/aggregate checks:
  - `active_super_admin_count` (from `admin_profiles` + `admin_roles`),
  - `mfa_enabled_super_admin_count`,
  - `verified_admin_user_count` (`role = 'admin' AND email_verified = true AND account_status = 'active'`),
  - Without returning `u.id`, `u.email`, or hardcoding personal emails in general verification scripts.

### B. SQL Correctness & Missing-Object Handling
- **Confirmed (`regclass::text` bug):** In PostgreSQL 16 (with default `search_path = "$user", public`), `'public.resume_usage'::regclass::text` evaluates to `'resume_usage'`, not `'public.resume_usage'`. Therefore `verifyMigrations022_028.sql:60-67` silently returns **0 constraints** for all six 024–026 tables, even when constraints exist.
- **Confirmed (unguarded queries):** `postMigrationVerify022_026.sql`, `postMigrationVerify022_027.sql`, `postMigrationVerify027.sql`, and `verifyMigrations022_028.sql` execute direct `SELECT ... FROM` on application/storage tables without `to_regclass` / `pg_tables` + `information_schema.columns` guards, causing immediate `42P01` failures if any table is missing.
- **Confirmed (dynamic SQL guard gaps):**
  - `productionMigrationGapAudit.sql:615-642` (Section 9) checks `storage.buckets` table existence but not `storage.buckets.id` column existence before `WHERE b.id IN (...)`.
  - `preflightProduction022_026.sql:1075-1129` (Section 4B) guards `storage.objects`, `bucket_id`, and `metadata`, but casts `(metadata->>'size')::bigint` without a regex guard (`~ '^[0-9]+$'`) for malformed metadata.
  - `preflightVerifySupabase.sql:100` uses `information_schema.routines` instead of `pg_proc` + `pg_get_function_identity_arguments(p.oid)`, which cannot distinguish overloaded functions.

### C. Entitlement Consistency (Migrations 016 vs 025 & App Callers)
- **Confirmed Defect:**
  - **Migration `013` (`users_entitlement_tier_check`):** Allows `('FREE', 'PRO', 'PRO_MONTHLY', 'PRO_YEARLY', 'FOUNDER')`.
  - **Migration `016` (`activate_verified_order` & `record_payment_refund`):**
    - `activate_verified_order` (`016:162`) sets `plan = 'PRO'`, `entitlement_tier = p_plan_id` (`'PRO_MONTHLY'` or `'PRO_YEARLY'`), and extends `v_start := GREATEST(COALESCE(v_user.subscription_end_date, NOW()), NOW())`.
    - `record_payment_refund` (`016:272`) only downgrades `public.users` to `'FREE'` if `u.entitlement_tier = v_payment.plan_id`.
  - **Migration `025` (`approve_payment_request`):**
    - `025:179` sets `entitlement_tier = CASE WHEN v_plan.db_plan = 'FREE' THEN 'FREE' ELSE 'PRO' END` (`'PRO'` instead of `v_req.plan_id`), overwrites `subscription_start_date = NOW()` / `subscription_end_date = NOW() + duration_days` (truncating remaining paid days on renewal/upgrade), and does not protect `is_founder_lifetime = true` (`'FOUNDER'`).
  - **Backend callers:** `utils/premium.js:46-54` (`getEntitlementTier`) accepts `PRO_MONTHLY`, `PRO_YEARLY`, `PRO`, `TEAM`, and `FOUNDER`, prioritizing `isFounderUser(user)` (`FOUNDER`). `routes/` and `services/` currently have **zero** active callers to `approve_payment_request` / `payment_requests` (025 is pre-wired DB infrastructure).
  - **Frontend callers:** `Resume_Pro_Frontend/src/pages/Plans.jsx:112,185,274-276` explicitly checks `currentTier === 'PRO_YEARLY'` to mark Yearly as `Active Plan` and prevent duplicate purchase. If `025` approves a `PRO_YEARLY` request and sets `entitlement_tier = 'PRO'`, the UI mistakenly treats the user as not on `PRO_YEARLY` and still offers `"Upgrade to Yearly"`.
- **Canonical Entitlement Model:**
  - `users.plan`: `'FREE' | 'PRO' | 'TEAM'` (coarse tier).
  - `users.entitlement_tier`: `'FOUNDER'` when `is_founder_lifetime = true`; otherwise the specific plan ID (`'PRO_MONTHLY'`, `'PRO_YEARLY'`, `'FREE'`), with `'PRO'` retained only as a legacy read-fallback for pre-016 rows.
  - `approve_payment_request` should align with `016`: preserve `'FOUNDER'` if `is_founder_lifetime = true`, otherwise set `entitlement_tier = v_req.plan_id` (and extend `starts_at` / `expires_at` from `GREATEST(COALESCE(subscription_end_date, NOW()), NOW())` when renewing/upgrading).

### D. Storage Security (Migration 026 & `storage.objects`)
- **Confirmed Gap:**
  - `026_notifications_and_storage_buckets.sql:34-48` provisions `avatars` (`public = true`, 2 MB), `career-documents` (`public = false`, 10 MB), and `payment-proofs` (`public = false`, 5 MB), **with zero `storage.objects` RLS policies**.
  - Backend access in `routes/storage.js` (`avatars`) and `services/careerDocument.service.js` (`career-documents`) uses `supabaseAdmin` (`service_role`, which bypasses RLS). `payment-proofs` has no backend upload/download route yet.
  - While Supabase enables RLS on `storage.objects` by default (meaning no policy = deny `anon`/`authenticated`), **none of the 7 verification scripts check `pg_class.relrowsecurity` / `relforcerowsecurity` on `storage.objects`**, nor do they flag permissive `anon`/`authenticated` policies on private buckets (`career-documents`, `payment-proofs`).
  - If `storage.objects` RLS were disabled or had a broad `SELECT` policy in production, private career documents and payment proofs would be exposed via Supabase Storage REST APIs.

### E. Security and Verification Completeness (017, 019, 021, 027, 028)
- **Migration `017`:** `professional_domains`, `professional_roles`, and `role_skill_mappings` all define `updated_at` (`017:28,40,56`) but have **no `update_*_updated_at` triggers** and **no `REVOKE ALL FROM PUBLIC, anon, authenticated`** (unlike `019`, `024`, `025`, `026`). `productionMigrationGapAudit.sql` Sections 7 and 8C omit `017` tables (and 8C also omits `payment_webhook_events`, `security_audit_logs`, `payment_refunds`).
- **Migration `019` & `025` Immutability:** `trg_data_change_history_immutable`, `trg_security_audit_logs_immutable`, and `trg_payment_approvals_immutable` exist in migrations, but verification scripts only check trigger name/function and omit `t.tgenabled <> 'D'` and `tgtype` (`BEFORE UPDATE OR DELETE`).
- **Migration `021` (`get_user_by_email(text)`):** `021` hardens it to `SECURITY INVOKER`, `SET search_path = public, pg_temp`, `NULL`-redacted hashes, and `REVOKE ALL ... FROM PUBLIC, anon, authenticated, service_role`. `preflightVerifySupabase.sql:118-132` omits signature filtering (`text`) and `aclexplode`; `preflightProduction022_026.sql:206-253` (`SEC_INVOKER_CHECK`) omits `REVOKE` verification.
- **Migration `028` (OTP Purpose Isolation):** `028` adds `email_verification_tokens.purpose`, CHECK constraint, composite index, and updates `increment_otp_attempt_atomic(text, uuid, integer)` to filter `evt.purpose = p_token_type`. `verifyMigrations022_028.sql:168-198` only checks signature/grants/config (identical between `013` and `028`) and does not inspect `pg_get_functiondef(p.oid)` for `evt.purpose = p_token_type`.
- **Migration `027` (Owner Bootstrap Prerequisites):** Requires `001`–`026` applied, `super_admin` role seeded, owner user registered with `email_verified = true`, and `0` active `super_admin` rows in `admin_profiles`. No PII-free pre-027 verification query exists in the current scripts.

---

## 2. Classified Findings Register

| ID | Severity | Status | File & Line Refs | Technical Problem | Root Cause | Affected Components | Recommended Correction | Dependencies | Regression Risks | Required Verification Tests |
|---|---|---|---|---|---|---|---|---|---|---|
| **F-01** | **HIGH** | **Confirmed** | `postMigrationVerify022_027.sql:58-63`, `postMigrationVerify027.sql:12-26`, `verifyMigrations022_028.sql:241-253` | Exposes raw `u.id` and `u.email` (PII) and hardcodes personal email `'vamsinaramala30@gmail.com'`. | Copy-pasted owner email filter from manual `027` script into reusable verification scripts. | Verification scripts only | Replace with PII-free aggregate/boolean checks (`active_super_admin_count`, `mfa_enabled_count`, `verified_admin_count`). | None | Low (read-only output shape change) | Static grep for `email` / personal literals; PG16 syntax check. |
| **F-02** | **HIGH** | **Confirmed** | `verifyMigrations022_028.sql:60-67` | `c.conrelid::regclass::text IN ('public.resume_usage', ...)` always evaluates FALSE. | `regclass::text` omits `public.` when `public` is in `search_path`. | `verifyMigrations022_028.sql` | Join `pg_class` + `pg_namespace` (`cn.nspname = 'public' AND cls.relname IN (...)`). | None | None | Run against test PG16 DB with `024`–`026` applied; assert >0 constraints returned. |
| **F-03** | **HIGH** | **Confirmed** | `postMigrationVerify022_026.sql:58-65,95-98`, `postMigrationVerify022_027.sql:32-34,52-63`, `postMigrationVerify027.sql:12-26,36-42`, `verifyMigrations022_028.sql:201-229,241-253` | Direct `SELECT ... FROM` fails with `42P01` when target tables are missing. | Scripts assume all migrations already ran instead of guarding object existence. | 4 post-migration verification scripts | Wrap table reads in `to_regclass` / `pg_tables` + `information_schema.columns` + `query_to_xml` guards. | None | Low (column types in `xmltable` must match) | Run scripts on empty/partial PG16 schema; assert 0 SQL errors. |
| **F-04** | **CRITICAL** | **Confirmed** | `016:162,272`, `025:176-186`, `Plans.jsx:185,274-276`, `utils/premium.js:46-54` | `025` sets `entitlement_tier = 'PRO'` instead of `v_req.plan_id` (`PRO_MONTHLY`/`PRO_YEARLY`), overwrites `subscription_end_date` from `NOW()`, and ignores `is_founder_lifetime`. | `025` was authored without aligning to `016` refund/plan-tier contract and `Plans.jsx` `PRO_YEARLY` check. | Migration `025` (additive forward-fix `029+`), `016` refund interoperability, `Plans.jsx` UI state | Create additive migration (`029+`) updating `approve_payment_request` to preserve `FOUNDER`, set `entitlement_tier = v_req.plan_id`, and extend `GREATEST(COALESCE(subscription_end_date, NOW()), NOW())`; add verification query for drift. | `013`, `016`, `024`, `025` | Medium (must not break `025` tests or `PRO` fallback) | Unit/DB tests for `approve_payment_request` + `record_payment_refund` + `FOUNDER` preservation + `Plans.jsx`. |
| **F-05** | **HIGH** | **Confirmed** | `026:34-48`, `preflightProduction022_026.sql:1131-1139`, `verifyMigrations022_028.sql:231-239`, `productionMigrationGapAudit.sql:644-650` | `026` creates no `storage.objects` policies; scripts do not check `storage.objects.relrowsecurity` / `relforcerowsecurity`. | `026` relied on Supabase default `storage.objects` RLS without asserting it in SQL or verification. | Storage buckets (`avatars`, `career-documents`, `payment-proofs`), verification scripts | Add `pg_class` RLS check for `storage.objects` and explicit private-bucket policy audit to verification scripts; if prod lacks `storage.objects` RLS, remediate via Supabase Dashboard / migration. | `storage` schema | Low (read-only audit); High if prod RLS disabled | Verify `storage.objects` `relrowsecurity = true` and zero permissive `anon`/`authenticated` policies on private buckets. |
| **F-06** | **MEDIUM** | **Confirmed** | `productionMigrationGapAudit.sql:615-642`, `preflightProduction022_026.sql:1075-1129` | `productionMigrationGapAudit.sql` Sec 9 omits `storage.buckets.id` column guard; `preflightProduction022_026.sql` Sec 4B casts `(metadata->>'size')::bigint` without numeric guard. | Incomplete column/data-format guards in dynamic `query_to_xml` SQL. | `productionMigrationGapAudit.sql`, `preflightProduction022_026.sql` | Add `has_id` column check in Sec 9; use `CASE WHEN (metadata->>'size') ~ '^[0-9]+$' THEN (metadata->>'size')::bigint ELSE 0 END` in Sec 4B. | None | None | Test with missing `id` column and non-numeric `metadata->>'size'`. |
| **F-07** | **MEDIUM** | **Confirmed** | `017:22-65,67-106`, `productionMigrationGapAudit.sql:432-466,586-610` | `017` tables lack `updated_at` triggers and `REVOKE ALL`; audit script omits `017` (and `013`/`016`) tables from trigger/grant checks. | `017` omitted trigger/revoke blocks present in `019`/`024`–`026`. | `professional_domains`, `professional_roles`, `role_skill_mappings`, audit script | Add `017` tables to audit script Sec 7 & 8C; plan additive forward-fix migration (`029+`) for `REVOKE ALL` and `updated_at` triggers on `017` tables. | `017`, `006`/`022` (`update_updated_at_column`) | Low (backend uses `service_role`) | Verify `anon`/`authenticated` have no table grants and `updated_at` updates on `UPDATE`. |
| **F-08** | **MEDIUM** | **Confirmed** | `019:105-126`, `025:52-55`, `productionMigrationGapAudit.sql:452-453`, `verifyMigrations022_028.sql:147-166` | Immutability trigger checks do not verify `t.tgenabled <> 'D'` or `tgtype` (`BEFORE UPDATE OR DELETE`). | Scripts only joined `pg_trigger` by name without inspecting flags. | Audit/verification scripts | Add `t.tgenabled`, `(t.tgtype & 2) <> 0`, `(t.tgtype & 8) <> 0`, `(t.tgtype & 16) <> 0` to trigger verification queries. | None | None | Verify against `019`/`025` triggers in test PG16 DB. |
| **F-09** | **MEDIUM** | **Confirmed** | `028:49-101`, `verifyMigrations022_028.sql:168-198` | `028` and `013` share identical signature/config/grants for `increment_otp_attempt_atomic`; `verifyMigrations022_028.sql` cannot tell if `028` is actually applied. | Metadata-only `pg_proc` check does not inspect function body. | `verifyMigrations022_028.sql` | Add `(pg_get_functiondef(p.oid) ILIKE '%evt.purpose = p_token_type%')` check. | `013`, `028` | None | Assert `false` on `013`-only DB and `true` after `028`. |
| **F-10** | **MEDIUM** | **Confirmed** | `021:33-77`, `preflightVerifySupabase.sql:118-132`, `preflightProduction022_026.sql:206-253` | `preflightVerifySupabase.sql` omits signature/ACL check; `preflightProduction022_026.sql` `SEC_INVOKER_CHECK` omits `REVOKE` & redaction check. | Simplified checks in preflight scripts. | `preflightVerifySupabase.sql`, `preflightProduction022_026.sql` | Filter `oidvectortypes(p.proargtypes) = 'text'` and check `has_function_privilege` for `anon`/`authenticated`/`service_role` + `aclexplode` for `PUBLIC`. | `021` | None | Verify against `001` vs `008` vs `021` definitions. |
| **F-11** | **LOW** | **Confirmed** | `027:1-29` | No standalone PII-free **pre-027** prerequisite check exists. | `postMigrationVerify027.sql` only covers post-bootstrap state. | `027` operational runbook | Add PII-free pre-027 check verifying `users`, `admin_roles`, `admin_profiles`, `bootstrap_initial_super_admin`, and `active_super_admin_count = 0`. | `019`, `022`, `027` | None | Run pre-027 query on DB before and after `027`. |

---

## 3. Corrective Implementation Plan (Phased)

### Phase A: Verification SQL Safety and Correctness
- **Goal:** Eliminate PII exposure, fix `regclass::text` bug, and ensure zero `42P01` failures on partial schemas.
- **Files to Change (when authorized):**
  - `Resume_Pro-Backend/scripts/verifyMigrations022_028.sql`
  - `Resume_Pro-Backend/scripts/postMigrationVerify022_026.sql`
  - `Resume_Pro-Backend/scripts/postMigrationVerify022_027.sql`
  - `Resume_Pro-Backend/scripts/postMigrationVerify027.sql`
  - `Resume_Pro-Backend/scripts/preflightVerifySupabase.sql`
  - `Resume_Pro-Backend/scripts/productionMigrationGapAudit.sql`
  - `Resume_Pro-Backend/scripts/preflightProduction022_026.sql`
- **Required Tests:**
  - Execute all scripts against an empty PG16 database and a partially migrated PG16 database (assert 0 SQL errors).
  - Execute against a fully migrated (`001`–`028`) PG16 database (assert all expected constraints/indexes/functions/triggers report `PASS`/`VERIFIED`).
  - Automated static check confirming no raw `u.email`, `u.id`, or personal email literals in verification `SELECT` lists.

### Phase B: Entitlement Consistency (016 vs 025)
- **Goal:** Align `approve_payment_request` with `activate_verified_order` (`016`), `record_payment_refund` (`016`), and `Plans.jsx` (`PRO_YEARLY` / `FOUNDER`).
- **Files to Change (when authorized):**
  - New additive migration: `Resume_Pro-Backend/migrations/029_align_manual_payment_entitlements.sql` (do not edit `025` retroactively if already applied/tracked; use `CREATE OR REPLACE FUNCTION public.approve_payment_request(...)`).
  - Verification script update in `Resume_Pro-Backend/scripts/verifyMigrations022_028.sql` (or `029` verify script) to check `entitlement_tier` drift.
- **Required Tests:**
  - DB test: approve `PRO_MONTHLY` and `PRO_YEARLY` via `approve_payment_request` -> verify `users.entitlement_tier` equals `'PRO_MONTHLY'` / `'PRO_YEARLY'`, active paid `subscription_end_date` is extended rather than truncated, and `FOUNDER` (`is_founder_lifetime = true`) retains `'FOUNDER'`.
  - DB test: run `record_payment_refund` after `approve_payment_request` -> verify full refund downgrades `users.entitlement_tier` to `'FREE'`.
  - Existing backend tests (`tests/phase2_security.test.js`, `tests/phase6.test.js`) + new test case for `025`/`029` + `016` interoperability.

### Phase C: Storage Security (026 & `storage.objects`)
- **Goal:** Verify `storage.objects` RLS is enabled and zero permissive policies expose `career-documents` or `payment-proofs`.
- **Files to Change (when authorized):**
  - Verification scripts: `preflightProduction022_026.sql`, `verifyMigrations022_028.sql`, `productionMigrationGapAudit.sql` (add `storage.objects` `relrowsecurity` / `relforcerowsecurity` check).
  - If live preflight shows `storage.objects` RLS disabled or overly broad policies: remediate in Supabase Storage Policies / additive migration before enabling `payment-proofs` uploads.
- **Required Tests:**
  - Live preflight query output confirming `storage.objects.relrowsecurity = true` and no `anon`/`authenticated` `SELECT` policies on `career-documents` or `payment-proofs`.

### Phase D: Database Security and Trigger Corrections (017, 019, 027)
- **Goal:** Close `017` `REVOKE ALL` & `updated_at` trigger gaps, strengthen `019`/`025` immutability verification, and add PII-free pre-027 checks.
- **Files to Change (when authorized):**
  - New additive migration: `Resume_Pro-Backend/migrations/030_harden_017_taxonomy_grants_and_triggers.sql` (`REVOKE ALL ON professional_domains, professional_roles, role_skill_mappings FROM PUBLIC, anon, authenticated` + `update_*_updated_at` triggers).
  - Verification scripts: `productionMigrationGapAudit.sql` (Sections 7, 8C), `verifyMigrations022_028.sql` (Section 6), and pre-027 readiness query.
- **Required Tests:**
  - Assert `anon`/`authenticated` have zero table privileges on `017` tables.
  - Assert `UPDATE` on `017` tables refreshes `updated_at`.
  - Assert `tgenabled <> 'D'` and `BEFORE UPDATE OR DELETE` on `data_change_history`, `security_audit_logs`, and `payment_approvals`.

### Phase E: OTP and RPC Compatibility (021, 028)
- **Goal:** Ensure verification scripts distinguish `028` from `013` and `021` from `001`/`008`.
- **Files to Change (when authorized):**
  - `Resume_Pro-Backend/scripts/verifyMigrations022_028.sql` (check `pg_get_functiondef` for `evt.purpose = p_token_type`).
  - `Resume_Pro-Backend/scripts/preflightVerifySupabase.sql` & `preflightProduction022_026.sql` (check `get_user_by_email(text)` signature, `aclexplode`, `has_function_privilege`).
- **Required Tests:**
  - Existing `tests/stage1_fixes.test.js` and `tests/phase_e1_p0_fixes.test.js` + PG16 verification query check.

### Phase F: CI and Regression Verification
- **Goal:** Integrate syntax/guard/PII checks for `scripts/*.sql` into CI without breaking existing suites.
- **Files to Change (when authorized):**
  - Backend test suite (e.g., new `tests/sql_verification_scripts.test.js`) and CI workflow (when authorized).
- **Required Tests:**
  - Run full backend test suite (`npm test`) and PG16 migration + verification script smoke run in CI.

---

## 4. Unresolved Questions & Live Verification Dependencies

1. Which of migrations `001`–`028` are already applied in the target production Supabase database?
2. Does production `storage.objects` currently have RLS enabled (`relrowsecurity = true`) and any custom dashboard-created policies?
3. Are there any existing `public.users` rows in production with `entitlement_tier = 'PRO'` (from `013` backfill) vs `'PRO_MONTHLY'`/`'PRO_YEARLY'` (from `016`), or any `user_subscriptions` / `payment_requests` rows already created?
4. Has owner bootstrap (`027`) already been executed in production, or is `active_super_admin_count` currently `0`?

---

## 5. Final Decision

1. **Confirmed Blockers:**
   - **F-01**: PII (`u.id`, `u.email`) and hardcoded personal email in `postMigrationVerify022_027.sql`, `postMigrationVerify027.sql`, and `verifyMigrations022_028.sql`.
   - **F-02**: `regclass::text` bug in `verifyMigrations022_028.sql:60-67` silently returning 0 rows for 024–026 constraints.
   - **F-03**: Unguarded direct table queries in 4 post-migration scripts that abort on missing tables.
   - **F-04**: Confirmed entitlement contract mismatch between `025` (`approve_payment_request`) and `016` (`activate_verified_order` / `record_payment_refund`) + `Plans.jsx` (`PRO_YEARLY`).
2. **Potential Blockers Requiring Live Verification:**
   - Production `storage.objects` RLS status and existing policies (**F-05**).
   - Actual applied migration state (`001`–`028`), duplicate version rows (`008`/`012`), and `027` pre-conditions (`active_super_admin_count = 0`).
3. **Recommended Correction Order:**
   - **Phase A** (fix verification SQL scripts first so live preflight is safe and accurate) → **Live Read-Only Preflight** → **Phase C** (confirm/remediate storage RLS if needed) → **Phase B & D** (additive migrations `029`/`030` for entitlement & `017` hardening) → **Phase E & F** (RPC/OTP checks & CI regression tests).
4. **Can Implementation Safely Begin?**
   - **Yes, for Phase A (verification SQL fixes) and additive forward-fix migrations/tests (Phases B, D, E, F)** once authorized—provided no existing migrations are modified and all live DB assumptions remain gated on Phase A preflight output.
5. **What Must Be Verified Before Production Deployment:**
   - Clean execution of corrected Phase A preflight (`productionMigrationGapAudit.sql` + `preflightProduction022_026.sql` + Q1–Q4) on production with zero PII exposed.
   - `storage.objects.relrowsecurity = true` and zero unauthorized policies on `career-documents` and `payment-proofs`.
   - `029` entitlement alignment and `016` refund interoperability passing DB + application tests.
   - `028` OTP purpose isolation (`evt.purpose = p_token_type`) and `021` `get_user_by_email(text)` lockdown verified in live schema.
   - `027` owner bootstrap prerequisites verified before running `027`, followed by immediate TOTP MFA enrollment.
