# Resume PRO — Stage 0B.2: Implementation Readiness & Architecture Review

**Phase:** Read-Only Architecture & Readiness Review (no database connection, no SQL execution, no code/migration/CI edits, no commits).  
**Reviewed Artifacts:**
1. `Resume_Pro-Backend/scripts/stage_0b_direct_sql_audit_report.md`
2. `Resume_Pro-Backend/scripts/stage_0b1_corrective_engineering_plan.md`

---

## 1. Independent Review of All 11 Findings (F-01 through F-11)

| ID | Stage 0B.1 Status | Stage 0B.2 Verdict | Verification Notes |
|---|---|---|---|
| **F-01** | Confirmed (HIGH) | **Confirmed** | Verified raw `u.id`, `u.email`, and hardcoded `'vamsinaramala30@gmail.com'` in `postMigrationVerify022_027.sql:58-63`, `postMigrationVerify027.sql:12-26`, and `verifyMigrations022_028.sql:241-253`. |
| **F-02** | Confirmed (HIGH) | **Confirmed** | Verified `c.conrelid::regclass::text IN ('public.resume_usage', ...)` in `verifyMigrations022_028.sql:60-67` silently returns 0 rows when `public` is in `search_path`. |
| **F-03** | Confirmed (HIGH) | **Confirmed** | Verified unguarded `SELECT ... FROM` in `postMigrationVerify022_026.sql`, `postMigrationVerify022_027.sql`, `postMigrationVerify027.sql`, and `verifyMigrations022_028.sql`. |
| **F-04** | Confirmed (CRITICAL) | **Confirmed & Expanded** | Verified against `routes/payment.js`, `utils/premium.js`, `016`, `024`, `025`, and `Plans.jsx`. In addition to `entitlement_tier = 'PRO'` breaking `Plans.jsx` (`PRO_YEARLY` check) and `016`'s `record_payment_refund`, `025` also truncates remaining paid days on renewal/upgrade and does not guard `is_founder_lifetime = true`. |
| **F-05** | Confirmed (HIGH) | **Confirmed** | Verified `026` creates buckets only (`avatars`, `career-documents`, `payment-proofs`), backend uses `supabaseAdmin` (`service_role`), and none of the 7 scripts check `storage.objects.relrowsecurity`. |
| **F-06** | Confirmed (MEDIUM) | **Confirmed** | Verified `productionMigrationGapAudit.sql` Sec 9 lacks `storage.buckets.id` column guard and `preflightProduction022_026.sql` Sec 4B lacks numeric regex guard on `(metadata->>'size')::bigint`. |
| **F-07** | Confirmed (MEDIUM) | **Confirmed** | Verified `017` tables have `updated_at` with no triggers and no `REVOKE ALL FROM PUBLIC, anon, authenticated`. |
| **F-08** | Confirmed (MEDIUM) | **Confirmed** | Verified `productionMigrationGapAudit.sql` Sec 7 and `verifyMigrations022_028.sql` Sec 6 omit `t.tgenabled <> 'D'` and `tgtype` (`BEFORE UPDATE OR DELETE`). |
| **F-09** | Confirmed (MEDIUM) | **Confirmed** | Verified `013` and `028` share identical `increment_otp_attempt_atomic` signature/config/grants; `verifyMigrations022_028.sql` must inspect `pg_get_functiondef(p.oid)` for `evt.purpose = p_token_type`. |
| **F-10** | Confirmed (MEDIUM) | **Confirmed** | Verified `preflightVerifySupabase.sql:118-132` and `preflightProduction022_026.sql:206-253` omit full `get_user_by_email(text)` `REVOKE`/overload checks. |
| **F-11** | Confirmed (LOW) | **Confirmed** | Verified no PII-free pre-027 prerequisite check exists. |

---

## 2. Corrective-Plan Weaknesses & Missing Considerations

1. **Legacy `'PRO'` Backfill Rows in Production (`013`):**
   - Migration `013:59-64` backfilled existing paid `PRO`/`TEAM` users with `entitlement_tier = 'PRO'`. Migration `029` must **not** break `utils/premium.js` reading `'PRO'` for legacy users; `utils/premium.js:46-54` already treats `'PRO'` as active premium. However, `016`'s `record_payment_refund` compares `u.entitlement_tier = v_payment.plan_id`, so new `025` approvals must write `v_req.plan_id` (`'PRO_MONTHLY'` / `'PRO_YEARLY'`).
2. **Existing `025` Rows (if `025` was already applied in any environment):**
   - If any `payment_requests` were already approved under `025`, those users have `entitlement_tier = 'PRO'` while `user_subscriptions.plan_id` holds `'PRO_MONTHLY'` or `'PRO_YEARLY'`. Migration `029` should include a safe, idempotent backfill updating `users.entitlement_tier = us.plan_id` for active `user_subscriptions` where `users.entitlement_tier = 'PRO'` and `is_founder_lifetime = false`.
3. **Sync Between `016` and `user_subscriptions` (`024`):**
   - `016` (`activate_verified_order`) updates `public.users` directly without inserting into `user_subscriptions` (`024`). `utils/premium.js` reads `public.users` as the runtime source of truth. This is compatible as long as `025`/`029` also updates `public.users` consistently.
4. **Deployment Order for `028` & `otpTokens.service.js`:**
   - Stage 0B.1 did not explicitly call out that deploying the uncommitted `services/otpTokens.service.js` before applying Migration `028` will immediately break OTP creation/verification (`column "purpose" does not exist` and `Invalid token type: emailLogin`). Added in Section 6 below.
5. **Migration `029` `approve_payment_request` vs `025` `user_subscriptions` Expiry:**
   - `029` should compute `v_starts_at := GREATEST(COALESCE(v_user.subscription_end_date, NOW()), NOW())` for `user_subscriptions.starts_at` / `users.subscription_end_date` extension (preserving remaining paid time), while keeping `users.subscription_start_date = COALESCE(v_user.subscription_start_date, NOW())` or `NOW()` when previously inactive.

---

## 3. Billing & Entitlement State-Transition Matrix

| Current User State | Operation / Flow | Target `users.plan` | Target `users.entitlement_tier` | Target `users.subscription_status` | Target `subscription_start_date` / `subscription_end_date` | Notes |
|---|---|---|---|---|---|---|
| `FREE` (`inactive`) | `016` `activate_verified_order` (`PRO_MONTHLY`) | `'PRO'` | `'PRO_MONTHLY'` | `'active'` | `NOW()` / `NOW() + 30d` | `cancel_at_period_end = false` |
| `PRO_MONTHLY` (`active`, `end > NOW()`) | `016` `activate_verified_order` (`PRO_YEARLY`) | `'PRO'` | `'PRO_YEARLY'` | `'active'` | `prev_end` / `prev_end + 365d` | Extends from `GREATEST(prev_end, NOW())` |
| `FREE` (`inactive`) | `029` `approve_payment_request` (`PRO_YEARLY`) | `'PRO'` | `'PRO_YEARLY'` | `'active'` | `NOW()` / `NOW() + 365d` | Fixes `025` `'PRO'` bug; inserts `user_subscriptions` |
| `PRO_MONTHLY` (`active`, `end > NOW()`) | `029` `approve_payment_request` (`PRO_YEARLY`) | `'PRO'` | `'PRO_YEARLY'` | `'active'` | `NOW()` / `prev_end + 365d` | Extends from `GREATEST(prev_end, NOW())` |
| `FOUNDER` (`is_founder_lifetime = true`) | `029` `approve_payment_request` (any plan) | `'PRO'` (unchanged) | `'FOUNDER'` (preserved) | `'active'` (preserved) | `NULL` (preserved) | Never downgrade/expire a Founder |
| `PRO_MONTHLY` / `PRO_YEARLY` (`active`) | `POST /api/payments/cancel` (`payment.js:765`) | `'PRO'` (unchanged) | unchanged | `'canceled'` | unchanged / unchanged | `cancel_at_period_end = true`; access valid until `end` |
| `PRO_MONTHLY` / `PRO_YEARLY` (`active` or `canceled`) | `016` `record_payment_refund` (partial) | unchanged | unchanged | unchanged | unchanged | Payment status becomes `'partially_refunded'` |
| `PRO_MONTHLY` / `PRO_YEARLY` (`active` or `canceled`) | `016` `record_payment_refund` (full, no other verified payment) | `'FREE'` | `'FREE'` | `'inactive'` | `NULL` / `NULL` | Requires `u.entitlement_tier = v_payment.plan_id` |
| `PRO_MONTHLY` / `PRO_YEARLY` (`active`, `end < NOW()`) | Natural expiration (read-time in `utils/premium.js`) | `'PRO'` (DB) / `'FREE'` (effective) | `'PRO_MONTHLY'` (DB) | `'active'` (DB) | `end < NOW()` | `isActivePremium()` returns `false` |

---

## 4. Storage Access-Control Matrix

| Bucket | `public` Flag | Max Size | Allowed MIME Types | Backend (`service_role` via `supabaseAdmin`) | `authenticated` Client (Direct Storage API) | `anon` Client (Direct Storage API) | Live Verification Requirement |
|---|---|---|---|---|---|---|---|
| `avatars` | `true` | 2 MB | `image/jpeg`, `image/png`, `image/webp` | Upload (`routes/storage.js`) + public URL generation | Public read via public URL; no direct `INSERT`/`UPDATE`/`DELETE` policies needed | Public read via public URL; no write policies | Verify `storage.buckets` settings + `storage.objects.relrowsecurity = true` |
| `career-documents` | `false` | 10 MB | `pdf`, `docx`, `txt`, `md`, `jpeg`, `png`, `webp` | Full CRUD via `careerDocument.service.js` (`service_role` bypasses RLS) | **DENY ALL** (no direct client access; all downloads/uploads go through backend) | **DENY ALL** | **CRITICAL:** Verify `relrowsecurity = true` and **0** permissive `SELECT`/`INSERT`/`UPDATE`/`DELETE` policies for `anon`/`authenticated` on `career-documents` |
| `payment-proofs` | `false` | 5 MB | `jpeg`, `png`, `webp`, `pdf` | Reserved for backend `service_role` upload/review (no active route yet) | **DENY ALL** | **DENY ALL** | **CRITICAL:** Verify `relrowsecurity = true` and **0** permissive policies for `anon`/`authenticated` on `payment-proofs` |

---

## 5. Proposed Migration Architecture (`029` & `030`)

### Migration `029_align_manual_payment_entitlements.sql`
- **Objective:** Fix `approve_payment_request` (`025`) to align with `016` and `Plans.jsx`, and backfill any `025`-approved users with `entitlement_tier = 'PRO'`.
- **Schema Changes:**
  - `CREATE OR REPLACE FUNCTION public.approve_payment_request(UUID, UUID, TEXT)` (`SECURITY DEFINER`, `SET search_path = public, pg_temp`):
    - Lock `public.users` row `FOR UPDATE`, check `is_founder_lifetime`.
    - Compute `v_expires_at := CASE WHEN v_plan.duration_days IS NOT NULL THEN GREATEST(COALESCE(v_user.subscription_end_date, v_starts_at), v_starts_at) + make_interval(days => v_plan.duration_days) ELSE NULL END`.
    - Set `entitlement_tier = CASE WHEN v_user.is_founder_lifetime THEN 'FOUNDER' WHEN v_plan.db_plan = 'FREE' THEN 'FREE' ELSE v_req.plan_id END`.
    - Preserve `subscription_end_date = NULL` if `v_user.is_founder_lifetime = true`.
  - Conditional `UPDATE public.users` backfill from active `user_subscriptions` where `entitlement_tier = 'PRO'` and `is_founder_lifetime = false`.
  - `REVOKE ALL ... FROM PUBLIC, anon, authenticated; GRANT EXECUTE ... TO service_role;`.
- **Dependencies:** Migrations `013`, `016`, `024`, `025`.
- **Transaction Safety & Idempotency:** Wrapped in `BEGIN; ... COMMIT;`; `CREATE OR REPLACE FUNCTION` and `UPDATE ... WHERE entitlement_tier = 'PRO'` are 100% idempotent.
- **Rollback Strategy:** Non-destructive forward-fix only (or restore `025` function body if required, though `025` body has the bug).
- **CI Test Requirements:** Test `approve_payment_request` for `PRO_MONTHLY`, `PRO_YEARLY`, renewal extension, `FOUNDER` preservation, and `016` `record_payment_refund` downgrade.

### Migration `030_harden_017_taxonomy_grants_and_triggers.sql`
- **Objective:** Close `017` least-privilege grant and `updated_at` trigger gaps.
- **Schema Changes:**
  - `REVOKE ALL ON public.professional_domains, public.professional_roles, public.role_skill_mappings FROM PUBLIC, anon, authenticated;` (guarded by `to_regclass`).
  - Attach `update_professional_domains_updated_at`, `update_professional_roles_updated_at`, `update_role_skill_mappings_updated_at` (`BEFORE UPDATE ... EXECUTE FUNCTION public.update_updated_at_column()`), guarded by `to_regclass`, `to_regprocedure('public.update_updated_at_column()')`, and `NOT EXISTS` in `pg_trigger`.
- **Dependencies:** Migrations `006`/`022` (`update_updated_at_column`) and `017`.
- **Transaction Safety & Idempotency:** Wrapped in `BEGIN; ... COMMIT;`; fully idempotent.
- **Rollback Strategy:** `DROP TRIGGER IF EXISTS ...` on the 3 tables (do not re-grant `PUBLIC`/`anon`/`authenticated`).
- **CI Test Requirements:** Verify `anon`/`authenticated` have zero table privileges and `UPDATE` refreshes `updated_at`.

---

## 6. OTP (`028`) and RPC (`021`) Deployment Dependencies

- **Migration `021` (`public.get_user_by_email(text)`):**
  - `SECURITY INVOKER`, `SET search_path = public, pg_temp`, `NULL`-redacted password/OTP hashes, `REVOKE ALL FROM PUBLIC, anon, authenticated, service_role`.
  - Backend has 0 callers (`supabaseAdmin.from('users')` is used directly). Safe to apply any time after `001`.
- **Migration `028` (`email_verification_tokens.purpose` & `increment_otp_attempt_atomic`) + `services/otpTokens.service.js`:**
  - `otpTokens.service.js` uses `purpose` on `email_verification_tokens` for `emailVerification` and `emailLogin`, and passes `'emailLogin'` to `increment_otp_attempt_atomic`.
  - **Strict Deployment Order:**
    1. **Apply Migration `028` to PostgreSQL FIRST** (adds `purpose` with default `'emailVerification'`, CHECK constraint, index, and updates `increment_otp_attempt_atomic`). Old backend code continues working seamlessly because `purpose` defaults to `'emailVerification'`.
    2. **Verify `028` in PostgreSQL** (confirm `email_verification_tokens.purpose` exists and `pg_get_functiondef` contains `evt.purpose = p_token_type`).
    3. **Deploy updated backend (`otpTokens.service.js` & `routes/auth.js`) SECOND.**

---

## 7. Regression Test Plan

1. **SQL Verification Script Tests (PG16):**
   - Run all corrected verification scripts against: (a) empty DB, (b) partial DB (`001`–`021`), (c) full DB (`001`–`030`). Assert 0 SQL errors, 0 PII columns (`id`, `email`) in output, and `PASS` on `verifyMigrations022_028.sql` constraints.
2. **Backend Unit & Integration Tests (`npm test`):**
   - Existing suites (`phase2_security.test.js`, `phase6.test.js`, `stage1_fixes.test.js`, `phase_e1_p0_fixes.test.js`, `phase_e1_1_corrective.test.js`).
   - New tests for `029` (`approve_payment_request` + `record_payment_refund` + `FOUNDER` preservation) and `030` (`017` grants & `updated_at` triggers).

---

## 8. Safe Production Verification Sequence

1. **Correct verification SQL** (Phase A: fix F-01, F-02, F-03, F-06, F-08, F-09, F-10, F-11 in `scripts/*.sql`).
2. **Validate corrected SQL statically** and on a local/CI PG16 instance (empty, partial, full).
3. **Prepare read-only production preflight** (`productionMigrationGapAudit.sql`, `preflightProduction022_026.sql`, and Stage 0B Q1–Q4).
4. **Run manual production verification only after explicit owner authorization.**
5. **Analyze actual live results** (applied migrations, `storage.objects` RLS/policies, duplicate versions, `entitlement_tier` distribution, `027` prerequisites).
6. **Finalize forward-only migration design** (`029`, `030`, plus any live-discovered remediation).
7. **Run CI and regression tests** (`npm test` + PG16 smoke run).
8. **Approve deployment only when all blockers are resolved** (and apply `028` before deploying `otpTokens.service.js`).

---

## 9. Remaining Questions & Blockers

1. **Live Production State (Unknown until Step 4):** Which of `001`–`028` are applied, whether `storage.objects` RLS is enabled with no permissive private-bucket policies, and whether `027` (`active_super_admin_count = 0`) is already bootstrapped.
2. **Uncommitted Backend Changes:** Existing uncommitted changes in `config/`, `routes/`, `services/`, `render.yaml`, `migrations/028`, and `tests/` must be coordinated with the `028` DB-before-code deployment order.

---

## Final Decision

**READY FOR CONTROLLED IMPLEMENTATION**

**Technical Evidence:**
- All 11 audit findings are independently confirmed with exact file/line evidence and root causes.
- The billing/entitlement contract across `016`, `024`, `025`, `utils/premium.js`, and `Plans.jsx` is fully mapped, and the `029` forward-fix resolves the `PRO_YEARLY` / `record_payment_refund` / `FOUNDER` defects without modifying historical migrations.
- The storage access model, `030` (`017` hardening), and `028`-before-code deployment order are clearly specified and safe to implement in sequence (starting with Phase A verification SQL fixes, followed by authorized live read-only preflight before any production migration).
