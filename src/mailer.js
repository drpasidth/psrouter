'use strict';

// Sends transactional email over SMTP. Configure with SMTP_HOST, SMTP_PORT, SMTP_SECURE,
// SMTP_USER, SMTP_PASS and SMTP_FROM. When SMTP_HOST is not set, nothing is sent and
// the caller is told so (the server then logs the reset link for local development).

const nodemailer = require('nodemailer');

let transporter = null;

function smtpConfigured() {
  return !!(process.env.SMTP_HOST || '').trim();
}

function getTransporter() {
  if (!transporter) {
    const port = Number(process.env.SMTP_PORT || 587);
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST.trim(),
      port,
      secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : port === 465,
      auth: process.env.SMTP_USER
        ? { user: process.env.SMTP_USER.trim(), pass: process.env.SMTP_PASS || '' }
        : undefined,
    });
  }
  return transporter;
}

// Returns true if the email was handed to the SMTP server, false if SMTP is not configured.
async function sendPasswordResetEmail({ to, username, link }) {
  if (!smtpConfigured()) return false;
  const from = (process.env.SMTP_FROM || process.env.SMTP_USER || 'PSRouter <no-reply@localhost>').trim();
  const greeting = username ? `Hello ${username},` : 'Hello,';
  await getTransporter().sendMail({
    from,
    to,
    subject: 'Reset your PSRouter password',
    text: [
      greeting,
      '',
      'We received a request to reset your PSRouter password. Open this link to choose a new one:',
      link,
      '',
      'The link expires in 1 hour and can be used once. If you did not request this, you can ignore this email.',
    ].join('\n'),
    html: `<p>${greeting}</p>
<p>We received a request to reset your PSRouter password. Click the button below to choose a new one:</p>
<p><a href="${link}" style="display:inline-block;padding:10px 18px;background:#9fd3ff;color:#0b1020;border-radius:8px;text-decoration:none;font-weight:600">Reset password</a></p>
<p>Or copy this link into your browser:<br>${link}</p>
<p>The link expires in 1 hour and can be used once. If you did not request this, you can ignore this email.</p>`,
  });
  return true;
}

module.exports = { smtpConfigured, sendPasswordResetEmail };
