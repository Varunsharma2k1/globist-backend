/**
 * Public share links (invite links people open from WhatsApp). Uses
 * PUBLIC_BASE_URL when set; otherwise the request's own host, unless that
 * host is only reachable on this machine/LAN (then there's no web link).
 */
const env = require('../config/env');

const PRIVATE_HOST = /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1)/i;

function requestBase(req) {
  if (!req) return '';
  const host = String(req.get('host') || '');
  if (!host || PRIVATE_HOST.test(host)) return '';
  return `${req.protocol}://${host}`;
}

/** Base URL for web links ('' when none is reachable from other phones). */
const publicBase = (req) => env.plans.publicBaseUrl || requestBase(req);

/**
 * A link that opens the app: appLink('plans/join/abc') -> 'triptape://plans/join/abc'.
 * On the staging server it's 'triptape-staging://…', which opens the Test app.
 */
const appLink = (path = '') => `${env.appScheme}://${path}`;

module.exports = { publicBase, appLink };
