const { CommunityPost } = require('./community.models');
const logger = require('../../infra/logger');

/**
 * How a community's two feeds order posts.
 *
 *   New       newest post first (by `createdAt`).
 *
 *   Trending  newest first too, but by each post's TRENDING TIME instead of
 *             the time it was posted. The trending time is the posting time,
 *             moved later by the post's votes:
 *
 *               points       = upvotes − downvotes (the post's `score`)
 *               trending time = posted at + 1 day × log10(1 + points)
 *
 *             points   moved later by
 *                  0   nothing (same place as in New)
 *                  1   about 7 hours
 *                  3   about 14 hours
 *                  9   1 day
 *                 99   2 days
 *                999   3 days
 *
 *             log10 means each extra day needs 10× the votes: the first few
 *             upvotes matter most, and no post stays on top for weeks.
 *             Downvotes work the other way: the post acts older and sinks.
 *
 * Example: A was posted 2 hours ago with no votes; B 20 hours ago with 99
 * points. B counts as posted 20 h ago + 48 h = 28 hours in the future, so B
 * is above A in Trending. In New, A is above B.
 *
 * Why store it on the post instead of working it out on every request?
 * It only changes when a vote does, so it can live in a field with an
 * index. Then Trending is one indexed query, paged with the same cursor as
 * New (shared/cursor.js), and scrolling never repeats or skips a post.
 */

const HOUR_MS = 60 * 60 * 1000;
const BOOST_HOURS_PER_10X_POINTS = 24; // every 10× the points = one more day near the top

/**
 * The trending time for a post with this score, posted at `createdAt`.
 * @returns {Date}
 */
function trendingTime(score, createdAt) {
  const points = score || 0;
  // 0 points → 0, 9 → 1, 99 → 2. Math.abs: downvotes count the same way, then flip.
  const size = Math.log10(1 + Math.abs(points));
  let boostHours = size * BOOST_HOURS_PER_10X_POINTS;
  if (points < 0) boostHours = -boostHours; // downvoted: acts older, sinks

  const postedAtMs = new Date(createdAt).getTime();
  return new Date(postedAtMs + boostHours * HOUR_MS);
}

/**
 * On server start: give a trending time to posts saved before Trending
 * existed (or by a script that didn't set one). Without it they would sort
 * last in Trending. Does nothing once every post has one.
 */
async function ensureTrendingTimes() {
  const missing = await CommunityPost.find({ trendingAt: null }, 'score createdAt').lean();
  if (!missing.length) return 0;

  const updates = missing.map((post) => ({
    updateOne: {
      filter: { _id: post._id },
      update: { $set: { trendingAt: trendingTime(post.score, post.createdAt) } },
    },
  }));
  // One round trip for all of them, instead of one update per post.
  await CommunityPost.bulkWrite(updates);
  logger.info('[communities] trending times filled in', { posts: missing.length });
  return missing.length;
}

module.exports = { trendingTime, ensureTrendingTimes };
