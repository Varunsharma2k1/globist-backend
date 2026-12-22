/**
 * The feed index: the IDs of the newest playable reels, in feed order, in
 * Redis. A feed page is "the next 10 IDs after the cursor", read straight
 * from here without touching Mongo.
 *
 * Each entry is the string "<createdAt in ms, 13 digits>:<reel id>", e.g.
 *   "1767225600000:6754a1b2c3d4e5f6a7b8c9d0"
 * Stored in a Redis sorted set with every score 0, entries are kept in
 * alphabetical order, which for these strings is exactly the feed order
 * (by time, then by id for reels saved in the same millisecond). The
 * cursor the app sends maps straight to an entry, so paging is exact.
 *
 * Keeping it right:
 *  - A reel that becomes playable is added at once (add).
 *  - A deleted reel is removed (remove), and the feed also drops IDs whose
 *    reel turns out to be gone when it fetches the cards.
 *  - Every 10 minutes the newest reels are re-added from Mongo (refill),
 *    which repairs anything a hook missed (seed scripts, a crash). If Redis
 *    restarts empty, the first feed request refills it. Refill only ever
 *    ADDS, so it can't race with a reel being added at the same moment.
 *  - Only the newest `env.feed.indexSize` (1000) reels are kept. Pages older
 *    than that come from Mongo (see feed.service.js).
 *
 * A one-second copy in each server's memory: the first pages are the same
 * for everyone, so at high traffic thousands of requests a second would all
 * read this ONE Redis key (a "hot key": one Redis server takes it all, and
 * adding servers doesn't help). With the copy, each API server reads a page
 * from Redis about once a second. A tape posted through this server clears
 * the copy at once; other servers show it within a second.
 */
const env = require('../../config/env');
const logger = require('../../infra/logger');
const { cache } = require('../../infra/redis');
const { READ_REPLICA } = require('../../infra/mongo');
const Reel = require('../reels/reel.model');
const { PLAYABLE } = require('../reels/reels.service');

const KEY = 'feed:index:v1';
const BUILT_KEY = 'feed:index:v1:filled'; // exists while the index is fresh
const LOCK_KEY = 'feed:index:v1:lock'; // one server refills at a time
const REFILL_EVERY_SEC = 600;
const size = () => env.feed.indexSize;

// The in-memory copy: "<cursor entry>|<count>" → { at, value }.
const LOCAL_MS = 1000;
const LOCAL_MAX = 1000; // different cursors kept at once; past that, start over
const local = new Map();
function localGet(key) {
  const hit = local.get(key);
  return hit && Date.now() - hit.at < LOCAL_MS ? hit.value : null;
}
function localSet(key, value) {
  if (local.size >= LOCAL_MAX) local.clear();
  local.set(key, { at: Date.now(), value });
}

/** Reel (or {createdAt, _id}) → index entry. */
function entryFor(reel) {
  return `${String(new Date(reel.createdAt).getTime()).padStart(13, '0')}:${reel._id}`;
}

/** Index entry → { at: Date, id }. */
function parseEntry(entry) {
  const [ms, id] = entry.split(':');
  return { at: new Date(Number(ms)), id };
}

/**
 * Feed cursor {at, id} → the entry to read below. With no id (older app
 * builds send a bare date), "<ms>:" sorts before every entry of that
 * millisecond, so only strictly older reels come back, as before.
 */
function entryForCursor(cursor) {
  return `${String(cursor.at.getTime()).padStart(13, '0')}:${cursor.id || ''}`;
}

const isPlayable = (reel) => (reel.status == null || reel.status === 'ready') && Boolean(reel.mediaUrl);

/** Add the newest playable reels from Mongo (one indexed query, IDs only). */
async function refill() {
  // A replica is fine: refill only ever adds, and new reels are added by `add`.
  const rows = await Reel.find(PLAYABLE)
    .select('_id createdAt')
    .sort({ createdAt: -1, _id: -1 })
    .limit(size())
    .read(READ_REPLICA)
    .lean();
  await cache.listAdd(KEY, rows.map(entryFor));
  await cache.listKeepLargest(KEY, size());
  await cache.set(BUILT_KEY, rows.length, REFILL_EVERY_SEC);
  logger.debug('feed index refilled', { reels: rows.length });
}

/**
 * True when the index can be read. Refills it if it's missing or older
 * than 10 minutes. If another server is refilling right now, returns false
 * and the caller serves this request from Mongo instead of waiting.
 */
async function ensureFresh() {
  if (await cache.get(BUILT_KEY)) return true;
  if (!(await cache.setNx(LOCK_KEY, 1, 30))) return false;
  try {
    await refill();
    return true;
  } finally {
    await cache.del(LOCK_KEY);
  }
}

/**
 * The next `count` entries after the cursor.
 * @returns {Promise<null | {entries: {at: Date, id: string}[], mayHaveOlder: boolean}>}
 *   null = index not available right now (use Mongo).
 *   mayHaveOlder = the index is full, so reels older than its last entry
 *   may exist in Mongo.
 */
async function page(cursor, count) {
  const below = cursor ? entryForCursor(cursor) : null;
  const localKey = `${below || 'top'}|${count}`;
  const copy = localGet(localKey);
  if (copy) return copy;

  if (!(await ensureFresh())) return null;
  const [raw, total] = await Promise.all([cache.listBelow(KEY, below, count), cache.listSize(KEY)]);
  const result = { entries: raw.map(parseEntry), mayHaveOlder: total >= size() };
  localSet(localKey, result);
  return result;
}

/** A reel just became playable: show it in the feed now. */
async function add(reel) {
  if (!isPlayable(reel)) return;
  local.clear();
  await cache.listAdd(KEY, [entryFor(reel)]);
  await cache.listKeepLargest(KEY, size());
}

/** Reels deleted or no longer playable. Accepts reels or {_id, createdAt}. */
async function remove(reels) {
  if (!reels.length) return;
  local.clear();
  await cache.listRemove(KEY, reels.map(entryFor));
}

module.exports = { page, add, remove, refill, entryFor, parseEntry };
