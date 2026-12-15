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
const CommentLike = require('./commentLike.model');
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

// ── Comments ─────────────────────────────────────────────────────────────
// Instagram-style: top-level comments newest first, one level of replies
// (oldest first), likes on comments, idempotent posting.

const MAX_PAGE = 50;
const pageSize = (raw, fallback) => Math.min(Math.max(parseInt(raw, 10) || fallback, 1), MAX_PAGE);

/**
 * Cursor "<createdAt ISO>_<id>" → { at, id }. A bare ISO date (older app
 * builds) gives { at, id: null }. Anything unreadable → null (first page).
 * The id breaks ties between comments saved in the same millisecond, so a
 * page never skips or repeats one.
 */
function parseCursor(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  const [iso, id] = raw.split('_');
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  if (id && !mongoose.isValidObjectId(id)) return null;
  return { at, id: id || null };
}

/** Mongo filter for "older than the cursor" (newest-first lists). */
const olderThan = (c) =>
  c.id
    ? { $or: [{ createdAt: { $lt: c.at } }, { createdAt: c.at, _id: { $lt: c.id } }] }
    : { createdAt: { $lt: c.at } };
/** …and "newer than the cursor" (oldest-first lists, i.e. replies). */
const newerThan = (c) =>
  c.id
    ? { $or: [{ createdAt: { $gt: c.at } }, { createdAt: c.at, _id: { $gt: c.id } }] }
    : { createdAt: { $gt: c.at } };

/** Adds `likedByMe` to each comment, with one query for the whole page. */
async function withLikedByMe(comments, viewerId) {
  if (!viewerId || !comments.length) return comments.map((c) => ({ ...c, likedByMe: false }));
  const rows = await CommentLike.find({ user: viewerId, comment: { $in: comments.map((c) => c._id) } })
    .select('comment')
    .lean();
  const liked = new Set(rows.map((r) => String(r.comment)));
  return comments.map((c) => ({ ...c, likedByMe: liked.has(String(c._id)) }));
}

/**
 * A tape's top-level comments, newest first. Each has `replyCount`, `likes`
 * and `likedByMe`. Next page: pass the last comment's "<createdAt>_<_id>" as `before`.
 */
async function listComments(reelId, { before, limit } = {}, viewerId = null) {
  await reelOrThrow(reelId);
  const filter = { reel: reelId, parent: null }; // parent: null also matches comments saved before replies existed
  const cursor = parseCursor(before);
  if (cursor) Object.assign(filter, olderThan(cursor));
  const comments = await Comment.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(pageSize(limit, 30))
    .populate('user', PUBLIC_USER)
    .lean();
  return withLikedByMe(comments, viewerId);
}

/** A thread's replies, oldest first (like Instagram). Next page: `after` = the last reply's cursor. */
async function listReplies(commentId, { after, limit } = {}, viewerId = null) {
  if (!mongoose.isValidObjectId(commentId)) throw new HttpError(400, 'Invalid comment');
  const filter = { parent: commentId };
  const cursor = parseCursor(after);
  if (cursor) Object.assign(filter, newerThan(cursor));
  const replies = await Comment.find(filter)
    .sort({ createdAt: 1, _id: 1 })
    .limit(pageSize(limit, 20))
    .populate('user', PUBLIC_USER)
    .lean();
  return withLikedByMe(replies, viewerId);
}

/**
 * Posts a comment, or a reply when `parentId` is given.
 * Idempotent: the same `clientId` from the same person returns the comment
 * already saved, so the app can safely retry after a timeout.
 */
async function addComment(user, reelId, rawText, { parentId, clientId } = {}) {
  const reel = await reelOrThrow(reelId);
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) throw new HttpError(400, 'Write something first');
  if (text.length > 500) throw new HttpError(400, 'Keep it under 500 characters');
  const key = typeof clientId === 'string' && clientId.length <= 64 ? clientId : undefined;

  // A retry of a comment we already saved? Return it, don't save it twice.
  if (key) {
    const existing = await Comment.findOne({ user: user._id, clientId: key }).populate('user', PUBLIC_USER).lean();
    if (existing) return { ...existing, likedByMe: false };
  }

  // Replies are one level deep: replying to a reply joins its thread.
  let parent = null;
  if (parentId) {
    if (!mongoose.isValidObjectId(parentId)) throw new HttpError(400, 'Invalid comment');
    parent = await Comment.findById(parentId).select('reel user parent').lean();
    if (!parent || String(parent.reel) !== String(reel._id)) throw new HttpError(404, 'That comment was deleted');
    if (parent.parent) parent = await Comment.findById(parent.parent).select('reel user parent').lean();
    if (!parent) throw new HttpError(404, 'That comment was deleted');
  }

  let comment;
  try {
    comment = await Comment.create({
      reel: reel._id,
      user: user._id,
      text,
      parent: parent?._id || null,
      clientId: key,
    });
  } catch (err) {
    // Two copies of the same retry raced each other: the other one won. Return it.
    if (err.code !== 11000 || !key) throw err;
    const existing = await Comment.findOne({ user: user._id, clientId: key }).populate('user', PUBLIC_USER).lean();
    return { ...existing, likedByMe: false };
  }

  // Everything below is secondary to the comment itself and fails open.
  await counters.bump(reel._id, 'comments', 1); // never throws (falls back to Mongo)
  if (parent) Comment.updateOne({ _id: parent._id }, { $inc: { replyCount: 1 } }).catch(() => {});

  // Notify the reply's thread author, and the tape owner, once each.
  const preview = text.slice(0, 120);
  if (parent && String(parent.user) !== String(user._id)) {
    notifications.record({ user: parent.user, actor: user._id, type: 'comment_reply', reel: reel._id, text: preview });
  }
  if (!parent || String(parent.user) !== String(reel.user)) {
    notifications.record({ user: reel.user, actor: user._id, type: 'comment', reel: reel._id, text: preview });
  }

  const saved = await Comment.findById(comment._id).populate('user', PUBLIC_USER).lean();
  return { ...saved, likedByMe: false };
}

/**
 * Authors can delete their own comment; tape owners can delete any on their
 * tape. Deleting a top-level comment deletes its replies too.
 */
async function deleteComment(user, commentId) {
  if (!mongoose.isValidObjectId(commentId)) throw new HttpError(400, 'Invalid comment');
  const comment = await Comment.findById(commentId).lean();
  if (!comment) throw new HttpError(404, 'Comment not found');
  const reel = await Reel.findById(comment.reel).select('user').lean();
  const allowed = String(comment.user) === String(user._id) || String(reel?.user) === String(user._id);
  if (!allowed) throw new HttpError(403, 'You can only delete your own comments');

  const ids = [comment._id];
  if (!comment.parent) {
    const replies = await Comment.find({ parent: comment._id }).select('_id').lean();
    ids.push(...replies.map((r) => r._id));
  }
  const { deletedCount } = await Comment.deleteMany({ _id: { $in: ids } });
  if (!deletedCount) return;
  CommentLike.deleteMany({ comment: { $in: ids } }).catch(() => {});
  await counters.bump(comment.reel, 'comments', -deletedCount);
  if (comment.parent) {
    Comment.updateOne({ _id: comment.parent, replyCount: { $gt: 0 } }, { $inc: { replyCount: -1 } }).catch(() => {});
  }
}

async function commentOrThrow(commentId) {
  if (typeof commentId !== 'string' || !mongoose.isValidObjectId(commentId))
    throw new HttpError(400, 'Invalid comment');
  const comment = await Comment.findById(commentId).select('user reel likes').lean();
  if (!comment) throw new HttpError(404, 'Comment not found');
  return comment;
}

/**
 * Like a comment. Idempotent (PUT): liking twice changes nothing. The count
 * lives on the comment and changes only when a CommentLike row is really
 * added. (A single comment rarely gets thousands of likes a second; if one
 * ever does, it can move to the Redis counters like reels did.)
 */
async function likeComment(user, commentId) {
  const comment = await commentOrThrow(commentId);
  const res = await CommentLike.updateOne(
    { user: user._id, comment: comment._id },
    { $setOnInsert: { user: user._id, comment: comment._id } },
    { upsert: true }
  );
  if (!res.upsertedCount) return { liked: true, likes: Math.max(1, comment.likes || 0) }; // already liked
  const updated = await Comment.findByIdAndUpdate(comment._id, { $inc: { likes: 1 } }, { new: true })
    .select('likes')
    .lean();
  groupEvent('comment_like', { user: comment.user, actor: user._id, comment: comment._id, reel: comment.reel });
  return { liked: true, likes: Math.max(1, updated?.likes || 0) };
}

/** Unlike a comment. Idempotent (DELETE). The count never goes below 0. */
async function unlikeComment(user, commentId) {
  const comment = await commentOrThrow(commentId);
  const { deletedCount } = await CommentLike.deleteOne({ user: user._id, comment: comment._id });
  if (!deletedCount) return { liked: false, likes: comment.likes || 0 };
  await Comment.updateOne({ _id: comment._id, likes: { $gt: 0 } }, { $inc: { likes: -1 } });
  const fresh = await Comment.findById(comment._id).select('likes').lean();
  return { liked: false, likes: fresh?.likes || 0 };
}

module.exports = {
  like,
  unlike,
  likedIds,
  likedAmong,
  listComments,
  listReplies,
  addComment,
  deleteComment,
  likeComment,
  unlikeComment,
};
