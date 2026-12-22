/**
 * Starter posts: puts the communities' first posts (starterPosts.data.js)
 * into the database, so every community has something to read and members
 * can comment and vote on those posts like on any other.
 *
 * Runs at every server start (seed/bootstrap.js). Insert-only:
 *   - a post already seeded (same starterKey) is skipped, never overwritten,
 *     so votes, comments, edits and moderation on it are kept;
 *   - safe with several servers starting at once (a unique index on
 *     starterKey turns a second insert into a skip).
 *
 * Authors are small "starter author" accounts, one per username, with no
 * email or password (nobody can sign in as them). If a real person already
 * has that username, the posts by that author are skipped: they are never
 * attached to someone's real account.
 */
const User = require('../users/user.model');
const { CommunityPost, CommunityComment } = require('./community.models');
const { SLUGS } = require('./communities.catalog');
const STARTER_POSTS = require('./starterPosts.data');
const { trendingTime } = require('./communities.trending');
const logger = require('../../infra/logger');

const HOUR_MS = 60 * 60 * 1000;
const hoursAgo = (h) => new Date(Date.now() - h * HOUR_MS);
const isDuplicate = (err) => err?.code === 11000;
// Same types the app gave these posts when they lived in the app (data/communities typeOfFlair).
const typeOfFlair = (flair) => ({ 'Trek Report': 'report', 'Meet-up': 'buddy' })[flair] || 'question';

/** username → starter author's id; null when a real user owns that username. */
async function authorIds(usernames) {
  const ids = new Map();
  for (const username of usernames) {
    try {
      const author = await User.findOneAndUpdate(
        { username, starterAuthor: true },
        { $setOnInsert: { username, name: username, starterAuthor: true } },
        { upsert: true, new: true }
      );
      ids.set(username, author._id);
    } catch (err) {
      if (!isDuplicate(err)) throw err;
      // The username belongs to a real account (or another server just made
      // the starter author: then it's found on this second try).
      const author = await User.findOne({ username, starterAuthor: true }, '_id').lean();
      ids.set(username, author?._id || null);
    }
  }
  return ids;
}

/** Seeds one starter post and its comments. Returns true if it was new. */
async function seedPost(row, authors) {
  const everyone = [row.author, ...row.comments.map((c) => c.author)];
  if (everyone.some((name) => !authors.get(name))) {
    logger.warn('[starter posts] skipped: an author name belongs to a real account', { key: row.key });
    return false;
  }

  const createdAt = hoursAgo(row.hoursAgo); // as old as the post says it is
  let post;
  try {
    post = await CommunityPost.create({
      starterKey: row.key,
      community: row.community,
      user: authors.get(row.author),
      type: typeOfFlair(row.flair),
      flair: row.flair,
      title: row.title,
      body: row.body,
      baseScore: row.score,
      score: row.score,
      commentCount: row.comments.length,
      createdAt,
      trendingAt: trendingTime(row.score, createdAt), // see communities.trending.js
    });
  } catch (err) {
    if (isDuplicate(err)) return false; // already seeded (maybe by another server just now)
    throw err;
  }

  if (row.comments.length) {
    await CommunityComment.insertMany(
      row.comments.map((c) => ({
        post: post._id,
        user: authors.get(c.author),
        text: c.text,
        createdAt: hoursAgo(c.hoursAgo),
      }))
    );
  }
  return true;
}

async function ensureStarterPosts() {
  const seeded = new Set(
    (await CommunityPost.find({ starterKey: { $ne: null } }, 'starterKey').lean()).map((p) => p.starterKey)
  );
  const missing = STARTER_POSTS.filter((row) => !seeded.has(row.key) && SLUGS.has(row.community));
  if (!missing.length) return 0;

  // The unique starterKey index must exist before inserting (creates only; never drops one).
  await CommunityPost.createIndexes();
  const usernames = new Set(missing.flatMap((row) => [row.author, ...row.comments.map((c) => c.author)]));
  const authors = await authorIds(usernames);

  let added = 0;
  for (const row of missing) if (await seedPost(row, authors)) added += 1;
  if (added) logger.info('[starter posts] seeded', { added });
  return added;
}

module.exports = { ensureStarterPosts };
