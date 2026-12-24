'use strict';

// Minimal Stripe client using fetch, so no SDK dependency is needed.

const crypto = require('node:crypto');

const STRIPE_API = 'https://api.stripe.com/v1';

async function stripeCall(secretKey, method, endpoint, params = {}) {
  const response = await fetch(STRIPE_API + endpoint, {
    method,
    headers: {
      authorization: `Bearer ${secretKey}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params).toString(),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error((json.error && json.error.message) || `Stripe request failed with HTTP ${response.status}`);
  }
  return json;
}

// params use Stripe's bracket notation, e.g. { 'metadata[plan]': 'pro' }
function createCheckoutSession(secretKey, params) {
  return stripeCall(secretKey, 'POST', '/checkout/sessions', params);
}

// Verifies the Stripe-Signature header and returns the parsed event.
// payload must be the raw request body (Buffer). Throws if the signature is invalid or too old.
function verifyWebhook(payload, header, secret, toleranceSeconds = 300) {
  if (!header) throw new Error('Missing Stripe-Signature header');
  let timestamp = '';
  const signatures = [];
  for (const part of String(header).split(',')) {
    const idx = part.indexOf('=');
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === 't') timestamp = value;
    else if (key === 'v1') signatures.push(value);
  }
  if (!timestamp || signatures.length === 0) throw new Error('Malformed Stripe-Signature header');

  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!(age <= toleranceSeconds)) throw new Error('Webhook timestamp is outside the tolerance window');

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.`)
    .update(payload)
    .digest('hex');
  const valid = signatures.some(
    (sig) => sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))
  );
  if (!valid) throw new Error('Webhook signature mismatch');

  return JSON.parse(payload.toString('utf8'));
}

module.exports = { createCheckoutSession, verifyWebhook, stripeCall };
