/**
 * Who is online right now — one place for every module to ask.
 *
 * A user is online while at least one of their devices has the app open
 * (an open chat socket), on ANY server instance.
 *
 * How it's stored:
 *   - Every server counts its own open sockets per user in memory (`local`).
 *   - Without Redis (dev, one server) that map is the whole answer.
 *   - With Redis (several servers behind the load balancer) each server also
 *     writes, for every user it holds, "still here until <time>":
 *
 *       presence:u:<userId>   hash        { <serverId>: <expiresAtMs> }
 *       presence:all          sorted set  userId -> expiresAtMs  (for "everyone online")
 *
 *     and renews those entries every 30 s. If a server crashes it stops
 *     renewing, so its users drop off on their own after 90 s.
 *
 * All functions are async. If Redis fails, we answer from this server's
 * own map instead of throwing: presence is nice-to-have, never worth an error.
 */
const os = require('os');
const crypto = require('crypto');
const { getRedis } = require('../../infra/redis');
const logger = require('../../infra/logger');

const RENEW_EVERY_MS = 30 * 1000;
const ENTRY_LIFETIME_MS = 90 * 1000; // 3 missed renewals = gone

// Unique per running process, so two servers never overwrite each other.
const SERVER_ID = `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;
const userKey = (userId) => `presence:u:${userId}`;
const ALL_KEY = 'presence:all';

const local = new Map(); // userId -> open sockets on THIS server

/** Run `fn(redis)`; without Redis, or if it fails, return `fallback()` instead. */
async function withRedis(fn, fallback) {
  const redis = getRedis();
  if (!redis) return fallback();
  try {
    return await fn(redis);
  } catch (err) {
    logger.warn('presence: redis failed, using this server only', { err: err.message });
    return fallback();
  }
}

/** Write / renew "this server has these users, until now + 90 s". */
function markHere(redis, userIds) {
  const until = Date.now() + ENTRY_LIFETIME_MS;
  const p = redis.pipeline();
  for (const id of userIds) {
    p.hset(userKey(id), SERVER_ID, until);
    p.pexpire(userKey(id), ENTRY_LIFETIME_MS);
    p.zadd(ALL_KEY, until, id);
  }
  return p.exec();
}

/** For each id: does any server still have a fresh entry for it? */
async function freshInRedis(redis, userIds) {
  const p = redis.pipeline();
  userIds.forEach((id) => p.hgetall(userKey(id)));
  const results = await p.exec();
  const now = Date.now();
  return results.map(([err, servers]) => {
    if (err) throw err;
    return Object.values(servers || {}).some((until) => Number(until) > now);
  });
}

// Renew this server's entries in the background (and drop expired ones
// from the "everyone online" list). unref(): never keeps the process alive.
setInterval(() => {
  withRedis(
    async (redis) => {
      if (local.size) await markHere(redis, [...local.keys()]);
      await redis.zremrangebyscore(ALL_KEY, '-inf', Date.now());
    },
    () => {}
  );
}, RENEW_EVERY_MS).unref();

/** A device connected. Resolves true if the user just came online (everywhere). */
async function connected(userId) {
  const id = String(userId);
  // Count first, before any await, so a quick disconnect can't get ahead of us.
  const n = (local.get(id) || 0) + 1;
  local.set(id, n);
  if (n > 1) return false; // already online through this server

  return withRedis(
    async (redis) => {
      const [wasOnline] = await freshInRedis(redis, [id]); // maybe on another server
      await markHere(redis, [id]);
      return !wasOnline;
    },
    () => true
  );
}

/** A device disconnected. Resolves true if the user just went offline (everywhere). */
async function disconnected(userId) {
  const id = String(userId);
  const n = (local.get(id) || 1) - 1;
  if (n > 0) {
    local.set(id, n);
    return false; // still has another device open here
  }
  local.delete(id);

  return withRedis(
    async (redis) => {
      await redis.hdel(userKey(id), SERVER_ID);
      const [stillOnline] = await freshInRedis(redis, [id]); // other servers?
      if (!stillOnline) await redis.zrem(ALL_KEY, id);
      return !stillOnline;
    },
    () => true
  );
}

/** Of these user ids, the ones online right now. */
async function whoIsOnline(userIds) {
  const ids = userIds.map(String);
  if (!ids.length) return [];
  const here = () => ids.filter((id) => local.has(id));
  return withRedis(async (redis) => {
    const fresh = await freshInRedis(redis, ids);
    return ids.filter((id, i) => fresh[i] || local.has(id));
  }, here);
}

/** Every online user id (all servers). */
async function onlineUserIds() {
  const here = () => [...local.keys()];
  return withRedis(async (redis) => {
    const ids = await redis.zrangebyscore(ALL_KEY, Date.now(), '+inf');
    return [...new Set([...ids, ...here()])];
  }, here);
}

module.exports = { connected, disconnected, whoIsOnline, onlineUserIds };
