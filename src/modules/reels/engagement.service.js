/**
 * Likes and comments on tapes. The Like / Comment rows are the truth; the
 * counts change (in Redis, see counters.js) only when a row is really
 * added or removed. The reel document in Mongo catches up within a minute.
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const Reel = require('./reel.model');
const Like = require('./like.model');
const Comment = require('./comment.model');
const counters = require('./counters');
const notifications = require('../notifications/notifications.service');
const { groupEvent } = require('../notifications/grouped');

const PUBLIC_USER = 'name avatar username';

async function reelOrThrow(reelId) {
  if (typeof reelId !== 'string' || !mongoose.isValidObjectId(reelId)) throw new HttpError(400, 'Invalid tape');
  const reel = await Reel.findById(reelId).select('user').lean();
  if (!reel) throw new HttpError(404, 'Tape not found');
  return reel;
}

async function like(user, reelId) {
  const reel = await reelOrThrow(reelId);
  const res = await Like.updateOne(
    { user: user._id, reel: reel._id },
    { $setOnInsert: { user: user._id, reel: reel._id } },
    { upsert: true }
  );
  let likes;
  if (res.upsertedCount) {
    likes = await counters.bump(reel._id, 'likes', 1);
    // Batched: one Redis call here; the inbox row, push and milestone checks
    // happen once per batch window in a background job (notifications/grouped.js).
    groupEvent('like', { user: reel.user, actor: user._id, reel: reel._id });
  } else {
    // Already liked: just report. A like from this same person may still be
    // landing in the counter (rapid double taps), so the live number can lag
    // for a moment; but they HAVE liked it, so it's at least 1.
    likes = Math.max(1, (await counters.read([reel._id])).get(String(reel._id))?.likes || 0);
  }
  return { liked: true, likes };
}

async function unlike(user, reelId) {
  const reel = await reelOrThrow(reelId);
  const { deletedCount } = await Like.deleteOne({ user: user._id, reel: reel._id });
  const likes = deletedCount
    ? await counters.bump(reel._id, 'likes', -1)
    : (await counters.read([reel._id])).get(String(reel._id)).likes;
  return { liked: false, likes };
}

/** Ids of tapes I liked (most recent first), so hearts show filled. */
async function likedIds(userId) {
  const rows = await Like.find({ user: userId }).sort({ createdAt: -1 }).limit(2000).select('reel').lean();
  return rows.map((r) => String(r.reel));
}

/**
 * Which of these tapes has this user liked? One query for a whole feed page
 * (it uses the unique {user, reel} index), so each page can carry its own
 * `likedByMe` flags instead of the app downloading every like up front.
 * @returns {Promise<Set<string>>} reel ids
 */
async function likedAmong(userId, reelIds) {
  if (!userId || !reelIds.length) return new Set();
  const rows = await Like.find({ user: userId, reel: { $in: reelIds } })
    .select('reel')
    .lean();
  return new Set(rows.map((r) => String(r.reel)));
}

async function listComments(reelId, { before, limit = 30 } = {}) {
  await reelOrThrow(reelId);
  const filter = { reel: reelId };
  const cursor = before ? new Date(before) : null;
  if (cursor && !Number.isNaN(cursor.getTime())) filter.createdAt = { $lt: cursor };
  return Comment.find(filter)
    .sort({ createdAt: -1 })
    .limit(Math.min(Number(limit) || 30, 50))
    .populate('user', PUBLIC_USER)
    .lean();
}

async function addComment(user, reelId, rawText) {
  const reel = await reelOrThrow(reelId);
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) throw new HttpError(400, 'Write something first');
  if (text.length > 500) throw new HttpError(400, 'Keep it under 500 characters');
  const comment = await Comment.create({ reel: reel._id, user: user._id, text });
  await counters.bump(reel._id, 'comments', 1);
  notifications.record({ user: reel.user, actor: user._id, type: 'comment', reel: reel._id, text });
  return Comment.findById(comment._id).populate('user', PUBLIC_USER).lean();
}

/** Authors can delete their own comment; tape owners can delete any on their tape. */
async function deleteComment(user, commentId) {
  if (!mongoose.isValidObjectId(commentId)) throw new HttpError(400, 'Invalid comment');
  const comment = await Comment.findById(commentId).lean();
  if (!comment) throw new HttpError(404, 'Comment not found');
  const reel = await Reel.findById(comment.reel).select('user').lean();
  const allowed = String(comment.user) === String(user._id) || String(reel?.user) === String(user._id);
  if (!allowed) throw new HttpError(403, 'You can only delete your own comments');
  const { deletedCount } = await Comment.deleteOne({ _id: comment._id });
  if (deletedCount) await counters.bump(comment.reel, 'comments', -1);
}

module.exports = { like, unlike, likedIds, likedAmong, listComments, addComment, deleteComment };
