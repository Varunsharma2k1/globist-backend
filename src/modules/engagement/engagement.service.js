/**
 * View counting (HLD: INCR in Redis, flushed to the DB each minute).
 * The app sends views in batches every ~10 s; they never hit Mongo per view.
 * The counting itself lives with the other tape counters in
 * modules/reels/counters.js, so likes, comments and views are saved by the
 * same once-a-minute flush.
 */
const mongoose = require('mongoose');
const counters = require('../reels/counters');

/** reelIds: one entry per view (repeats allowed). Returns how many tapes were counted. */
async function recordViews(reelIds) {
  const counts = {};
  for (const id of reelIds) if (mongoose.isValidObjectId(id)) counts[id] = (counts[id] || 0) + 1;
  await counters.addViews(counts);
  return Object.keys(counts).length;
}

/** Counter-flush job (worker, every 60 s): save changed counts to Mongo. */
const flushCounters = () => counters.flush();

module.exports = { recordViews, flushCounters };
