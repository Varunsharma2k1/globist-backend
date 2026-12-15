/**
 * Guards content-admin routes with the ADMIN_API_KEY env var, sent as the
 * X-Admin-Key header. There are no admin accounts yet; this is the simple
 * stand-in. Closed entirely when the key is unset (or shorter than 16 chars).
 */
const crypto = require('crypto');
const env = require('../../config/env');

const sameKey = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};

module.exports = function adminKey(req, res, next) {
  if (!env.features.adminApi) return res.status(403).json({ message: 'Admin API is off (set ADMIN_API_KEY)' });
  const given = req.headers['x-admin-key'];
  if (!given || !sameKey(given, env.admin.apiKey)) return res.status(401).json({ message: 'Wrong admin key' });
  next();
};
