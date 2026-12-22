/**
 * Redis (HLD L3 cache, counters, seat holds, rate limits, BullMQ).
 *
 * Without REDIS_URL, `cache` falls back to an in-process Map with TTLs so
 * single-server dev behaves the same. The fallback is NOT shared across
 * instances — set REDIS_URL before running more than one server.
 */
const env = require('../config/env');
const logger = require('./logger');

let client = null;

function getRedis() {
  if (!env.features.redis) return null;
  if (!client) {
    const Redis = require('ioredis');
    client = new Redis(env.redis.url, {
      maxRetriesPerRequest: 3,
      lazyConnect: false,
      // If Redis is slow or unreachable, give up quickly instead of making
      // the request wait: a cache miss is better than a hanging API.
      //  - while disconnected, commands fail at once (no queueing them up);
      //  - while connected, a command that takes over 2 s fails.
      enableOfflineQueue: false,
      connectTimeout: 5000,
      commandTimeout: 2000,
    });
    client.on('error', (err) => logger.warn('redis error', { err: err.message }));
    defineScripts(client);
  }
  return client;
}

/**
 * Small Lua scripts, added as extra commands on the client. Redis runs a
 * script as ONE step (nothing else runs in between), so a check and a write
 * can't be split by another server's command, and it costs one round trip.
 * ioredis sends each script once and then refers to it by its hash.
 */
function defineScripts(r) {
  // INCRBY, and set the TTL only if the key has none yet. Doing it in two
  // separate commands could leave a counter with no TTL forever (if the
  // second one fails), and Redis is set to never evict keys.
  r.defineCommand('incrbyWithTtl', {
    numberOfKeys: 1,
    lua: `local n = redis.call('INCRBY', KEYS[1], ARGV[1])
if redis.call('TTL', KEYS[1]) == -1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
return n`,
  });
  // HINCRBY only if the hash already exists, renewing its TTL. Returns nil
  // (null in JS) for a missing hash, which is left missing: a counter hash
  // must start from the saved counts, never from a lone field.
  r.defineCommand('hincrbyIfExists', {
    numberOfKeys: 1,
    lua: `if redis.call('EXISTS', KEYS[1]) == 0 then return false end
local n = redis.call('HINCRBY', KEYS[1], ARGV[1], ARGV[2])
redis.call('EXPIRE', KEYS[1], ARGV[3])
return n`,
  });
}

/** BullMQ needs its own connections with maxRetriesPerRequest: null. */
function newBullConnection() {
  if (!env.features.redis) return null;
  const Redis = require('ioredis');
  const conn = new Redis(env.redis.url, { maxRetriesPerRequest: null });
  conn.on('error', (err) => logger.warn('redis (queue) error', { err: err.message }));
  return conn;
}

// ── In-memory fallback ────────────────────────────────────────
const mem = new Map(); // key -> { v, exp }
const memGet = (k) => {
  const e = mem.get(k);
  if (!e) return null;
  if (e.exp && e.exp < Date.now()) {
    mem.delete(k);
    return null;
  }
  return e.v;
};

const jitter = (ttl) => Math.round(ttl * (0.9 + Math.random() * 0.2));

/** Small key/value API used by modules; works with or without Redis. */
const cache = {
  async get(key) {
    const r = getRedis();
    const raw = r ? await r.get(key) : memGet(key);
    if (raw == null) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  },
  async set(key, value, ttlSec) {
    const raw = JSON.stringify(value);
    const ttl = ttlSec ? jitter(ttlSec) : 0;
    const r = getRedis();
    if (r) return ttl ? r.set(key, raw, 'EX', ttl) : r.set(key, raw);
    mem.set(key, { v: raw, exp: ttl ? Date.now() + ttl * 1000 : 0 });
  },
  async del(...keys) {
    if (!keys.length) return 0;
    const r = getRedis();
    if (r) return r.del(...keys);
    keys.forEach((k) => mem.delete(k));
  },
  /** SET NX EX — the HLD seat-hold / lock primitive. Returns true if acquired. */
  async setNx(key, value, ttlSec) {
    const r = getRedis();
    if (r) return (await r.set(key, JSON.stringify(value), 'EX', ttlSec, 'NX')) === 'OK';
    if (memGet(key) != null) return false;
    mem.set(key, { v: JSON.stringify(value), exp: Date.now() + ttlSec * 1000 });
    return true;
  },
  /** Add `by` to a counter. `ttlSec` is set when the counter is created (later calls keep it). */
  async incr(key, by = 1, ttlSec) {
    const r = getRedis();
    if (r) {
      if (!ttlSec) return r.incrby(key, by);
      return Number(await r.incrbyWithTtl(key, by, ttlSec)); // one atomic step, see defineScripts
    }
    const n = (Number(memGet(key)) || 0) + by;
    const prev = mem.get(key);
    mem.set(key, { v: String(n), exp: prev?.exp || (ttlSec ? Date.now() + ttlSec * 1000 : 0) });
    return n;
  },
  /** Read-and-reset a counter (used by the counter-flush worker). */
  async getDel(key) {
    const r = getRedis();
    if (r) return Number(await r.getdel(key)) || 0;
    const v = Number(memGet(key)) || 0;
    mem.delete(key);
    return v;
  },
  async keys(pattern) {
    const r = getRedis();
    if (r) {
      const out = [];
      let cursor = '0';
      do {
        const [next, batch] = await r.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
        cursor = next;
        out.push(...batch);
      } while (cursor !== '0');
      return out;
    }
    const re = new RegExp(
      '^' +
        pattern
          .split('*')
          .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
          .join('.*') +
        '$'
    );
    return [...mem.keys()].filter((k) => re.test(k) && memGet(k) != null);
  },
};

// ── Data structures (feed index, reel cards, live counters) ──────
// Each method works on real Redis, or on the in-memory fallback (same
// behaviour, one process only), so dev and tests run the same code.

const parse = (raw) => {
  if (raw == null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

/** Run a pipeline (many commands, one round trip); throw if any command failed. */
async function run(pipeline) {
  const results = await pipeline.exec();
  const failed = results.find(([err]) => err);
  if (failed) throw failed[0];
  return results.map(([, value]) => value);
}

/** In-memory fallback: the JS object stored at `key`, created if missing. */
function memObject(key, make) {
  let v = memGet(key);
  if (v == null || typeof v !== 'object') {
    v = make();
    mem.set(key, { v, exp: 0 });
  }
  return v;
}
function memExpire(key, ttlSec) {
  const e = mem.get(key);
  if (e && ttlSec) e.exp = Date.now() + ttlSec * 1000;
}

Object.assign(cache, {
  /** SET NX EX for many keys in one round trip: true for each key that was set (was free). */
  async setNxMany(keys, ttlSec) {
    if (!keys.length) return [];
    const r = getRedis();
    if (!r) return Promise.all(keys.map((k) => cache.setNx(k, 1, ttlSec)));
    const p = r.pipeline();
    keys.forEach((k) => p.set(k, '1', 'EX', ttlSec, 'NX'));
    return (await run(p)).map((res) => res === 'OK');
  },

  // ── Many string keys at once ──
  async getMany(keys) {
    if (!keys.length) return [];
    const r = getRedis();
    const raws = r ? await r.mget(...keys) : keys.map(memGet);
    return raws.map(parse);
  },
  /** entries: [[key, value], …], all with the same TTL. */
  async setMany(entries, ttlSec) {
    if (!entries.length) return;
    const r = getRedis();
    if (!r) {
      for (const [k, v] of entries) await cache.set(k, v, ttlSec);
      return;
    }
    const p = r.pipeline();
    for (const [k, v] of entries) p.set(k, JSON.stringify(v), 'EX', jitter(ttlSec));
    await run(p);
  },

  // ── Ordered list of strings ──
  // A Redis sorted set where every score is 0, so members are kept in
  // alphabetical order of the string itself. Members like
  // "<13-digit ms>:<id>" therefore sort by time, then by id.
  async listAdd(key, members) {
    if (!members.length) return;
    const r = getRedis();
    if (r) return r.zadd(key, ...members.flatMap((m) => [0, m]));
    const list = memObject(key, () => ({ items: [] }));
    list.items = [...new Set([...list.items, ...members])].sort();
  },
  async listRemove(key, members) {
    if (!members.length) return;
    const r = getRedis();
    if (r) return r.zrem(key, ...members);
    const list = memObject(key, () => ({ items: [] }));
    const drop = new Set(members);
    list.items = list.items.filter((m) => !drop.has(m));
  },
  /** Up to `count` members that sort before `below` (all if null), largest first. */
  async listBelow(key, below, count) {
    const r = getRedis();
    if (r) return r.zrevrangebylex(key, below ? `(${below}` : '+', '-', 'LIMIT', 0, count);
    const items = memGet(key)?.items || [];
    return items
      .filter((m) => below == null || m < below)
      .slice(-count)
      .reverse();
  },
  async listSize(key) {
    const r = getRedis();
    if (r) return r.zcard(key);
    return memGet(key)?.items?.length || 0;
  },
  /** Drop the smallest members so at most `n` remain. */
  async listKeepLargest(key, n) {
    const r = getRedis();
    if (r) return r.zremrangebyrank(key, 0, -(n + 1));
    const list = memGet(key);
    if (list?.items) list.items = list.items.slice(-n);
  },

  // ── Hashes of numbers (live counters) ──
  /** Read many hashes; each is an object of numbers, or null if missing. */
  async hashGetMany(keys) {
    if (!keys.length) return [];
    const r = getRedis();
    const toNumbers = (h) =>
      h && Object.keys(h).length ? Object.fromEntries(Object.entries(h).map(([f, v]) => [f, Number(v)])) : null;
    if (!r) return keys.map((k) => toNumbers(memGet(k)?.fields));
    const p = r.pipeline();
    keys.forEach((k) => p.hgetall(k));
    return (await run(p)).map(toNumbers);
  },
  /** Set each field only if the hash doesn't have it yet (HSETNX). */
  async hashSetIfMissing(key, fields, ttlSec) {
    const r = getRedis();
    if (!r) {
      const h = memObject(key, () => ({ fields: {} }));
      for (const [f, v] of Object.entries(fields)) if (!(f in h.fields)) h.fields[f] = Number(v);
      memExpire(key, ttlSec);
      return;
    }
    const p = r.pipeline();
    for (const [f, v] of Object.entries(fields)) p.hsetnx(key, f, v);
    if (ttlSec) p.expire(key, ttlSec);
    await run(p);
  },
  /** Overwrite fields. */
  async hashSet(key, fields, ttlSec) {
    const r = getRedis();
    if (!r) {
      const h = memObject(key, () => ({ fields: {} }));
      Object.assign(h.fields, fields);
      memExpire(key, ttlSec);
      return;
    }
    const p = r.pipeline();
    p.hset(key, fields);
    if (ttlSec) p.expire(key, ttlSec);
    await run(p);
  },
  /**
   * For each [key, field, by]: add `by` to that field of the hash, but ONLY
   * if the hash already exists (a missing one stays missing), renewing its
   * TTL. All in one round trip. Returns the new values, null where the hash
   * was missing.
   */
  async hashIncrExisting(items, ttlSec) {
    if (!items.length) return [];
    const r = getRedis();
    if (!r) {
      return items.map(([key, field, by]) => {
        const h = memGet(key);
        if (!h?.fields) return null;
        h.fields[field] = (Number(h.fields[field]) || 0) + by;
        memExpire(key, ttlSec);
        return h.fields[field];
      });
    }
    const p = r.pipeline();
    for (const [key, field, by] of items) p.hincrbyIfExists(key, field, by, ttlSec);
    return (await run(p)).map((n) => (n == null ? null : Number(n)));
  },
  /** Add `by` to one field; returns the new value. Also renews the TTL. */
  async hashIncr(key, field, by, ttlSec) {
    const r = getRedis();
    if (!r) {
      const h = memObject(key, () => ({ fields: {} }));
      h.fields[field] = (Number(h.fields[field]) || 0) + by;
      memExpire(key, ttlSec);
      return h.fields[field];
    }
    const p = r.pipeline();
    p.hincrby(key, field, by);
    if (ttlSec) p.expire(key, ttlSec);
    const [n] = await run(p);
    return Number(n);
  },

  // ── Sets (e.g. "which reels have counter changes to save") ──
  async setAdd(key, members) {
    if (!members.length) return;
    const r = getRedis();
    if (r) return r.sadd(key, ...members);
    const set = memObject(key, () => ({ members: new Set() }));
    members.forEach((m) => set.members.add(m));
  },
  /** Remove and return up to `count` members. */
  async setPop(key, count) {
    const r = getRedis();
    if (r) return (await r.spop(key, count)) || [];
    const set = memGet(key)?.members;
    if (!set) return [];
    const out = [...set].slice(0, count);
    out.forEach((m) => set.delete(m));
    return out;
  },
});

/**
 * Cache-aside helper: read, else compute + store.
 *
 * The cache is only a speed-up, so if Redis is down or slow the request
 * still works: a failed read is treated as a miss (compute from the DB) and
 * a failed write is just logged.
 *
 * One compute at a time per key (per server). When a popular key expires,
 * hundreds of requests can miss it in the same instant, and each would run
 * the same database query (a "cache stampede"). Instead, the first one runs
 * `compute` and the others wait for its answer. Each waiter gets its own
 * JSON copy, exactly what a cache hit would have given it, so no caller can
 * change another caller's object.
 */
const computing = new Map(); // key -> Promise of the value being computed in this process

async function remember(key, ttlSec, compute) {
  let hit = null;
  try {
    hit = await cache.get(key);
  } catch (err) {
    logger.warn('cache read failed, using the database', { key, err: err.message });
  }
  if (hit != null) return hit;

  if (computing.has(key)) {
    const value = await computing.get(key);
    return value == null ? value : JSON.parse(JSON.stringify(value));
  }
  const job = (async () => {
    const value = await compute();
    if (value != null) {
      try {
        await cache.set(key, value, ttlSec);
      } catch (err) {
        logger.warn('cache write failed', { key, err: err.message });
      }
    }
    return value;
  })().finally(() => computing.delete(key));
  computing.set(key, job);
  return job;
}

/**
 * Wait (at most `timeoutMs`) until the Redis connection is up. Call once at
 * startup, before serving requests: commands sent before that fail at once
 * (enableOfflineQueue is off so a Redis outage never makes requests wait).
 * If Redis doesn't come up in time we carry on; the cache falls back to the
 * database and ioredis keeps reconnecting in the background.
 */
async function whenReady(timeoutMs = 5000) {
  const r = getRedis();
  if (!r || r.status === 'ready') return true;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      r.off('ready', onReady);
      logger.warn(`redis not ready after ${timeoutMs} ms, starting without it`);
      resolve(false);
    }, timeoutMs);
    function onReady() {
      clearTimeout(timer);
      resolve(true);
    }
    r.once('ready', onReady);
  });
}

async function health() {
  if (!env.features.redis) return 'disabled (in-memory fallback)';
  return (await getRedis().ping()) === 'PONG' ? 'ok' : 'error';
}

async function close() {
  if (client) await client.quit();
  client = null;
}

module.exports = {
  getRedis,
  newBullConnection,
  cache,
  remember,
  whenReady,
  health,
  close,
  enabled: () => env.features.redis,
};
