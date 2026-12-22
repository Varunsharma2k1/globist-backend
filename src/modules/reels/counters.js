/**
 * Live like / comment / view counts for tapes (HLD: "counters: INCR → flush").
 *
 * Why: before this, every like ran `$inc` on the reel's own document. A
 * viral tape means thousands of writes queued on ONE document. Now:
 *
 *   like / comment / view  →  Redis hash  reel:cnt:v1:{id} = {likes, comments, views}
 *                              + the id goes in the "dirty" set
 *   every 60 s (worker)    →  flush(): write the dirty reels' counts to Mongo
 *
 * The Redis hash is the number people see. Mongo catches up within a minute
 * (trending, region pages and other Mongo queries read it from there).
 *
 * A like costs ONE Redis round trip: "add 1 if the hash exists" (a small
 * script, see infra/redis.js) and "mark dirty" are sent together. Only a
 * tape with no hash yet (quiet for a week, or Redis restarted) first loads
 * its counts from Mongo, using "set if missing", so two servers doing it at
 * once agree. A hash is never created from a single field: that would show
 * 0 views until the flush, and the flush would then save that 0.
 *
 * Staying correct:
 *  - The Like and Comment rows in Mongo remain the truth. The counts only
 *    change when a row is really added or removed, so Redis rarely drifts.
 *    When it does (a Redis restart loses the last minute, a crash between
 *    saving the row and counting it), flush() recounts the rows and fixes
 *    it. Recounting a tape with millions of likes is a big query, so each
 *    tape is recounted at most once an hour (RECOUNT_EVERY_SEC); in between,
 *    the flush saves Redis's numbers.
 *  - Views have no rows (too many), so they're summed in Redis only; a
 *    Redis restart can lose up to a minute of views. That's acceptable.
 *
 * Availability over consistency (fail open):
 *  - If Redis is down, read() serves the counts saved on the reel in Mongo
 *    (up to a minute old) instead of failing the feed.
 *  - If Redis is down, bump() counts with a plain `$inc` on the reel in
 *    Mongo instead of failing the like. The Like row is already saved, so
 *    the user's like is never lost; only the displayed number may be
 *    slightly off until the next recount.
 */
const mongoose = require('mongoose');
const logger = require('../../infra/logger');
const { cache } = require('../../infra/redis');
const Reel = require('./reel.model');
const Like = require('./like.model');
const Comment = require('./comment.model');

const keyFor = (id) => `reel:cnt:v1:${id}`;
const recountKeyFor = (id) => `reel:cnt:v1:recounted:${id}`; // exists = recounted in the last hour
const DIRTY = 'reel:cnt:v1:dirty';
const TTL_SEC = 7 * 24 * 3600; // renewed on every change; quiet tapes drop out
const RECOUNT_EVERY_SEC = 3600;
const FLUSH_BATCH = 500;

const zero = { likes: 0, comments: 0, views: 0 };
const pick = (r) => ({ likes: r.likes || 0, comments: r.comments || 0, views: r.views || 0 });
const toOid = (id) => new mongoose.Types.ObjectId(id);

/** Counts saved on the reel documents in Mongo (what the last flush wrote). */
async function fromMongo(ids) {
  const rows = await Reel.find({ _id: { $in: ids } })
    .select('likes comments views')
    .lean();
  return new Map(rows.map((r) => [String(r._id), pick(r)]));
}

/** Store loaded counts as live hashes, each field only if missing. Throws if Redis fails. */
function storeIfMissing(loaded) {
  return Promise.all([...loaded].map(([id, counts]) => cache.hashSetIfMissing(keyFor(id), counts, TTL_SEC)));
}

/**
 * Counts for these reels: Map(id → {likes, comments, views}).
 * Reels without a hash yet are loaded from Mongo and stored.
 * Never fails because of Redis: without it, Mongo's counts are served, or
 * with `mongoFallback: false` an empty Map (for callers that already hold
 * the reels' Mongo counts and don't need them read twice).
 */
async function read(ids, { mongoFallback = true } = {}) {
  ids = ids.map(String);
  if (!ids.length) return new Map();

  let live;
  try {
    live = await cache.hashGetMany(ids.map(keyFor));
  } catch (err) {
    logger.warn('counters: Redis unavailable, serving Mongo counts', { err: err.message });
    return mongoFallback ? fromMongo(ids) : new Map();
  }

  const out = new Map();
  const missing = [];
  ids.forEach((id, i) => (live[i] ? out.set(id, { ...zero, ...live[i] }) : missing.push(id)));
  if (!missing.length) return out;

  const loaded = await fromMongo(missing);
  // Storing them is only an optimisation: if it fails, the next read tries again.
  await storeIfMissing(loaded).catch(() => {});
  loaded.forEach((counts, id) => out.set(id, counts));
  return out;
}

/**
 * Add to counters in Redis. `adds` = [[reelId, field, by], …].
 * Returns the new values in the same order (null for a reel not in Mongo).
 * Throws if Redis is unavailable (the callers decide what to do then).
 */
async function addLive(adds) {
  const ids = [...new Set(adds.map(([id]) => id))];
  const items = adds.map(([id, field, by]) => [keyFor(id), field, by]);
  // Both commands go out together: one round trip.
  const [values] = await Promise.all([cache.hashIncrExisting(items, TTL_SEC), cache.setAdd(DIRTY, ids)]);

  const missingAt = values.map((v, i) => (v == null ? i : -1)).filter((i) => i >= 0);
  if (!missingAt.length) return values;

  // No hash yet for some reels: start them from Mongo's counts, then add.
  const missingIds = [...new Set(missingAt.map((i) => adds[i][0]))];
  await storeIfMissing(await fromMongo(missingIds));
  const retried = await cache.hashIncrExisting(
    missingAt.map((i) => items[i]),
    TTL_SEC
  );
  missingAt.forEach((at, j) => (values[at] = retried[j]));
  return values;
}

/**
 * Add `by` to one counter of one reel; returns the new value (never below 0).
 * Never fails because of Redis (see "fail open" at the top).
 */
async function bump(reelId, field, by) {
  const id = String(reelId);
  try {
    const [n] = await addLive([[id, field, by]]);
    return Math.max(0, n || 0);
  } catch (err) {
    logger.warn('counters: Redis unavailable, counting in Mongo', { field, err: err.message });
    // Slower under heavy load (one document takes every write), but it only
    // happens while Redis is down, and an answer beats an error.
    const reel = await Reel.findByIdAndUpdate(id, { $inc: { [field]: by } }, { new: true })
      .select(field)
      .lean();
    return Math.max(0, reel?.[field] || 0);
  }
}

/** Views from the app's batches: { reelId: howMany }. */
async function addViews(viewsById) {
  const ids = Object.keys(viewsById);
  if (!ids.length) return;
  try {
    await addLive(ids.map((id) => [id, 'views', viewsById[id]]));
  } catch (err) {
    // Views have no rows to recount from; dropping a batch while Redis is
    // down is cheaper than 10,000 phones retrying it.
    logger.warn('counters: Redis unavailable, views dropped', { reels: ids.length, err: err.message });
  }
}

/** { reelId: count } of rows per reel, for one batch of ids. */
async function countRows(Model, oids) {
  if (!oids.length) return {};
  const rows = await Model.aggregate([
    { $match: { reel: { $in: oids } } },
    { $group: { _id: '$reel', n: { $sum: 1 } } },
  ]);
  return Object.fromEntries(rows.map((r) => [String(r._id), r.n]));
}

/** Of these reels, the ones not recounted in the last hour (and mark them as recounted now). */
async function dueForRecount(ids) {
  const won = await cache.setNxMany(ids.map(recountKeyFor), RECOUNT_EVERY_SEC);
  return ids.filter((_, i) => won[i]);
}

/** Save one batch of dirty reels to Mongo. Returns how many were written. */
async function flushBatch(ids) {
  const allLive = await cache.hashGetMany(ids.map(keyFor));
  // Only reels with live numbers have anything to save. (An id with no hash
  // is a tape that doesn't exist, e.g. a made-up id sent as a "view": skip
  // it, so junk ids never cost a database write or a Redis key.)
  const live = new Map();
  ids.forEach((id, i) => allLive[i] && live.set(id, allLive[i]));
  const ready = [...live.keys()];

  const recounted = new Set(await dueForRecount(ready));
  const dueOids = [...recounted].map(toOid);
  const [likes, comments] = await Promise.all([countRows(Like, dueOids), countRows(Comment, dueOids)]);

  const ops = [];
  const fixes = []; // [key, field, difference] to correct live numbers
  for (const id of ready) {
    const now = live.get(id);
    const counts = pick(now);
    if (recounted.has(id)) {
      counts.likes = likes[id] || 0;
      counts.comments = comments[id] || 0;
      // Correct Redis by the DIFFERENCE, not by overwriting it, so a like
      // that lands while we work isn't wiped out.
      for (const f of ['likes', 'comments']) {
        const diff = counts[f] - (now[f] || 0);
        if (diff) fixes.push([keyFor(id), f, diff]);
      }
    }
    ops.push({ updateOne: { filter: { _id: toOid(id) }, update: { $set: counts } } });
  }

  if (ops.length) await Reel.bulkWrite(ops, { ordered: false });
  await cache.hashIncrExisting(fixes, TTL_SEC);
  return ops.length;
}

/**
 * Worker job (every 60 s): save the counts of every reel that changed.
 * Returns how many reels were written.
 */
async function flush() {
  let written = 0;
  for (;;) {
    const ids = (await cache.setPop(DIRTY, FLUSH_BATCH)).filter((id) => mongoose.isValidObjectId(id));
    if (!ids.length) break;
    try {
      written += await flushBatch(ids);
    } catch (err) {
      // Mongo (or Redis) failed half way: put the ids back so the next run
      // saves them, instead of losing their views.
      await cache.setAdd(DIRTY, ids).catch(() => {});
      throw err;
    }
  }
  return written;
}

/** Make the next flush recount these reels from their rows (tests, repair scripts). */
async function recountSoon(ids) {
  ids = ids.map(String);
  await cache.del(...ids.map(recountKeyFor));
  await cache.setAdd(DIRTY, ids); // so the next flush looks at them at all
}

module.exports = { read, bump, addViews, flush, recountSoon };
