import test from 'node:test';
import assert from 'node:assert/strict';
import { v4 as uuidv4 } from 'uuid';
import { OAuth2Client } from 'google-auth-library';
import { Resend } from 'resend';

import { getResendConfig } from '../config/email.js';
import { sendEmail } from '../services/contactMail.service.js';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

test('upgraded uuid, google-auth-library, and resend v6 packages preserve runtime API contracts', async () => {
  const idA = uuidv4();
  const idB = uuidv4();
  assert.match(idA, UUID_V4_RE);
  assert.match(idB, UUID_V4_RE);
  assert.notEqual(idA, idB);

  const oauthClient = new OAuth2Client('test-google-client-id');
  assert.equal(typeof oauthClient.verifyIdToken, 'function');

  const prevResendKey = process.env.RESEND_API_KEY;
  try {
    process.env.RESEND_API_KEY = 're_live_compatibility_check_token_12345';
    const cfg = getResendConfig();
    assert.equal(cfg.isConfigured, true);
    assert.ok(cfg.client instanceof Resend);
    assert.equal(typeof cfg.client.emails?.send, 'function');
  } finally {
    if (prevResendKey !== undefined) process.env.RESEND_API_KEY = prevResendKey;
    else delete process.env.RESEND_API_KEY;
  }

  // Verify sendEmail handles Resend v6 success and error response shapes cleanly
  const okClient = {
    emails: {
      send: async () => ({ data: { id: 'email_123' }, error: null, headers: null }),
    },
  };
  const okRes = await sendEmail(okClient, {
    from: 'onboarding@resend.dev',
    to: 'user@example.com',
    subject: 'Test',
    html: '<p>Hello</p>',
  });
  assert.deepEqual(okRes, { sent: true, id: 'email_123' });

  const errClient = {
    emails: {
      send: async () => ({
        data: null,
        error: { name: 'validation_error', message: 'Invalid recipient', statusCode: 422 },
        headers: null,
      }),
    },
  };
  const errRes = await sendEmail(errClient, {
    from: 'onboarding@resend.dev',
    to: 'bad@example.com',
    subject: 'Test',
    html: '<p>Hello</p>',
  });
  assert.equal(errRes.sent, false);
  assert.equal(errRes.code, 'EMAIL_DELIVERY_FAILED');
});
