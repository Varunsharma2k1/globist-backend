/**
 * GET /j/:token: the web fallback for an invite link. Tries to open the app
 * (triptape://plans/join/<token>) and otherwise explains how to join. Shows
 * only the plan's name and owner's first name, HTML-escaped, never members.
 * Strict CSP: the only script is the one-line redirect (allowed by a fresh
 * nonce per response); no external resources. The token is regex-checked
 * (base64url) before it's ever written into the page.
 */
const crypto = require('crypto');
const express = require('express');
const rateLimit = require('../../shared/middleware/rateLimit');
const invites = require('./plans.invites');

const router = express.Router();
const esc = (s) =>
  String(s || '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );

function page({ title, body, deepLink, nonce }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)} · TripTape</title>
<style>body{margin:0;font:16px/1.5 -apple-system,system-ui,sans-serif;background:#F7F5FA;color:#3B2E4F;display:flex;min-height:100vh;align-items:center;justify-content:center}
main{max-width:360px;padding:32px 24px;text-align:center}h1{font-size:26px;margin:0 0 8px}p{margin:0 0 20px;color:#6B6478}
a.b{display:inline-block;background:#3B2E4F;color:#fff;text-decoration:none;padding:14px 26px;border-radius:999px;font-weight:600}</style></head>
<body><main>${body}${deepLink ? `<a class="b" href="${esc(deepLink)}">Open in TripTape</a>` : ''}</main>
${deepLink ? `<script nonce="${nonce}">location.href=${JSON.stringify(deepLink)};</script>` : ''}</body></html>`;
}

router.get('/:token', rateLimit({ name: 'plan-join-page', max: 30, windowSec: 600 }), async (req, res) => {
  const nonce = crypto.randomBytes(16).toString('base64');
  res.set({
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex',
  });
  try {
    const info = await invites.preview(req.params.token);
    const owner = esc(String(info.ownerName).split(' ')[0]);
    const deepLink = `triptape://plans/join/${req.params.token}`;
    res.type('html').send(
      page({
        title: info.title,
        nonce,
        deepLink,
        body: `<h1>${esc(info.title)}</h1><p>${owner} invited you to plan this trip together on TripTape${
          info.full ? ', but the group is full' : ''
        }. Open the link on your phone with TripTape installed.</p>`,
      })
    );
  } catch (err) {
    res
      .status(err.status || 500)
      .type('html')
      .send(
        page({
          title: 'Invite',
          nonce,
          body: `<h1>Invite unavailable</h1><p>${esc(err.status ? err.message : 'Something went wrong')}</p>`,
        })
      );
  }
});

module.exports = router;
