import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import AppError from '../shared/errors/AppError.js';
import supabaseAdmin, { getDocumentsBucket } from '../config/supabase.js';

const MAX_CAREER_DOC_BYTES = 10 * 1024 * 1024; // 10 MB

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
    throw new AppError({
      statusCode: 503,
      code: 'DOCUMENT_STORAGE_UNAVAILABLE',
      message: `Unable to store document in private bucket "${bucket}": ${error.message}`,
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

  const { data, error } = await storageClient.storage.from(bucket).download(storagePath);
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
    throw new AppError({
      statusCode: 502,
      code: 'STORAGE_DUPLICATE_FAILED',
      message: `Failed to copy document file: ${error.message}`,
      expose: true,
    });
  }

  return { bucket: targetBucket, storagePath: targetPath, sizeBytes: buffer.length };
}

export async function removeProtectedDocuments(pathsByBucket = [], storageClient = supabaseAdmin) {
  if (!storageClient || !Array.isArray(pathsByBucket) || pathsByBucket.length === 0) return;
  const grouped = new Map();
  for (const item of pathsByBucket) {
    if (!item?.bucket || !item?.path) continue;
    const list = grouped.get(item.bucket) || [];
    list.push(item.path);
    grouped.set(item.bucket, list);
  }
  for (const [bucket, paths] of grouped.entries()) {
    try {
      await storageClient.storage.from(bucket).remove(paths);
    } catch {
      // Best-effort cleanup
    }
  }
}
