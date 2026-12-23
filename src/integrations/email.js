/**
 * Transactional email (password reset codes, receipts).
 *   1. SMTP when SMTP_HOST/USER/PASS are set: free with a Gmail app password
 *      (~500/day) or Brevo (300/day). Any SMTP provider works.
 *   2. Amazon SES when AWS keys are set (and SMTP isn't).
 *   3. Neither, in dev: the email is printed to the server log. In production
 *      it throws, so a missing setup is never silent.
 */
const env = require('../config/env');
const logger = require('../infra/logger');

const smtpReady = () => Boolean(env.email.smtpHost && env.email.smtpUser && env.email.smtpPass);
const sesReady = () => Boolean(env.email.accessKeyId && env.email.secretAccessKey);

let smtp = null;
function getSmtp() {
  if (!smtp) {
    const nodemailer = require('nodemailer');
    smtp = nodemailer.createTransport({
      host: env.email.smtpHost,
      port: env.email.smtpPort,
      secure: env.email.smtpPort === 465, // 465 = TLS from the start; 587 = STARTTLS
      requireTLS: env.email.smtpPort !== 465, // never send codes over plain text
      auth: { user: env.email.smtpUser, pass: env.email.smtpPass },
      pool: true, // reuse connections under load
      maxConnections: 3,
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });
  }
  return smtp;
}

let ses = null;
function getSes() {
  if (!ses) {
    const { SESv2Client } = require('@aws-sdk/client-sesv2');
    ses = new SESv2Client({
      region: env.email.sesRegion,
      credentials: { accessKeyId: env.email.accessKeyId, secretAccessKey: env.email.secretAccessKey },
    });
  }
  return ses;
}

async function sendEmail({ to, subject, text, html }) {
  if (smtpReady()) {
    const info = await getSmtp().sendMail({
      // Gmail rewrites the sender to the signed-in account anyway; keep the display name.
      from: env.email.from,
      to: [].concat(to).join(', '),
      subject,
      ...(text ? { text } : {}),
      ...(html ? { html } : {}),
    });
    return { id: info.messageId };
  }
  if (sesReady()) {
    const { SendEmailCommand } = require('@aws-sdk/client-sesv2');
    return getSes().send(
      new SendEmailCommand({
        FromEmailAddress: env.email.from,
        Destination: { ToAddresses: [].concat(to) },
        Content: {
          Simple: {
            Subject: { Data: subject },
            Body: { ...(text ? { Text: { Data: text } } : {}), ...(html ? { Html: { Data: html } } : {}) },
          },
        },
      })
    );
  }
  // Dev only: print the body so codes can be tested without a provider. Never in production.
  if (env.isProd) throw new Error('Email is not configured (SMTP or SES)');
  logger.info('[email:dev]', { to, subject, text });
  return { mock: true };
}

module.exports = { sendEmail };
