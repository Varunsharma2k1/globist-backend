/** Admin sign-in: a random token that lasts 12 hours and can be ended at once. */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const env = require('../../config/env');
const logger = require('../../infra/logger');
const { HttpError } = require('../../shared/http');
const { AdminUser, AdminSession, AdminAction } = require('./admin.models');

const SESSION_MS = 12 * 60 * 60 * 1000;
const PASSWORD = { min: 12, maxBytes: 72 }; // bcrypt ignores bytes beyond 72
const USERNAME_RE = /^[a-z0-9._-]{3,30}$/;
// Same work whether or not the username exists, so timing doesn't reveal it.
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser-not-a-password', env.auth.bcryptRounds);

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const usernameOf = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

const log = (admin, action, { target = '', targetId, details = '' } = {}) =>
  AdminAction.create({ admin: admin.username, action, target, targetId, details });

/** Creates the admin, or gives an existing one a new password and signs them out everywhere. */
async function setPassword(username, password) {
  const name = usernameOf(username);
  if (!USERNAME_RE.test(name)) throw new Error('Username: 3-30 letters, numbers, dots, dashes or underscores');
  if (typeof password !== 'string' || password.length < PASSWORD.min) {
    throw new Error(`Password must be at least ${PASSWORD.min} characters`);
  }
  if (Buffer.byteLength(password) > PASSWORD.maxBytes) throw new Error('Password is too long (72 characters at most)');
  const passwordHash = await bcrypt.hash(password, env.auth.bcryptRounds);
  const admin = await AdminUser.findOneAndUpdate(
    { username: name },
    { $set: { passwordHash } },
    { upsert: true, returnDocument: 'after' }
  );
  await AdminSession.deleteMany({ admin: admin._id });
  return admin;
}

async function login(body, ip) {
  const username = usernameOf(body?.username);
  const password = typeof body?.password === 'string' ? body.password : '';
  const admin = username ? await AdminUser.findOne({ username }).select('+passwordHash') : null;
  const ok = await bcrypt.compare(password, admin?.passwordHash || DUMMY_HASH);
  if (!admin || !ok) {
    logger.warn('[admin] failed sign-in', { ip });
    throw new HttpError(401, 'Incorrect username or password', 'INVALID_CREDENTIALS');
  }
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_MS);
  await AdminSession.create({ admin: admin._id, tokenHash: sha256(token), expiresAt });
  await AdminUser.updateOne({ _id: admin._id }, { $set: { lastLoginAt: new Date() } });
  await log(admin, 'Signed in');
  return { token, expiresAt, username: admin.username };
}

async function requireAdmin(req, res, next) {
  try {
    const [scheme, token] = String(req.headers.authorization || '').split(' ');
    const session =
      scheme === 'Bearer' && token
        ? await AdminSession.findOne({ tokenHash: sha256(token), expiresAt: { $gt: new Date() } }).populate('admin')
        : null;
    if (!session?.admin) throw new HttpError(401, 'Please sign in', 'ADMIN_SIGN_IN');
    req.admin = session.admin;
    req.adminSession = session._id;
    next();
  } catch (err) {
    next(err);
  }
}

const logout = (sessionId) => AdminSession.deleteOne({ _id: sessionId });

module.exports = { setPassword, login, logout, requireAdmin, log, usernameOf };
