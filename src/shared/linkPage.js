/**
 * Tiny HTML page for invite-link web fallbacks (/j plans, /p passes). Tries
 * to open the app, else explains. Strict CSP: the only script is the
 * one-line redirect (fresh nonce per response); no external resources.
 * Everything written into the page is HTML-escaped.
 */
const crypto = require('crypto');

const esc = (s) =>
  String(s || '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );

function render({ title, body, deepLink, nonce }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)} · TripTape</title>
<style>body{margin:0;font:16px/1.5 -apple-system,system-ui,sans-serif;background:#F7F5FA;color:#3B2E4F;display:flex;min-height:100vh;align-items:center;justify-content:center}
main{max-width:360px;padding:32px 24px;text-align:center}h1{font-size:26px;margin:0 0 8px}p{margin:0 0 20px;color:#6B6478}
a.b{display:inline-block;background:#3B2E4F;color:#fff;text-decoration:none;padding:14px 26px;border-radius:999px;font-weight:600}</style></head>
<body><main>${body}${deepLink ? `<a class="b" href="${esc(deepLink)}">Open in TripTape</a>` : ''}</main>
${deepLink ? `<script nonce="${nonce}">location.href=${JSON.stringify(deepLink)};</script>` : ''}</body></html>`;
}

/** Sends the page with locked-down headers. */
function sendLinkPage(res, { status = 200, title, body, deepLink }) {
  const nonce = crypto.randomBytes(16).toString('base64');
  res.set({
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex',
  });
  res.status(status).type('html').send(render({ title, body, deepLink, nonce }));
}

module.exports = { esc, sendLinkPage };
