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
 * Staying correct:
 *  - The Like and Comment rows in Mongo remain the truth. flush() recounts
 *    likes and comments from those rows, so even if Redis loses an
 *    increment (e.g. a restart), the next flush puts the exact number back.
 *  - Views have no rows (too many), so they're summed in Redis only; a
 *    Redis restart can lose up to a minute of views. That's acceptable.
 *  - A hash that isn't in Redis yet is filled from the reel's Mongo counts
 *    first, using "set if missing", so two servers doing it at once agree.
 *
 * Availability over consistency (fail open):
 *  - If Redis is down, read() serves the counts saved on the reel in Mongo
 *    (up to a minute old) instead of failing the feed.
 *  - If Redis is down, bump() counts with a plain `$inc` on the reel in
 *    Mongo instead of failing the like. The Like row is already saved, so
 *    the user's like is never lost; only the displayed number may be
 *    slightly off until the next flush recounts it from the rows.
 */
const mongoose = require('mongoose');
const logger = require('../../infra/logger');
const { cache } = require('../../infra/redis');
const Reel = require('./reel.model');
const Like = require('./like.model');
const Comment = require('./comment.model');

const keyFor = (id) => `reel:cnt:v1:${id}`;
const DIRTY = 'reel:cnt:v1:dirty';
const TTL_SEC = 7 * 24 * 3600; // renewed on every change; quiet tapes drop out
const FLUSH_BATCH = 500;

const zero = { likes: 0, comments: 0, views: 0 };
const pick = (r) => ({ likes: r.likes || 0, comments: r.comments || 0, views: r.views || 0 });

/** Counts saved on the reel documents in Mongo (what the last flush wrote). */
async function fromMongo(ids) {
  const rows = await Reel.find({ _id: { $in: ids } })
    .select('likes comments views')
    .lean();
  return new Map(rows.map((r) => [String(r._id), pick(r)]));
}

/**
 * Counts for these reels: Map(id → {likes, comments, views}).
 * Reels without a hash yet are loaded from Mongo and stored.
 * Never fails because of Redis: without it, Mongo's counts are served.
 */
async function read(ids) {
  ids = ids.map(String);
  if (!ids.length) return new Map();

  let live;
  try {
    live = await cache.hashGetMany(ids.map(keyFor));
  } catch (err) {
    logger.warn('counters: Redis unavailable, serving Mongo counts', { err: err.message });
    return fromMongo(ids);
  }

  const out = new Map();
  const missing = [];
  ids.forEach((id, i) => (live[i] ? out.set(id, { ...zero, ...live[i] }) : missing.push(id)));
  if (!missing.length) return out;

  const loaded = await fromMongo(missing);
  // Seeding the hashes is only an optimisation: if it fails, the next read tries again.
  await Promise.all(
    [...loaded].map(([id, counts]) => cache.hashSetIfMissing(keyFor(id), counts, TTL_SEC))
  ).catch(() => {});
  loaded.forEach((counts, id) => out.set(id, counts));
  return out;
}

/**
 * Add `by` to one counter of one reel; returns the new value (never below 0).
 * Never fails because of Redis (see "fail open" at the top).
 */
async function bump(reelId, field, by) {
  const id = String(reelId);
  try {
    await read([id]); // make sure the hash starts from the Mongo count
    const n = await cache.hashIncr(keyFor(id), field, by, TTL_SEC);
    await cache.setAdd(DIRTY, [id]);
    return Math.max(0, n);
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
    await read(ids);
    await Promise.all(ids.map((id) => cache.hashIncr(keyFor(id), 'views', viewsById[id], TTL_SEC)));
    await cache.setAdd(DIRTY, ids);
  } catch (err) {
    // Views have no rows to recount from; dropping a batch while Redis is
    // down is cheaper than 10,000 phones retrying it.
    logger.warn('counters: Redis unavailable, views dropped', { reels: ids.length, err: err.message });
  }
}

/** { reelId: count } of rows per reel, for one batch of ids. */
async function countRows(Model, oids) {
  const rows = await Model.aggregate([
    { $match: { reel: { $in: oids } } },
    { $group: { _id: '$reel', n: { $sum: 1 } } },
  ]);
  return Object.fromEntries(rows.map((r) => [String(r._id), r.n]));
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
    const oids = ids.map((id) => new mongoose.Types.ObjectId(id));

    const [likes, comments, live] = await Promise.all([
      countRows(Like, oids),
      countRows(Comment, oids),
      cache.hashGetMany(ids.map(keyFor)),
    ]);

    const ops = [];
    const fixes = [];
    ids.forEach((id, i) => {
      const exact = { likes: likes[id] || 0, comments: comments[id] || 0 };
      const views = live[i]?.views;
      ops.push({
        updateOne: { filter: { _id: oids[i] }, update: { $set: views == null ? exact : { ...exact, views } } },
      });
      // Correct the live numbers too (only if the hash still exists, so we
      // never create one without its view count).
      if (live[i]) fixes.push(cache.hashSet(keyFor(id), { ...exact, views: live[i].views || 0 }, TTL_SEC));
    });
    await Reel.bulkWrite(ops, { ordered: false });
    await Promise.all(fixes);
    written += ops.length;
  }
  return written;
}

module.exports = { read, bump, addViews, flush };
