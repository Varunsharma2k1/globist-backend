/**
 * View counting (HLD: INCR in Redis, flushed to the DB each minute).
 * The app sends views in batches every ~10 s; they never hit Mongo per view.
 * The counting itself lives with the other tape counters in
 * modules/reels/counters.js, so likes, comments and views are saved by the
 * same once-a-minute flush.
 */
const counters = require('../reels/counters');

const isTapeId = (id) => /^[a-f0-9]{24}$/i.test(id);

// The app sends a batch every ~10 s, and a tape counts as watched after 3 s
// on screen, so a real batch can't hold many views of the same tape. Capping
// it stops a script from adding 200 views of one tape per request.
const MAX_VIEWS_PER_TAPE_PER_BATCH = 5;

/** reelIds: one entry per view (repeats allowed). Returns how many tapes were counted. */
async function recordViews(reelIds) {
  const counts = {};
  for (const raw of reelIds) {
    if (!isTapeId(raw)) continue;
    const id = raw.toLowerCase(); // the same tape, however the id is written
    counts[id] = Math.min((counts[id] || 0) + 1, MAX_VIEWS_PER_TAPE_PER_BATCH);
  }
  await counters.addViews(counts);
  return Object.keys(counts).length;
}

/** Counter-flush job (worker, every 60 s): save changed counts to Mongo. */
const flushCounters = () => counters.flush();

module.exports = { recordViews, flushCounters };
