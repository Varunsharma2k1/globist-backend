/**
 * Community moderators: they review what reports hid, keep the feed tidy,
 * and stop people who break the rules.
 *
 * A moderator of a community can:
 *   - see its review queue: posts and comments hidden by reports or downvotes
 *   - restore one (back to visible; reports and downvotes no longer hide it
 *     by themselves, since a moderator has looked) or remove it
 *   - remove any post or comment in it (see deletePost / deleteComment in
 *     communities.service.js)
 *   - pin up to 3 posts to the top of the feed
 *   - ban a user from posting and commenting there (and lift the ban)
 *
 * Moderators are added with scripts/community-moderator.js. Every action is
 * written to CommunityModAction, so there is a record of who did what.
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const User = require('../users/user.model');
const {
  CommunityMember,
  CommunityPost,
  CommunityComment,
  CommunityReport,
  CommunityModerator,
  CommunityBan,
  CommunityModAction,
} = require('./community.models');
const { SLUGS, rulesFor } = require('./communities.catalog');

const MAX_PINNED = 3;
const QUEUE_SIZE = 50;
const PUBLIC_USER = 'name username avatar role';

const assertSlug = (slug) => {
  if (!SLUGS.has(slug)) throw new HttpError(404, 'Community not found');
};
const assertId = (id, what) => {
  if (typeof id !== 'string' || !mongoose.isValidObjectId(id)) throw new HttpError(400, `Invalid ${what}`);
};

const isModerator = async (userId, slug) =>
  Boolean(userId) && Boolean(await CommunityModerator.exists({ user: userId, community: slug }));
const isBanned = async (userId, slug) =>
  Boolean(userId) && Boolean(await CommunityBan.exists({ user: userId, community: slug }));

/** Throws 403 unless `user` moderates `slug`. */
async function requireModerator(user, slug) {
  if (!(await isModerator(user._id, slug))) throw new HttpError(403, 'Only moderators can do that');
}

/** Writes one moderator action to the log. */
const log = (moderator, community, action, refs = {}) =>
  CommunityModAction.create({ moderator: moderator._id, community, action, ...refs });

/**
 * What the app needs to draw a community for this viewer:
 *   { rules, joined, isModerator, banned }   (signed out: all false)
 */
async function info(viewer, slug) {
  assertSlug(slug);
  const id = viewer?._id;
  const [joined, mod, banned] = await Promise.all([
    id ? CommunityMember.exists({ user: id, community: slug }) : null,
    isModerator(id, slug),
    isBanned(id, slug),
  ]);
  return { rules: rulesFor(slug), joined: Boolean(joined), isModerator: mod, banned };
}

/** How many reports of each reason: { fake: 2, spam: 1 }, per post or comment id. */
async function reasonCounts(field, ids) {
  if (!ids.length) return new Map();
  const rows = await CommunityReport.aggregate([
    { $match: { [field]: { $in: ids } } },
    { $group: { _id: { item: `$${field}`, reason: '$reason' }, n: { $sum: 1 } } },
  ]);
  const out = new Map();
  for (const r of rows) {
    const key = String(r._id.item);
    out.set(key, { ...(out.get(key) || {}), [r._id.reason]: r.n });
  }
  return out;
}

/**
 * The review queue: what reports or downvotes hid, newest first.
 *   { posts: [{ ...post, reasons }], comments: [{ ...comment, postTitle, reasons }] }
 */
async function queue(user, slug) {
  assertSlug(slug);
  await requireModerator(user, slug);

  const posts = await CommunityPost.find({ community: slug, status: 'hidden' })
    .sort({ updatedAt: -1 })
    .limit(QUEUE_SIZE)
    .populate('user', PUBLIC_USER)
    .lean();

  // Comments don't store their community: find this community's hidden ones through their post.
  const hidden = await CommunityComment.find({ status: 'hidden' })
    .sort({ updatedAt: -1 })
    .limit(QUEUE_SIZE * 4)
    .populate('post', 'community title')
    .populate('user', PUBLIC_USER)
    .lean();
  const comments = hidden.filter((c) => c.post?.community === slug).slice(0, QUEUE_SIZE);

  const [postReasons, commentReasons] = await Promise.all([
    reasonCounts(
      'post',
      posts.map((p) => p._id)
    ),
    reasonCounts(
      'comment',
      comments.map((c) => c._id)
    ),
  ]);
  return {
    posts: posts.map((p) => ({ ...p, reasons: postReasons.get(String(p._id)) || {} })),
    comments: comments.map((c) => ({
      ...c,
      post: c.post._id,
      postTitle: c.post.title,
      reasons: commentReasons.get(String(c._id)) || {},
    })),
  };
}

/** A post in a community, for a moderator action. */
async function postForMod(user, postId) {
  assertId(postId, 'post');
  const post = await CommunityPost.findById(postId, 'community status pinned').lean();
  if (!post || post.status === 'removed') throw new HttpError(404, 'Post not found');
  await requireModerator(user, post.community);
  return post;
}

/** Pin or unpin a post (pinned: true / false). At most 3 pinned per community. */
async function setPinned(user, postId, pinned) {
  const post = await postForMod(user, postId);
  if (pinned && !post.pinned) {
    if (post.status !== 'visible' && post.status != null)
      throw new HttpError(400, 'Restore the post before pinning it');
    // status $nin: older posts have no status field and still count.
    const count = await CommunityPost.countDocuments({
      community: post.community,
      pinned: true,
      status: { $nin: ['hidden', 'removed'] },
    });
    if (count >= MAX_PINNED)
      throw new HttpError(400, `A community can pin at most ${MAX_PINNED} posts. Unpin one first.`);
  }
  await CommunityPost.updateOne({ _id: post._id }, { $set: { pinned: Boolean(pinned) } });
  await log(user, post.community, pinned ? 'pin' : 'unpin', { post: post._id });
  return { pinned: Boolean(pinned) };
}

/** Put a hidden post back. Reports and downvotes won't hide it again by themselves. */
async function restorePost(user, postId) {
  const post = await postForMod(user, postId);
  if (post.status !== 'hidden') throw new HttpError(400, 'Only hidden posts can be restored');
  await CommunityPost.updateOne({ _id: post._id }, { $set: { status: 'visible', approvedAt: new Date() } });
  await log(user, post.community, 'restore', { post: post._id });
  return { status: 'visible' };
}

/** A comment and its community, for a moderator action. */
async function commentForMod(user, commentId) {
  assertId(commentId, 'comment');
  const comment = await CommunityComment.findById(commentId, 'post status').populate('post', 'community').lean();
  if (!comment || comment.status === 'removed' || !comment.post) throw new HttpError(404, 'Comment not found');
  await requireModerator(user, comment.post.community);
  return { comment, community: comment.post.community };
}

/** Put a hidden comment back (it counts in the post's comment count again). */
async function restoreComment(user, commentId) {
  const { comment, community } = await commentForMod(user, commentId);
  if (comment.status !== 'hidden') throw new HttpError(400, 'Only hidden comments can be restored');
  await CommunityComment.updateOne({ _id: comment._id }, { $set: { status: 'visible', approvedAt: new Date() } });
  await CommunityPost.updateOne({ _id: comment.post._id }, { $inc: { commentCount: 1 } });
  await log(user, community, 'restore', { comment: comment._id });
  return { status: 'visible' };
}

/**
 * Ban (banned: true) or unban (false) a user in a community. They can still
 * read, but can't post or comment there. Moderators can't be banned.
 */
async function setBan(user, slug, targetId, banned, reason = '') {
  assertSlug(slug);
  await requireModerator(user, slug);
  assertId(targetId, 'user');
  if (String(targetId) === String(user._id)) throw new HttpError(400, "You can't ban yourself");
  if (!(await User.exists({ _id: targetId }))) throw new HttpError(404, 'User not found');
  if (await isModerator(targetId, slug)) throw new HttpError(400, "Moderators can't be banned");

  if (banned) {
    const clean = typeof reason === 'string' ? reason.trim().slice(0, 200) : '';
    await CommunityBan.updateOne(
      { user: targetId, community: slug },
      { $set: { by: user._id, reason: clean } },
      { upsert: true }
    );
  } else {
    await CommunityBan.deleteOne({ user: targetId, community: slug });
  }
  await log(user, slug, banned ? 'ban' : 'unban', { target: targetId });
  return { banned: Boolean(banned) };
}

module.exports = {
  MAX_PINNED,
  isModerator,
  isBanned,
  log,
  info,
  queue,
  setPinned,
  restorePost,
  restoreComment,
  setBan,
};
