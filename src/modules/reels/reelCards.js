/**
 * Reel cards: everything the feed shows about a tape (video URLs, caption,
 * creator, agency) EXCEPT the counts, cached in Redis for an hour.
 *
 *   reel:card:v1:{id} = { _id, caption, hlsUrl, user: {...}, agency: {...}, … }
 *
 * A feed page asks for 10 cards in one MGET. Only cards that aren't cached
 * come from Mongo (one `$in` query), and they're cached for the next person.
 * Counts are NOT taken from the card: they change all the time, so they come
 * from counters.js and are merged in on every read.
 *
 * When a reel changes (finished processing, deleted), call invalidate([id]).
 * A creator's new name or avatar shows up on their cards within the hour.
 *
 * Availability first: if Redis is down, cards are read from Mongo; if Mongo
 * is down, the cards already in Redis are still served (a feed page may
 * come back a little shorter) instead of the whole page failing.
 */
const logger = require('../../infra/logger');
const { cache } = require('../../infra/redis');
const Reel = require('./reel.model');
const { PLAYABLE, PRIVATE_FIELDS } = require('./reels.service');

const keyFor = (id) => `reel:card:v1:${id}`;
const TTL_SEC = 3600;
const HIDDEN_FIELDS = PRIVATE_FIELDS; // never sent to the app (see reels.service.js)

/**
 * @param {string[]} ids
 * @returns {Promise<{cards: Map<string, Object>, gone: string[]}>}
 *   gone = ids with no playable reel in Mongo (deleted, or no longer playable)
 */
async function getCards(ids) {
  ids = ids.map(String);
  const cards = new Map();
  if (!ids.length) return { cards, gone: [] };

  let cached;
  try {
    cached = await cache.getMany(ids.map(keyFor));
  } catch (err) {
    // Redis is down: treat every card as not cached and read them from Mongo.
    logger.warn('reel cards: Redis unavailable, reading from Mongo', { err: err.message });
    cached = ids.map(() => null);
  }
  const missing = [];
  ids.forEach((id, i) => {
    if (cached[i]) cards.set(id, cached[i]);
    else missing.push(id);
  });
  if (!missing.length) return { cards, gone: [] };

  // From the primary, not a replica: a reel that JUST became playable must
  // not look "gone" (that would drop it from the feed index).
  let rows;
  try {
    rows = await Reel.find({ _id: { $in: missing }, ...PLAYABLE })
      .select(HIDDEN_FIELDS)
      .populate('user', 'name explorerTier stats avatar')
      .populate('agency', 'name location startingPrice rating imageType')
      .lean();
  } catch (err) {
    if (!cards.size) throw err; // nothing to show at all: let the caller decide
    logger.warn('reel cards: Mongo unavailable, serving cached cards only', { missing: missing.length });
    return { cards, gone: [] }; // unknown is not "gone": keep them in the index
  }
  // Store via JSON so a fresh card looks exactly like a cached one (dates as strings).
  const fresh = rows.map((r) => JSON.parse(JSON.stringify(r)));
  fresh.forEach((r) => cards.set(String(r._id), r));
  // Caching them is only a speed-up: if it fails, the next read tries again.
  await cache
    .setMany(
      fresh.map((r) => [keyFor(r._id), r]),
      TTL_SEC
    )
    .catch(() => {});
  const found = new Set(fresh.map((r) => String(r._id)));
  return { cards, gone: missing.filter((id) => !found.has(id)) };
}

function invalidate(ids) {
  return cache.del(...ids.map((id) => keyFor(String(id))));
}

module.exports = { getCards, invalidate, HIDDEN_FIELDS };
