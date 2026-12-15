import express from 'express';
import { z } from 'zod';
import { getEmailClient, getSenderEmail } from '../config/email.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { validateBody } from '../middleware/validate.js';
import { contactLimiter } from '../middleware/rateLimiters.js';

const router = express.Router();

function escapeHtml(str) {
  return String(str || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const contactSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(100),
  email: z.string().trim().email('Valid email is required').toLowerCase(),
  phone: z.string().trim().max(30).optional().default(''),
  subject: z.string().trim().min(3, 'Subject is required').max(160),
  message: z.string().trim().min(10, 'Message must be at least 10 characters').max(4000),
});

async function sendAdminNotification({ name, email, phone, subject, message }) {
  const emailClient = getEmailClient();
  const senderEmail = getSenderEmail();
  const adminEmail = process.env.ADMIN_EMAIL;

  if (!emailClient) {
    console.warn('[Contact] Email client not configured; cannot deliver contact message.');
    return { sent: false, code: 'EMAIL_NOT_CONFIGURED', status: 503, message: 'Email delivery service is not configured on this server.' };
  }
  if (!adminEmail) {
    console.warn('[Contact] ADMIN_EMAIL is not configured; cannot forward contact submission.');
    return { sent: false, code: 'CONTACT_NOT_CONFIGURED', status: 503, message: 'Support email destination (ADMIN_EMAIL) is not configured.' };
  }

  try {
    await emailClient.emails.send({
      from: senderEmail,
      to: adminEmail,
      replyTo: email,
      subject: `[Resume PRO Contact] ${subject}`,
      html: `
        <h2>New Contact Form Submission</h2>
        <p><strong>Name:</strong> ${escapeHtml(name)}</p>
        <p><strong>Email:</strong> ${escapeHtml(email)}</p>
        <p><strong>Phone:</strong> ${escapeHtml(phone || 'Not provided')}</p>
        <p><strong>Subject:</strong> ${escapeHtml(subject)}</p>
        <hr>
        <p><strong>Message:</strong></p>
        <p>${escapeHtml(message).replace(/\n/g, '<br>')}</p>
      `,
      text: `New Contact Form Submission\n\nName: ${name}\nEmail: ${email}\nPhone: ${phone || 'Not provided'}\nSubject: ${subject}\n\nMessage:\n${message}`,
    });
    return { sent: true };
  } catch (error) {
    console.error('[Contact] Failed to send admin notification:', error.message);
    return { sent: false, code: 'EMAIL_DELIVERY_FAILED', status: 502, message: 'Failed to deliver message. Please try again later.' };
  }
}

async function sendUserConfirmation({ email, name, subject }) {
  const emailClient = getEmailClient();
  const senderEmail = getSenderEmail();
  if (!emailClient) return true;

  try {
    await emailClient.emails.send({
      from: senderEmail,
      to: email,
      subject: 'We received your message — Resume PRO',
      html: `
        <h2>Thank you for contacting us, ${escapeHtml(name)}!</h2>
        <p>We received your message regarding: <strong>${escapeHtml(subject)}</strong>.</p>
        <p>Our team will get back to you within 24 hours during business days.</p>
        <p>Best regards,<br>The Resume PRO Team</p>
      `,
      text: `Thank you for contacting us, ${name}!\n\nWe received your message regarding: ${subject}.\nOur team will get back to you within 24 hours during business days.\n\nBest regards,\nThe Resume PRO Team`,
    });
    return true;
  } catch (error) {
    console.error('[Contact] Failed to send user confirmation:', error.message);
    return false;
  }
}

router.post(
  '/',
  contactLimiter,
  validateBody(contactSchema),
  asyncHandler(async (req, res) => {
    const data = req.body;

    const result = await sendAdminNotification(data);
    if (!result.sent) {
      return res.status(result.status || 502).json({
        ok: false,
        error: { code: result.code || 'EMAIL_DELIVERY_FAILED', message: result.message || 'Failed to deliver message. Please try again later.' },
      });
    }

    await sendUserConfirmation(data);

    return res.status(200).json({
      ok: true,
      status: 'success',
      message: 'Message sent successfully',
    });
  })
);

export default router;
