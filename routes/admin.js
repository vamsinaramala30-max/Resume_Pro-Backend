import express from 'express';
import { users, resumes } from '../lib/db.js';
import auth from '../middleware/auth.js';
import admin from '../middleware/admin.js';
import asyncHandler from '../middleware/asyncHandler.js';

const router = express.Router();

router.get(
  '/stats',
  auth,
  admin,
  asyncHandler(async (req, res) => {
    const [userCount, resumeCount] = await Promise.all([users.count(), resumes.count()]);
    res.json({ ok: true, users: userCount, resumes: resumeCount });
  })
);

export default router;
