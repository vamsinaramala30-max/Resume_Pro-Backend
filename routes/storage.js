import express from 'express';
import multer from 'multer';
import { v4 as uuidv4 } from 'uuid';
import { requireVerifiedEmail } from '../middleware/auth.js';
import authMiddleware from '../middleware/auth.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { uploadLimiter } from '../middleware/rateLimiters.js';
import AppError from '../shared/errors/AppError.js';
import supabaseAdmin, { getAvatarBucket } from '../config/supabase.js';

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 2 * 1024 * 1024, // 2 MB
  },
});

function detectImageType(buffer) {
  if (!buffer || buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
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
  // WEBP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

router.post(
  '/avatar',
  authMiddleware,
  requireVerifiedEmail,
  uploadLimiter,
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!supabaseAdmin) {
      throw new AppError({
        statusCode: 503,
        code: 'STORAGE_UNAVAILABLE',
        message: 'Cloud storage is not configured.',
        expose: true,
      });
    }

    if (!req.file?.buffer) {
      throw new AppError({
        statusCode: 400,
        code: 'FILE_REQUIRED',
        message: 'Please attach an image file (JPEG, PNG, or WebP up to 2 MB).',
        expose: true,
      });
    }

    const detected = detectImageType(req.file.buffer);
    if (!detected) {
      throw new AppError({
        statusCode: 415,
        code: 'UNSUPPORTED_IMAGE',
        message: 'Only valid JPEG, PNG, and WebP images are allowed.',
        expose: true,
      });
    }

    const bucket = getAvatarBucket();
    const path = `${req.user.id}/${uuidv4()}.${detected.ext}`;

    const { error } = await supabaseAdmin.storage.from(bucket).upload(path, req.file.buffer, {
      contentType: detected.mime,
      upsert: false,
    });

    if (error) {
      console.error('[storage:avatar] Upload failed:', error.message);
      throw new AppError({
        statusCode: 502,
        code: 'STORAGE_UPLOAD_FAILED',
        message: 'Failed to upload profile image. Please try again.',
        expose: true,
      });
    }

    const { data: pub } = supabaseAdmin.storage.from(bucket).getPublicUrl(path);
    res.status(201).json({
      ok: true,
      url: pub?.publicUrl || '',
      path,
    });
  })
);

export default router;
