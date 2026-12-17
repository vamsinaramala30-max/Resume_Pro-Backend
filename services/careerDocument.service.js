import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import AppError from '../shared/errors/AppError.js';
import supabaseAdmin, { getDocumentsBucket } from '../config/supabase.js';

const MAX_CAREER_DOC_BYTES = 10 * 1024 * 1024; // 10 MB

const MIME_TO_EXT = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'text/plain': 'txt',
  'text/markdown': 'md',
};

export const PREVIEWABLE_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'text/plain',
  'text/markdown',
]);

export function isPreviewableMimeType(mimeType = '') {
  const normalized = String(mimeType || '').split(';')[0].trim().toLowerCase();
  return PREVIEWABLE_MIME_TYPES.has(normalized);
}

export function resolveDocumentExtension(fileName = '', mimeType = '') {
  const cleanMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (MIME_TO_EXT[cleanMime]) return MIME_TO_EXT[cleanMime];
  const ext = path.extname(String(fileName || '')).replace(/^\./, '').toLowerCase();
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : 'bin';
}

function isValidUtf8Text(buffer) {
  if (!buffer || buffer.length === 0) return false;
  // Reject buffers containing null bytes (likely binary)
  for (let i = 0; i < Math.min(buffer.length, 4096); i++) {
    if (buffer[i] === 0) return false;
  }
  const text = buffer.toString('utf8');
  return !text.includes('\uFFFD');
}

export function detectCareerDocumentType(buffer, originalName = '', mimetype = '') {
  if (!buffer || buffer.length === 0) return null;
  if (buffer.length > MAX_CAREER_DOC_BYTES) {
    throw new AppError({
      statusCode: 413,
      code: 'FILE_TOO_LARGE',
      message: 'Uploaded document must be 10 MB or smaller.',
      expose: true,
    });
  }

  const ext = path.extname(String(originalName || '')).toLowerCase();

  // PDF: %PDF-
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return { mime: 'application/pdf', ext: 'pdf' };
  }

  // ZIP / OOXML DOCX: PK\x03\x04
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04
  ) {
    if (ext === '.doc') {
      throw new AppError({
        statusCode: 415,
        code: 'LEGACY_DOC_UNSUPPORTED',
        message: 'Legacy .doc files are not supported. Please convert to .docx or .pdf.',
        expose: true,
      });
    }
    if (ext === '.docx' || String(mimetype).includes('wordprocessingml')) {
      return {
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        ext: 'docx',
      };
    }
  }

  // JPEG
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: 'png' };
  }

  // WebP
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: 'webp' };
  }

  // Plain text / Markdown (strictly extension + UTF-8 check, no HTML/JS)
  if ((ext === '.txt' || ext === '.md') && isValidUtf8Text(buffer)) {
    return {
      mime: ext === '.md' ? 'text/markdown' : 'text/plain',
      ext: ext.slice(1),
    };
  }

  return null;
}

export function sanitizeDownloadFilename(name, fallback = 'document') {
  const base = path.basename(String(name || fallback)).replace(/[\r\n"\\;]/g, '').trim();
  return base || fallback;
}

export async function uploadProtectedDocument({
  userId,
  buffer,
  originalName,
  mimetype,
  storageClient = supabaseAdmin,
}) {
  if (!storageClient) {
    throw new AppError({
      statusCode: 503,
      code: 'DOCUMENT_STORAGE_UNAVAILABLE',
      message: 'Cloud document storage is not configured.',
      expose: true,
    });
  }

  const detected = detectCareerDocumentType(buffer, originalName, mimetype);
  if (!detected) {
    throw new AppError({
      statusCode: 415,
      code: 'UNSUPPORTED_DOCUMENT_TYPE',
      message: 'Supported formats: PDF, DOCX, TXT, MD, PNG, JPEG, or WebP (max 10 MB).',
      expose: true,
    });
  }

  const bucket = getDocumentsBucket();
  const storagePath = `${userId}/${uuidv4()}.${detected.ext}`;

  const { error } = await storageClient.storage.from(bucket).upload(storagePath, buffer, {
    contentType: detected.mime,
    upsert: false,
  });

  if (error) {
    console.error('[careerDocument:upload] Storage error:', error.message);
    throw new AppError({
      statusCode: 503,
      code: 'DOCUMENT_STORAGE_UNAVAILABLE',
      message: 'Unable to store document right now. Please try again.',
      expose: true,
    });
  }

  return {
    bucket,
    storagePath,
    mimeType: detected.mime,
    ext: detected.ext,
    sizeBytes: buffer.length,
    fileName: sanitizeDownloadFilename(originalName, `document.${detected.ext}`),
  };
}

export async function downloadProtectedDocument({
  bucket,
  storagePath,
  storageClient = supabaseAdmin,
}) {
  if (!storageClient) {
    throw new AppError({
      statusCode: 503,
      code: 'DOCUMENT_STORAGE_UNAVAILABLE',
      message: 'Cloud document storage is not configured.',
      expose: true,
    });
  }

  const targetBucket = String(bucket || '').trim() || getDocumentsBucket();
  const { data, error } = await storageClient.storage.from(targetBucket).download(storagePath);
  if (error || !data) {
    throw new AppError({
      statusCode: 404,
      code: 'DOCUMENT_FILE_NOT_FOUND',
      message: 'Stored document file could not be retrieved.',
      expose: true,
    });
  }

  const arrayBuf = await data.arrayBuffer();
  return Buffer.from(arrayBuf);
}

export async function duplicateProtectedDocument({
  userId,
  sourceBucket,
  sourcePath,
  ext = 'bin',
  mimeType = 'application/octet-stream',
  storageClient = supabaseAdmin,
}) {
  const buffer = await downloadProtectedDocument({
    bucket: sourceBucket,
    storagePath: sourcePath,
    storageClient,
  });

  const targetBucket = getDocumentsBucket();
  const targetPath = `${userId}/${uuidv4()}.${ext}`;

  const { error } = await storageClient.storage.from(targetBucket).upload(targetPath, buffer, {
    contentType: mimeType,
    upsert: false,
  });

  if (error) {
    console.error('[careerDocument:duplicate] Storage error:', error.message);
    throw new AppError({
      statusCode: 502,
      code: 'STORAGE_DUPLICATE_FAILED',
      message: 'Failed to copy document file. Please try again.',
      expose: true,
    });
  }

  return { bucket: targetBucket, storagePath: targetPath, sizeBytes: buffer.length };
}

export async function removeProtectedDocuments(
  pathsByBucket = [],
  storageClient = supabaseAdmin,
  { throwOnError = false } = {}
) {
  if (!storageClient || !Array.isArray(pathsByBucket) || pathsByBucket.length === 0) {
    return { removedPaths: [], failedPaths: [] };
  }

  const grouped = new Map();
  const seen = new Set();
  for (const item of pathsByBucket) {
    const bucket = String(item?.bucket || '').trim() || getDocumentsBucket();
    const objectPath = String(item?.path || '').trim();
    if (!bucket || !objectPath) continue;
    const dedupeKey = `${bucket}:${objectPath}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const list = grouped.get(bucket) || [];
    list.push(objectPath);
    grouped.set(bucket, list);
  }

  const removedPaths = [];
  const failedPaths = [];

  for (const [bucket, paths] of grouped.entries()) {
    try {
      const result = await storageClient.storage.from(bucket).remove(paths);
      const err = result?.error;
      if (err) {
        const msg = String(err.message || '').toLowerCase();
        const isNotFound = err.statusCode === '404' || err.status === 404 || msg.includes('not found');
        if (!isNotFound) {
          console.warn(`[Storage] Failed removing objects from "${bucket}":`, err.message || err);
          for (const p of paths) {
            failedPaths.push({ bucket, path: p, error: err.message || 'Storage error' });
          }
          continue;
        }
      }
      for (const p of paths) {
        removedPaths.push({ bucket, path: p });
      }
    } catch (err) {
      console.warn(`[Storage] Error removing objects from "${bucket}":`, err?.message || err);
      for (const p of paths) {
        failedPaths.push({ bucket, path: p, error: err?.message || 'Storage error' });
      }
    }
  }

  if (failedPaths.length > 0 && throwOnError) {
    throw new AppError({
      statusCode: 502,
      code: 'STORAGE_DELETE_FAILED',
      message: `Failed to remove protected document files from storage across ${new Set(failedPaths.map((f) => f.bucket)).size} bucket(s).`,
      expose: true,
      details: { removedPaths, failedPaths },
    });
  }

  return { removedPaths, failedPaths };
}
