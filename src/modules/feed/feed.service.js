/**
 * Feed pages (HLD flow A), shared by GET /api/feed and the older GET /api/reels.
 *
 * How paging works
 * ----------------
 * The app asks for a page, and each page comes back with a `nextCursor`. To get
 * the next page, the app sends that cursor back. The cursor says "give me the
 * reels just after this one", so new posts at the top never shift what the next
 * page contains (page numbers would: page 2 changes every time someone posts).
 *
 * The cursor is "<createdAt ISO>_<_id>", e.g. "2026-12-07T10:00:00.000Z_6754…".
 * Sorting by createdAt alone isn't enough: two reels saved in the same
 * millisecond tie, and one of them could be skipped or shown twice. The _id
 * breaks the tie, so the order is always exact.
 *
 * Where a page comes from (fastest first)
 * ---------------------------------------
 *   1. Redis, in three parts, so a like never invalidates anything:
 *        which reels  → feedIndex.js   (the ordered list of newest reel IDs)
 *        what to show → reelCards.js   (caption, video, creator… cached 1 h)
 *        the numbers  → counters.js    (live likes / comments / views)
 *      A page costs a few Redis reads and no Mongo query once cards are warm.
 *   2. Mongo, when Redis can't answer: an agency's feed, pages older than the
 *      newest 1000 reels, or the moment the index is being refilled. These
 *      pages are cached whole for 60 s.
 * Either way, live counts and `likedByMe` (per person) are added last.
 *
 * Availability over consistency: each extra (counts, likedByMe, a missing
 * card) is left out rather than failing the page when its store is down.
 */
const mongoose = require('mongoose');
const logger = require('../../infra/logger');
const { remember } = require('../../infra/redis');
const { READ_REPLICA } = require('../../infra/mongo');
const Reel = require('../reels/reel.model');
const { PLAYABLE } = require('../reels/reels.service');
const { likedAmong } = require('../reels/engagement.service');
const counters = require('../reels/counters');
const reelCards = require('../reels/reelCards');
const feedIndex = require('./feedIndex');

const PAGE_TTL = 60; // seconds a Mongo page stays cached
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30; // no one can ask for the whole collection in one call

function clampLimit(raw) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  return Math.min(Math.max(n, 1), MAX_LIMIT);
}

/**
 * "<iso>_<id>" → { at: Date, id: string }.
 * A bare ISO date (what older app builds send) gives { at, id: null }.
 * Anything unreadable gives null, which means "first page".
 */
function parseCursor(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  const [iso, id] = raw.split('_');
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  if (id && !mongoose.isValidObjectId(id)) return null;
  return { at, id: id || null };
}

const cursorString = (at, id) => `${new Date(at).toISOString()}_${id}`;

// ── 1. From Redis ─────────────────────────────────────────────

/** A page from the feed index, or null if Mongo has to answer. */
async function pageFromIndex(cursor, limit) {
  const found = await feedIndex.page(cursor, limit + 1); // one extra = "is there more?"
  if (!found) return null;
  const { entries, mayHaveOlder } = found;
  // We ran off the end of the index, but older reels exist: Mongo has them.
  if (entries.length <= limit && mayHaveOlder) return null;

  const hasMore = entries.length > limit;
  const pageEntries = entries.slice(0, limit);
  const { cards, gone } = await reelCards.getCards(pageEntries.map((e) => e.id));

  // IDs whose reel was deleted (or isn't playable any more) leave the index.
  if (gone.length) {
    const goneSet = new Set(gone);
    const stale = pageEntries.filter((e) => goneSet.has(e.id)).map((e) => ({ _id: e.id, createdAt: e.at }));
    feedIndex.remove(stale).catch(() => {});
  }

  const last = pageEntries[pageEntries.length - 1];
  return {
    reels: pageEntries.filter((e) => cards.has(e.id)).map((e) => cards.get(e.id)),
    nextCursor: last ? cursorString(last.at, last.id) : null,
    hasMore,
  };
}

// ── 2. From Mongo ─────────────────────────────────────────────

/** Mongo filter for "reels that come after the cursor" (newest-first order). */
function afterCursor(cursor) {
  if (!cursor) return {};
  if (!cursor.id) return { createdAt: { $lt: cursor.at } };
  return {
    $or: [
      { createdAt: { $lt: cursor.at } }, // older
      { createdAt: cursor.at, _id: { $lt: new mongoose.Types.ObjectId(cursor.id) } }, // same ms, smaller id
    ],
  };
}

/** One page straight from Mongo (uses the {status, createdAt, _id} index; read from a replica). */
async function loadPage({ cursor, limit, agencyId }) {
  const filter = { ...PLAYABLE, ...afterCursor(cursor) };
  if (agencyId) filter.agency = agencyId;

  const rows = await Reel.find(filter)
    .select(reelCards.HIDDEN_FIELDS)
    .populate('user', 'name explorerTier stats avatar')
    .populate('agency', 'name location startingPrice rating imageType')
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1) // one extra row tells us whether another page exists
    .read(READ_REPLICA)
    .lean();

  const hasMore = rows.length > limit;
  const reels = hasMore ? rows.slice(0, limit) : rows;
  const last = reels[reels.length - 1];
  return { reels, nextCursor: last ? cursorString(last.createdAt, last._id) : null, hasMore };
}

// ── Putting it together ───────────────────────────────────────

/** Overwrite each reel's counts with the live ones (keeps what it has if Redis fails). */
async function withLiveCounts(reels) {
  if (!reels.length) return reels;
  try {
    // mongoFallback: false: if Redis is down, keep the counts the reels
    // already carry instead of asking Mongo for the same numbers again.
    const counts = await counters.read(
      reels.map((r) => r._id),
      { mongoFallback: false }
    );
    return reels.map((r) => ({ ...r, ...counts.get(String(r._id)) }));
  } catch (err) {
    logger.warn('feed: live counts unavailable', { err: err.message });
    return reels;
  }
}

/**
 * @param {Object} q
 * @param {string} [q.cursor]  nextCursor from the previous page
 * @param {string|number} [q.limit]  1–30, default 10
 * @param {string} [q.agency]  only this agency's tapes
 * @param {string} [q.userId]  signed-in user, to fill `likedByMe`
 * @returns {Promise<{reels: Object[], nextCursor: string|null, hasMore: boolean}>}
 */
async function getFeedPage({ cursor: rawCursor, limit: rawLimit, agency, userId } = {}) {
  const limit = clampLimit(rawLimit);
  const cursor = parseCursor(rawCursor);

  let agencyId = null;
  if (agency) {
    if (typeof agency !== 'string' || !mongoose.isValidObjectId(agency)) {
      return { reels: [], nextCursor: null, hasMore: false };
    }
    agencyId = agency;
  }

  let page = null;
  if (!agencyId) {
    try {
      page = await pageFromIndex(cursor, limit);
    } catch (err) {
      logger.warn('feed: index unavailable, using Mongo', { err: err.message });
    }
  }
  if (!page) {
    const cursorKey = cursor ? `${cursor.at.toISOString()}_${cursor.id || ''}` : 'head';
    const cacheKey = `feed:v2:${agencyId || 'all'}:${cursorKey}:${limit}`;
    page = await remember(cacheKey, PAGE_TTL, () => loadPage({ cursor, limit, agencyId }));
  }

  let reels = await withLiveCounts(page.reels);
  if (userId && reels.length) {
    try {
      const liked = await likedAmong(
        userId,
        reels.map((r) => r._id)
      );
      reels = reels.map((r) => ({ ...r, likedByMe: liked.has(String(r._id)) }));
    } catch (err) {
      // Hearts are a nice-to-have: the app also keeps its own list of liked
      // tapes, so serve the page without `likedByMe` rather than failing it.
      logger.warn('feed: likedByMe unavailable', { err: err.message });
    }
  }
  return { ...page, reels };
}

/**
 * One playable tape shaped like a feed item (GET /api/reels/:id, for Home's
 * "Tape of the day" and shared links): its cached card plus live counts.
 * A shared tape can be opened by many people at once, so this costs no
 * Mongo query once the card is cached. null if it isn't playable.
 */
async function getReel(id) {
  const key = String(id).toLowerCase();
  const { cards } = await reelCards.getCards([key]);
  const card = cards.get(key);
  if (!card) return null;
  const [reel] = await withLiveCounts([card]);
  return reel;
}

// ── Keeping Redis in step with Mongo ──────────────────────────
// Both are safe to call anywhere: they log instead of throwing, so a Redis
// hiccup never fails an upload or a deletion. (The index refill repairs
// anything missed within 10 minutes.)

/** A reel just became playable (transcode finished, or created ready). */
async function onReelReady(reel) {
  try {
    await reelCards.invalidate([reel._id]);
    await feedIndex.add(reel);
  } catch (err) {
    logger.warn('feed: could not add reel to the index', { reelId: String(reel._id), err: err.message });
  }
}

/** Reels were deleted. Pass the reels (need `_id` and `createdAt`). */
async function onReelsRemoved(reels) {
  if (!reels.length) return;
  try {
    await feedIndex.remove(reels);
    await reelCards.invalidate(reels.map((r) => r._id));
  } catch (err) {
    logger.warn('feed: could not remove reels from the index', { count: reels.length, err: err.message });
  }
}

module.exports = { getFeedPage, getReel, onReelReady, onReelsRemoved, parseCursor, clampLimit, MAX_LIMIT };
