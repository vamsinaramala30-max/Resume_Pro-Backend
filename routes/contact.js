import express from 'express';
import { z } from 'zod';
import { getEmailClient, getSenderEmail } from '../config/email.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { validateBody } from '../middleware/validate.js';
import { contactLimiter } from '../middleware/rateLimiters.js';
import { sendEmail, buildAdminEmail, buildUserConfirmationEmail } from '../services/contactMail.service.js';

const router = express.Router();

const contactSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(100),
  email: z.string().trim().email('Valid email is required').max(254).toLowerCase(),
  phone: z.string().trim().max(30).optional().default(''),
  subject: z.string().trim().min(3, 'Subject is required').max(160),
  message: z.string().trim().min(10, 'Message must be at least 10 characters').max(4000),
});

const UNAVAILABLE_MESSAGE = 'The contact form is temporarily unavailable. Please try again later or email us directly.';

async function sendAdminNotification(data) {
  const emailClient = getEmailClient();
  const adminEmail = process.env.ADMIN_EMAIL;

  if (!emailClient) {
    console.error('[Contact] RESEND_API_KEY is not set; contact messages cannot be delivered.');
    return { sent: false, code: 'EMAIL_NOT_CONFIGURED', status: 503, message: UNAVAILABLE_MESSAGE };
  }
  if (!adminEmail) {
    console.error('[Contact] ADMIN_EMAIL is not set; contact messages have no destination.');
    return { sent: false, code: 'CONTACT_NOT_CONFIGURED', status: 503, message: UNAVAILABLE_MESSAGE };
  }

  return sendEmail(emailClient, buildAdminEmail({ ...data, from: getSenderEmail(), to: adminEmail }));
}

async function sendUserConfirmation({ email, name, subject }) {
  const emailClient = getEmailClient();
  if (!emailClient) return false;
  const result = await sendEmail(emailClient, buildUserConfirmationEmail({ from: getSenderEmail(), email, name, subject }));
  return result.sent;
}

router.post(
  '/',
  contactLimiter,
  validateBody(contactSchema),
  asyncHandler(async (req, res) => {
    const result = await sendAdminNotification(req.body);
    if (!result.sent) {
      return res.status(result.status || 502).json({
        ok: false,
        error: { code: result.code || 'EMAIL_DELIVERY_FAILED', message: result.message || 'Failed to deliver message. Please try again later.' },
      });
    }

    const confirmationSent = await sendUserConfirmation(req.body);

    return res.status(200).json({
      ok: true,
      status: 'success',
      message: 'Message sent successfully',
      confirmationSent,
    });
  })
);

export default router;