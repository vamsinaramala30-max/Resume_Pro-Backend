-- ============================================================================
-- DRAFT MIGRATION 009 FOR REVIEW ONLY — DO NOT AUTO-EXECUTE
-- ============================================================================
-- Prerequisites:
--   Migrations 001 through 008 applied (008 enforces unique version numbering).
--   Apply this migration BEFORE deploying P1.1 backend routes (`DELETE /api/career/documents/:id`,
--   `POST /api/career/documents/cleanup-pending`, `POST /api/career/documents/:id/versions`,
--   and `DELETE /api/ai/cover-letters/:id`), because the backend relies on these RPCs
--   and soft-delete columns (`soft_delete_career_document`, `finalize_career_document_delete`,
--   `delete_cover_letter_atomic`, `create_career_document_version_atomic`, and `deleted_at`).
--
-- Purpose (Stage 2 — Atomic Deletion Tombstones & Version Concurrency):
--   1. Add non-destructive soft-delete tombstone and retryable Storage cleanup tracking
--      columns to `public.career_documents`.
--   2. Add `public.soft_delete_career_document(UUID, UUID)` so `career_documents` deletion commits
--      in Postgres BEFORE any Storage object is deleted, preserving all version rows until cleanup passes.
--   3. Add `public.finalize_career_document_delete(UUID, UUID)` to atomically purge tombstoned
--      `document_versions` + `career_documents` rows once Storage cleanup confirms 0 remaining objects.
--   4. Add `public.delete_cover_letter_atomic(UUID, UUID)` to delete `document_versions` and
--      `cover_letters` inside one PostgreSQL transaction with ownership enforcement.
--   5. Add `public.create_career_document_version_atomic(...)` locking the parent document row
--      (`FOR UPDATE`) so concurrent uploads receive monotonic version numbers and the active document
--      pointer never regresses to an older version.
-- ============================================================================

BEGIN;

-- 1. Soft-delete tombstone & retryable Storage cleanup state on `public.career_documents`
ALTER TABLE public.career_documents
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS storage_cleanup_status TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS storage_cleanup_paths JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS storage_cleanup_error TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS storage_cleanup_attempts INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint con
    JOIN pg_class cls ON cls.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = cls.relnamespace
    WHERE n.nspname = 'public'
      AND cls.relname = 'career_documents'
      AND con.conname = 'career_documents_storage_cleanup_status_check'
  ) THEN
    ALTER TABLE public.career_documents
      ADD CONSTRAINT career_documents_storage_cleanup_status_check
      CHECK (storage_cleanup_status IN ('active', 'pending_storage_delete', 'storage_failed', 'storage_cleared'));
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_career_documents_user_active
  ON public.career_documents(user_id, updated_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_career_documents_cleanup_pending
  ON public.career_documents(user_id, deleted_at ASC)
  WHERE deleted_at IS NOT NULL;

-- 2. Atomic DB-first soft-delete tombstone for career documents (never deletes Storage or versions prematurely)
CREATE OR REPLACE FUNCTION public.soft_delete_career_document(
  p_doc_id UUID,
  p_user_id UUID
)
RETURNS TABLE (
  id UUID,
  title TEXT,
  cleanup_paths JSONB,
  storage_cleanup_attempts INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_doc public.career_documents%ROWTYPE;
  v_paths JSONB := '[]'::jsonb;
BEGIN
  SELECT *
  INTO v_doc
  FROM public.career_documents cd
  WHERE cd.id = p_doc_id
    AND cd.user_id = p_user_id
    AND cd.deleted_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT COALESCE(jsonb_agg(DISTINCT obj), '[]'::jsonb)
  INTO v_paths
  FROM (
    SELECT jsonb_build_object(
      'bucket', COALESCE(NULLIF(BTRIM(v_doc.storage_bucket), ''), 'career-documents'),
      'path', NULLIF(BTRIM(v_doc.storage_path), '')
    ) AS obj
    WHERE NULLIF(BTRIM(v_doc.storage_path), '') IS NOT NULL
    UNION ALL
    SELECT jsonb_build_object(
      'bucket', COALESCE(NULLIF(BTRIM(dv.snapshot->>'storageBucket'), ''), NULLIF(BTRIM(v_doc.storage_bucket), ''), 'career-documents'),
      'path', NULLIF(BTRIM(dv.snapshot->>'storagePath'), '')
    ) AS obj
    FROM public.document_versions dv
    WHERE dv.user_id = p_user_id
      AND dv.entity_type = 'career_document'
      AND dv.entity_id = p_doc_id
      AND NULLIF(BTRIM(dv.snapshot->>'storagePath'), '') IS NOT NULL
  ) collected;

  UPDATE public.career_documents cd
  SET deleted_at = NOW(),
      storage_cleanup_status = 'pending_storage_delete',
      storage_cleanup_paths = v_paths,
      storage_cleanup_error = '',
      updated_at = NOW()
  WHERE cd.id = p_doc_id
    AND cd.user_id = p_user_id;

  id := v_doc.id;
  title := v_doc.title;
  cleanup_paths := v_paths;
  storage_cleanup_attempts := COALESCE(v_doc.storage_cleanup_attempts, 0);
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.soft_delete_career_document(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.soft_delete_career_document(UUID, UUID) TO service_role;

-- 3. Atomic hard purge for already-tombstoned career document AFTER Storage cleanup succeeds
CREATE OR REPLACE FUNCTION public.finalize_career_document_delete(
  p_doc_id UUID,
  p_user_id UUID
)
RETURNS TABLE (
  id UUID,
  versions_deleted INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_doc_id UUID;
  v_versions_deleted INTEGER := 0;
BEGIN
  SELECT cd.id
  INTO v_doc_id
  FROM public.career_documents cd
  WHERE cd.id = p_doc_id
    AND cd.user_id = p_user_id
    AND cd.deleted_at IS NOT NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  DELETE FROM public.document_versions dv
  WHERE dv.user_id = p_user_id
    AND dv.entity_type = 'career_document'
    AND dv.entity_id = p_doc_id;
  GET DIAGNOSTICS v_versions_deleted = ROW_COUNT;

  DELETE FROM public.career_documents cd
  WHERE cd.id = p_doc_id
    AND cd.user_id = p_user_id;

  id := v_doc_id;
  versions_deleted := v_versions_deleted;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.finalize_career_document_delete(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_career_document_delete(UUID, UUID) TO service_role;

-- 4. Atomic cover letter + document_versions deletion inside one transaction
CREATE OR REPLACE FUNCTION public.delete_cover_letter_atomic(
  p_cover_letter_id UUID,
  p_user_id UUID
)
RETURNS TABLE (
  deleted_id UUID,
  versions_deleted INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id UUID;
  v_versions_deleted INTEGER := 0;
BEGIN
  SELECT cl.id
  INTO v_id
  FROM public.cover_letters cl
  WHERE cl.id = p_cover_letter_id
    AND cl.user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF to_regclass('public.document_versions') IS NOT NULL THEN
    DELETE FROM public.document_versions dv
    WHERE dv.user_id = p_user_id
      AND dv.entity_type = 'cover_letter'
      AND dv.entity_id = p_cover_letter_id;
    GET DIAGNOSTICS v_versions_deleted = ROW_COUNT;
  END IF;

  DELETE FROM public.cover_letters cl
  WHERE cl.id = p_cover_letter_id
    AND cl.user_id = p_user_id;

  deleted_id := v_id;
  versions_deleted := v_versions_deleted;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_cover_letter_atomic(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_cover_letter_atomic(UUID, UUID) TO service_role;

-- 5. Concurrency-safe version creation with parent row serialization & monotonic active pointer update
CREATE OR REPLACE FUNCTION public.create_career_document_version_atomic(
  p_doc_id UUID,
  p_user_id UUID,
  p_label TEXT,
  p_label_prefix TEXT,
  p_title TEXT,
  p_file_name TEXT,
  p_mime_type TEXT,
  p_size_bytes INTEGER,
  p_storage_bucket TEXT,
  p_storage_path TEXT
)
RETURNS TABLE (
  doc_row JSONB,
  version_row JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_doc public.career_documents%ROWTYPE;
  v_updated public.career_documents%ROWTYPE;
  v_version public.document_versions%ROWTYPE;
  v_next_version INTEGER;
  v_clean_label TEXT;
  v_prefix TEXT;
  v_resolved_label TEXT;
BEGIN
  SELECT *
  INTO v_doc
  FROM public.career_documents cd
  WHERE cd.id = p_doc_id
    AND cd.user_id = p_user_id
    AND cd.deleted_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT COALESCE(MAX(dv.version_number), 0) + 1
  INTO v_next_version
  FROM public.document_versions dv
  WHERE dv.user_id = p_user_id
    AND dv.entity_type = 'career_document'
    AND dv.entity_id = p_doc_id;

  v_clean_label := LEFT(BTRIM(COALESCE(p_label, '')), 120);
  v_prefix := COALESCE(NULLIF(p_label_prefix, ''), 'Upload v');
  IF v_clean_label <> '' THEN
    v_resolved_label := v_clean_label;
  ELSIF RIGHT(v_prefix, 1) IN (' ', 'v') THEN
    v_resolved_label := v_prefix || v_next_version::TEXT;
  ELSE
    v_resolved_label := v_prefix || ' ' || v_next_version::TEXT;
  END IF;

  INSERT INTO public.document_versions (
    id,
    user_id,
    entity_type,
    entity_id,
    version_number,
    label,
    snapshot
  )
  VALUES (
    gen_random_uuid(),
    p_user_id,
    'career_document',
    p_doc_id,
    v_next_version,
    v_resolved_label,
    jsonb_build_object(
      'title', COALESCE(NULLIF(BTRIM(p_title), ''), v_doc.title),
      'fileName', p_file_name,
      'mimeType', p_mime_type,
      'sizeBytes', p_size_bytes,
      'storageBucket', p_storage_bucket,
      'storagePath', p_storage_path
    )
  )
  RETURNING * INTO v_version;

  UPDATE public.career_documents cd
  SET file_name = CASE WHEN v_next_version >= COALESCE(cd.version_number, 0) THEN p_file_name ELSE cd.file_name END,
      mime_type = CASE WHEN v_next_version >= COALESCE(cd.version_number, 0) THEN p_mime_type ELSE cd.mime_type END,
      size_bytes = CASE WHEN v_next_version >= COALESCE(cd.version_number, 0) THEN p_size_bytes ELSE cd.size_bytes END,
      storage_bucket = CASE WHEN v_next_version >= COALESCE(cd.version_number, 0) THEN p_storage_bucket ELSE cd.storage_bucket END,
      storage_path = CASE WHEN v_next_version >= COALESCE(cd.version_number, 0) THEN p_storage_path ELSE cd.storage_path END,
      version_number = GREATEST(COALESCE(cd.version_number, 0), v_next_version),
      updated_at = NOW()
  WHERE cd.id = p_doc_id
    AND cd.user_id = p_user_id
  RETURNING * INTO v_updated;

  doc_row := to_jsonb(v_updated);
  version_row := to_jsonb(v_version);
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.create_career_document_version_atomic(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_career_document_version_atomic(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT) TO service_role;

COMMIT;
