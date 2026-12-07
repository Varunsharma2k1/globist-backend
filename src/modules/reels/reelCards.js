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
 */
const { cache } = require('../../infra/redis');
const Reel = require('./reel.model');
const { PLAYABLE } = require('./reels.service');

const keyFor = (id) => `reel:card:v1:${id}`;
const TTL_SEC = 3600;
// Never sent to the app: the private upload key, the tagged booking, old likes array.
const HIDDEN_FIELDS = '-rawKey -booking -likedBy';

/**
 * @param {string[]} ids
 * @returns {Promise<{cards: Map<string, Object>, gone: string[]}>}
 *   gone = ids with no playable reel in Mongo (deleted, or no longer playable)
 */
async function getCards(ids) {
  ids = ids.map(String);
  const cards = new Map();
  if (!ids.length) return { cards, gone: [] };

  const cached = await cache.getMany(ids.map(keyFor));
  const missing = [];
  ids.forEach((id, i) => {
    if (cached[i]) cards.set(id, cached[i]);
    else missing.push(id);
  });
  if (!missing.length) return { cards, gone: [] };

  const rows = await Reel.find({ _id: { $in: missing }, ...PLAYABLE })
    .select(HIDDEN_FIELDS)
    .populate('user', 'name explorerTier stats avatar')
    .populate('agency', 'name location startingPrice rating imageType')
    .lean();
  // Store via JSON so a fresh card looks exactly like a cached one (dates as strings).
  const fresh = rows.map((r) => JSON.parse(JSON.stringify(r)));
  fresh.forEach((r) => cards.set(String(r._id), r));
  await cache.setMany(
    fresh.map((r) => [keyFor(r._id), r]),
    TTL_SEC
  );
  const found = new Set(fresh.map((r) => String(r._id)));
  return { cards, gone: missing.filter((id) => !found.has(id)) };
}

function invalidate(ids) {
  return cache.del(...ids.map((id) => keyFor(String(id))));
}

module.exports = { getCards, invalidate, HIDDEN_FIELDS };
