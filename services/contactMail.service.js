const DEFAULT_TIMEOUT_MS = 10_000;

export function stripControlChars(value, { keepNewlines = false } = {}) {
    const pattern = keepNewlines ? /[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F]/g : /[\u0000-\u001F\u007F]/g;
    return String(value ?? '').replace(pattern, ' ').trim();
}

export function escapeHtml(str) {
    return String(str ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('Email provider timed out'), { code: 'EMAIL_TIMEOUT' })), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const FAILED = { sent: false, code: 'EMAIL_DELIVERY_FAILED', status: 502, message: 'We could not deliver your message. Please try again later.' };

export async function sendEmail(client, payload, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    try {
        const result = await withTimeout(client.emails.send(payload), timeoutMs);
        if (result?.error) {
            console.error('[Contact] Email provider rejected the message:', {
                name: result.error.name,
                message: result.error.message,
                statusCode: result.error.statusCode,
            });
            return FAILED;
        }
        if (!result?.data?.id) {
            console.error('[Contact] Email provider returned no message id.');
            return FAILED;
        }
        return { sent: true, id: result.data.id };
    } catch (error) {
        const timedOut = error?.code === 'EMAIL_TIMEOUT';
        console.error('[Contact] Email send failed:', timedOut ? 'timeout' : error?.message);
        return timedOut ? { ...FAILED, code: 'EMAIL_TIMEOUT', status: 504 } : FAILED;
    }
}

export function buildAdminEmail({ from, to, name, email, phone, subject, message }) {
    const cleanSubject = stripControlChars(subject);
    const cleanName = stripControlChars(name);
    const cleanPhone = stripControlChars(phone);
    const cleanMessage = stripControlChars(message, { keepNewlines: true });
    return {
        from,
        to,
        replyTo: stripControlChars(email),
        subject: `[Resume PRO Contact] ${cleanSubject}`,
        html: `
      <h2>New Contact Form Submission</h2>
      <p><strong>Name:</strong> ${escapeHtml(cleanName)}</p>
      <p><strong>Email:</strong> ${escapeHtml(email)}</p>
      <p><strong>Phone:</strong> ${escapeHtml(cleanPhone || 'Not provided')}</p>
      <p><strong>Subject:</strong> ${escapeHtml(cleanSubject)}</p>
      <hr>
      <p><strong>Message:</strong></p>
      <p>${escapeHtml(cleanMessage).replace(/\n/g, '<br>')}</p>
    `,
        text: `New Contact Form Submission\n\nName: ${cleanName}\nEmail: ${email}\nPhone: ${cleanPhone || 'Not provided'}\nSubject: ${cleanSubject}\n\nMessage:\n${cleanMessage}`,
    };
}

export function buildUserConfirmationEmail({ from, email, name, subject }) {
    const cleanName = stripControlChars(name);
    const cleanSubject = stripControlChars(subject);
    return {
        from,
        to: email,
        subject: 'We received your message — Resume PRO',
        html: `
      <h2>Thank you for contacting us, ${escapeHtml(cleanName)}!</h2>
      <p>We received your message regarding: <strong>${escapeHtml(cleanSubject)}</strong>.</p>
      <p>Our team will get back to you within 24 hours during business days.</p>
      <p>Best regards,<br>The Resume PRO Team</p>
    `,
        text: `Thank you for contacting us, ${cleanName}!\n\nWe received your message regarding: ${cleanSubject}.\nOur team will get back to you within 24 hours during business days.\n\nBest regards,\nThe Resume PRO Team`,
    };
}