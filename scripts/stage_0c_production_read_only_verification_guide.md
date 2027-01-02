# Resume PRO — Stage 0C: Production Supabase Read-Only Verification Guide

**Status:** Statically verified (Phase A complete); **awaiting manual production verification**.  
**Execution Rule:** Run **ONLY** in Supabase SQL Editor by an authorized operator. Do **NOT** run any DDL/DML, do **NOT** apply migrations, and do **NOT** share raw PII, credentials, or tokens.

---

## 1. Phase 1 Preflight Confirmation

All 7 Phase A scripts in `Resume_Pro-Backend/scripts/` have been statically verified (`Node.js` validator exit code `0`):
- **100% Read-Only:** Only `SELECT` / `WITH ... SELECT` statements (zero `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `CREATE`, `ALTER`, `DROP`, `GRANT`, `REVOKE`).
- **Missing-Object Safe:** Every application/storage table query is guarded via `pg_tables` / `to_regclass` + `information_schema.columns` + `query_to_xml`.
- **PII-Free:** No personal email literals and no `users.id` or `users.email` projections.
- **Note on Static vs Live:** Static validation confirms syntax balance, read-only keywords, and guard presence, **not** live production compatibility. Live execution in Supabase SQL Editor is required to confirm actual production state.

---

## 2. Recommended Execution Sequence

All 7 scripts are safe to run independently in any order, **but the recommended sequence** (from broad 001–021 baseline to 022–028 readiness) is:

| Step | Script | Purpose | When to Run |
|---|---|---|---|
| **1** | `scripts/productionMigrationGapAudit.sql` | Baseline audit of Migrations `001`–`021` (tables, columns, constraints, indexes, functions, triggers, RLS, storage, seed counts, duplicates). | Always run first. |
| **2** | `scripts/preflightProduction022_026.sql` | Pre-flight compatibility & impact assessment for `022`–`026`, `supabase_migrations.schema_migrations` inspection, `021` `SEC_INVOKER_CHECK`, and storage bucket/object metrics. | Always run second. |
| **3** | `scripts/verifyMigrations022_028.sql` | Checks which `022`–`028` objects already exist (safe if unapplied; returns `SKIPPED_MISSING_DEPENDENCY` or `false` for missing items). | Run third to detect any partial `022`–`028` state. |
| *(Optional)* | `scripts/preflightVerifySupabase.sql` | Compact summary of `001`–`020` tables/functions/`get_user_by_email(text)`/`pg_stat_user_tables`. | Optional quick check. |
| *(Post-migration only)* | `postMigrationVerify022_026.sql`, `postMigrationVerify022_027.sql`, `postMigrationVerify027.sql` | Targeted post-migration checks after `022`–`026` or `027` are applied later. | Do **not** needed for initial preflight if Step 3 is run. |

---

## 3. Script-to-Check Mapping (10 Priority Checks)

| # | Priority Check | Exact Script & Section |
|---|---|---|
| **1** | **Database identity & PostgreSQL version** | `productionMigrationGapAudit.sql` → **Section 1** |
| **2** | **Applied migrations 001–028** | `productionMigrationGapAudit.sql` → **Sec 1**; `preflightProduction022_026.sql` → **Sec 1A, 1B, 1C**; `verifyMigrations022_028.sql` → **Sec 1–4** |
| **3** | **Core schema integrity (tables, cols, constraints, indexes, duplicates)** | `productionMigrationGapAudit.sql` → **Sec 2, 3, 4, 5, 10C, 10D**; `preflightProduction022_026.sql` → **Sec 2A–2D** |
| **4** | **Entitlement & subscription consistency** | `productionMigrationGapAudit.sql` → **Sec 10A, 10B**; `preflightProduction022_026.sql` → **Sec 3C, 3D**; `verifyMigrations022_028.sql` → **Sec 8, 10 (2nd query)** |
| **5** | **Storage RLS & private-bucket policies** | `productionMigrationGapAudit.sql` → **Sec 9**; `preflightProduction022_026.sql` → **Sec 4A, 4B, 4C**; `verifyMigrations022_028.sql` → **Sec 9** |
| **6** | **Migration 017 security (triggers & grants)** | `productionMigrationGapAudit.sql` → **Sec 7, 8C** |
| **7** | **Migration 019 audit immutability** | `productionMigrationGapAudit.sql` → **Sec 7**; `verifyMigrations022_028.sql` → **Sec 6** |
| **8** | **Migration 027 owner-bootstrap prerequisites** | `verifyMigrations022_028.sql` → **Sec 10 (1st query)** |
| **9** | **Migration 028 OTP purpose isolation** | `verifyMigrations022_028.sql` → **Sec 1, 2, 3, 7 (`has_028_purpose_isolation`)** |
| **10** | **Function signatures, `SECURITY DEFINER`, `search_path`, privileges** | `productionMigrationGapAudit.sql` → **Sec 6**; `preflightProduction022_026.sql` → **Sec 1C, 2F, 2G**; `verifyMigrations022_028.sql` → **Sec 7** |

---

## 4. Expected Outputs & Status Interpretation

- **`OK` / `PASS` / `VERIFIED` / `EXACT_MATCH`:** Object/check exists and meets expectations.
- **`FAIL` / `MISSING` / `MISSING_EXPECTED` / `UNEXPECTED_OVERLOAD` / `type_conflict = true`:** Expected object is missing, misconfigured, or has a schema conflict.
- **`SKIPPED_MISSING_DEPENDENCY` / `MISSING_PREREQ_TABLE` / `MISSING_PREREQ_COLUMN`:** Prerequisite table or column does not exist yet in production (expected for unapplied migrations like `022`–`028`; **not** a SQL error).
- **`STRUCTURAL_PRESENCE_ONLY`:** Object exists (e.g., `users.last_login` from `001`/`003`), but execution of a specific migration script cannot be proven from structure alone.

### Critical Blockers to Watch For
1. **Storage Security (`storage.objects`):** `rls_enabled = false` on `storage.objects`, or any `pg_policies` row on `storage.objects` granting `anon` or `authenticated` `SELECT`/`INSERT`/`UPDATE`/`DELETE` on `career-documents` or `payment-proofs`.
2. **Duplicate Version Rows (`008`/`012`):** `duplicate_groups > 0` in `productionMigrationGapAudit.sql` Section 10D (`document_versions` or `resume_versions`).
3. **Unsafe `get_user_by_email(text)` (`021`):** `is_security_definer = true` or `public_can_exec = true` / `anon_can_exec = true` / `authenticated_can_exec = true`.
4. **Disabled Audit Immutability (`019`/`025`):** `trigger_enabled_mode = 'D'` or `is_before_trigger = false` on `data_change_history`, `security_audit_logs`, or `payment_approvals`.
5. **Entitlement Drift (`016` vs `025`):** Users with `plan = 'PRO'` and `entitlement_tier = 'PRO'` alongside active `user_subscriptions` (`PRO_MONTHLY`/`PRO_YEARLY`), or `is_founder_lifetime = true` with `entitlement_tier <> 'FOUNDER'`.
6. **Legacy `role = 'owner'`:** Any `public.users` rows with `role = 'owner'` (indicates `013` was not applied).

---

## 5. Safe Result-Sharing Instructions

- Copy/export **only** the result tables from the queries above.
- **Do NOT** run ad-hoc `SELECT * FROM public.users` or `SELECT * FROM public.payment_requests` and paste them.
- If `productionMigrationGapAudit.sql` Section 6 returns `function_definition` for `get_user_by_email`, that is DDL only (safe), **not** user data.
- If you export CSV/JSON from Supabase SQL Editor, verify no emails, UUIDs of individual users, OTP hashes, or payment references appear before sharing.

---

## 6. Known Limitations

1. `supabase_migrations.schema_migrations` may not reflect manually pasted SQL Editor runs—always cross-check Section 1C (`preflightProduction022_026.sql`) and Sections 2–8 (`productionMigrationGapAudit.sql`).
2. `approx_rows` (`pg_class.reltuples`) in `productionMigrationGapAudit.sql` Section 2 is an estimate; use Section 10C for exact seed counts.
3. Static validation did not execute against a live PostgreSQL 16 engine; if any query produces a PostgreSQL error in Supabase SQL Editor, stop and report the exact query section and error code.

---

## 7. Production Verification Results Template

```markdown
### Production Verification Results (Fill After Manual Execution)
- **PostgreSQL Version & Extensions (`pgcrypto`):**
- **Migration Tracking Table & Applied Versions (`001`–`028`):**
- **Missing Tables / Columns / Constraints / Indexes (001–021):**
- **022–028 Current Presence (`verifyMigrations022_028.sql`):**
- **Entitlement Distribution (`plan`, `entitlement_tier`, `subscription_status`, `is_founder_lifetime`):**
- **Storage `storage.objects` RLS (`rls_enabled`, `rls_forced`) & Policies on `career-documents` / `payment-proofs`:**
- **Migration 017 Triggers & Grants:**
- **Migration 019 Audit Immutability Triggers (`tgenabled`, `tgtype`):**
- **Migration 021 `get_user_by_email(text)` (`prosecdef`, `proconfig`, ACLs):**
- **Migration 028 `increment_otp_attempt_atomic` (`has_028_purpose_isolation`):**
- **Migration 027 Prerequisites (`active_super_admin_count`, `mfa_enabled_super_admin_count`):**
- **Duplicate Version Groups (`008` / `012`):**
- **Any SQL Errors or Blockers Observed:**
```

---

## Status Classification

- **Statically Verified:** All 7 Phase A SQL scripts (`Node.js` static validator exit code `0`, read-only, PII-free, dependency-guarded).
- **Awaiting Manual Production Verification:** Live execution of Steps 1–3 in Supabase SQL Editor by the user.
- **Confirmed Production Failures:** None known yet (no production connection or execution has occurred).
