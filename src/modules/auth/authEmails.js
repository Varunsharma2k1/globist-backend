/**
 * Account-security emails (password reset). Each returns { subject, text, html }
 * for integrations/email.sendEmail.
 *
 * Deliberately no links or buttons: a "reset" email with a link is exactly
 * what phishing imitates, so ours only ever carries a code you type into the
 * app. HTML is table-based with inline styles (what Gmail, Outlook and Apple
 * Mail all render), plus a plain-text part.
 */

const BRAND = 'TripTape';
const INK = '#1B1030';
const MUTED = '#6B6478';
const LINE = '#ECE8F2';
const ACCENT = '#4A1F7A';

const escape = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** The shared frame: brand mark, a heading, the body, a quiet footer. */
function layout({ preheader, heading, bodyHtml }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light only"><title>${escape(heading)}</title></head>
<body style="margin:0;padding:0;background:#F6F4F9;">
<span style="display:none;max-height:0;overflow:hidden;opacity:0;">${escape(preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F6F4F9;">
<tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#FFFFFF;border-radius:20px;border:1px solid ${LINE};">
<tr><td style="padding:32px 32px 0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
<div style="font-size:18px;font-weight:800;letter-spacing:-0.2px;color:${ACCENT};">${BRAND}</div>
<h1 style="margin:24px 0 8px;font-size:22px;line-height:28px;font-weight:700;color:${INK};">${escape(heading)}</h1>
${bodyHtml}
</td></tr>
<tr><td style="padding:24px 32px 32px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
<div style="border-top:1px solid ${LINE};padding-top:16px;font-size:12px;line-height:18px;color:${MUTED};">
${BRAND} will never ask for this code by phone, chat or email. Only type it into the ${BRAND} app.
</div></td></tr>
</table></td></tr></table></body></html>`;
}

const p = (html) => `<p style="margin:0 0 16px;font-size:15px;line-height:22px;color:${MUTED};">${html}</p>`;

/** The 6-digit reset code. */
function resetCodeEmail({ code, minutes }) {
  const spaced = `${code.slice(0, 3)} ${code.slice(3)}`; // easier to read and copy
  return {
    subject: `${code} is your ${BRAND} reset code`,
    text:
      `Your ${BRAND} password reset code is ${code}. It expires in ${minutes} minutes.\n\n` +
      "If you didn't ask to reset your password, ignore this email. Your account is safe and nothing has changed.\n\n" +
      `${BRAND} will never ask for this code by phone, chat or email.`,
    html: layout({
      preheader: `Your code is ${code}. It expires in ${minutes} minutes.`,
      heading: 'Reset your password',
      bodyHtml:
        p(`Enter this code in the ${BRAND} app to choose a new password.`) +
        `<div style="margin:8px 0 20px;padding:18px 0;text-align:center;background:#F6F4F9;border-radius:14px;` +
        `font-family:'SF Mono',Menlo,Consolas,monospace;font-size:32px;font-weight:700;letter-spacing:6px;color:${INK};">` +
        `${escape(spaced)}</div>` +
        p(`It expires in ${minutes} minutes and works once.`) +
        p("Didn't ask for this? Ignore this email. Your account is safe and nothing has changed."),
    }),
  };
}

/** Sent after a reset succeeds, so a takeover doesn't go unnoticed. */
function passwordChangedEmail({ when = new Date() } = {}) {
  const at = when.toLocaleString('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  });
  return {
    subject: `Your ${BRAND} password was changed`,
    text:
      `Your ${BRAND} password was changed on ${at} IST, and every device was signed out.\n\n` +
      `If this was you, there's nothing else to do.\n\n` +
      `If it wasn't you, reset your password now from the ${BRAND} sign-in screen (tap "Forgot password?") ` +
      'and contact us from Settings > Help Center & Support.',
    html: layout({
      preheader: `Your password was changed on ${at} IST.`,
      heading: 'Your password was changed',
      bodyHtml:
        p(
          `Your ${BRAND} password was changed on <strong style="color:${INK};">${escape(at)} IST</strong>, ` +
            'and every device was signed out.'
        ) +
        p("If this was you, there's nothing else to do.") +
        p(
          `<strong style="color:${INK};">Wasn't you?</strong> Reset your password now from the ${BRAND} sign-in ` +
            'screen (tap "Forgot password?") and contact us from Settings &gt; Help Center &amp; Support.'
        ),
    }),
  };
}

module.exports = { resetCodeEmail, passwordChangedEmail };
