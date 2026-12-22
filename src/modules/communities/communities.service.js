/**
 * Communities: membership, posts, comments and votes, shared by every device.
 * The community catalogue (names, covers) ships in the app; the server only
 * accepts the known slugs below so nobody can invent communities.
 */
const { parseCursor, olderThan, newerThan, pageSize, page } = require('../../shared/cursor');
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const presence = require('../../shared/presence');
const {
  REPORT_REASONS,
  POST_TYPES,
  CommunityMember,
  CommunityPost,
  CommunityComment,
  CommunityVote,
  CommunityReport,
  CommunityModerator,
  CommunityBan,
} = require('./community.models');

const { SLUGS } = require('./communities.catalog');
const { checkCanPost } = require('./communities.rules');
const { typeFields } = require('./communities.postTypes');
const trust = require('./communities.trust');
const { checkPostPhotos } = require('./communities.photos');
const joinTrip = require('./communities.joinTrip');
const moderation = require('./communities.moderation');
const { trendingTime } = require('./communities.trending');
const chat = require('../chat/chat.service');
const PUBLIC_USER = 'name username avatar role'; // role: for the "Operator" badge
const LIMITS = { title: 200, body: 5000, comment: 1000 };

// A post is hidden for review once this many different people report it,
// or once its score falls this low. A comment: reports only (no votes).
const AUTO_HIDE = { reports: 3, score: -5 };
// Statuses nobody else may see or interact with.
const NOT_SHOWN = ['hidden', 'removed'];
// "Not hidden and not removed", written this way so older rows saved
// before `status` existed (no field at all) still count as visible.
const IS_OPEN = { status: { $nin: NOT_SHOWN } };

/**
 * Filter: what one viewer may see in a list. Everyone sees open rows; the
 * author also sees their own hidden ones (shown as "under review" in the app,
 * so they don't think it vanished and post it again).
 */
function shownTo(viewerId) {
  return viewerId ? { $or: [IS_OPEN, { status: 'hidden', user: viewerId }] } : IS_OPEN;
}

const assertSlug = (slug) => {
  if (!SLUGS.has(slug)) throw new HttpError(404, 'Community not found');
};
const assertId = (id, what = 'post') => {
  if (typeof id !== 'string' || !mongoose.isValidObjectId(id)) throw new HttpError(400, `Invalid ${what}`);
};
const assertReason = (reason) => {
  if (!REPORT_REASONS.includes(reason)) {
    throw new HttpError(400, `Reason must be one of: ${REPORT_REASONS.join(', ')}`);
  }
};
const sameUser = (a, b) => String(a?._id || a) === String(b?._id || b);
const cleanText = (v, max, what, required = true) => {
  const t = typeof v === 'string' ? v.trim() : '';
  if (required && !t) throw new HttpError(400, `${what} is required`);
  if (t.length > max) throw new HttpError(400, `${what} must be under ${max} characters`);
  return t;
};

/** A copy without reportCount: how many people reported something stays private. */
function withoutReportCount(row) {
  const copy = { ...row };
  delete copy.reportCount;
  return copy;
}

/**
 * A buddy post's trip, as the app sees it: who asked to join stays private;
 * the app gets how many asked, and whether you did.
 */
function shapeBuddy(buddy, viewerId) {
  if (!buddy?.startDate) return null; // not a buddy post (or an old "Meet-up" post with no dates)
  const { requestedBy = [], ...trip } = buddy;
  return {
    ...trip,
    requestCount: requestedBy.length,
    requestedByMe: Boolean(viewerId) && requestedBy.some((id) => sameUser(id, viewerId)),
  };
}

/** A trip report's proof, as the app sees it: what it is, never the booking itself. */
const shapeProof = (proof) =>
  proof?.kind ? { kind: proof.kind, label: proof.label, reel: proof.reel ? String(proof.reel) : null } : null;

function shape(post, myVotes, viewerId) {
  return {
    ...withoutReportCount(post),
    type: post.type || 'question', // older posts have no type
    proof: shapeProof(post.proof),
    buddy: shapeBuddy(post.buddy, viewerId),
    status: post.status || 'visible',
    userVote: myVotes.get(String(post._id)) || 0,
    isMine: viewerId ? sameUser(post.user, viewerId) : false,
  };
}

/**
 * Adds `authorBadges` (e.g. ['been-there'], ['operator']) to shaped posts or
 * comments, for the whole page at once (see communities.trust.js).
 */
async function withBadges(slug, rows) {
  if (!slug || !rows.length) return rows;
  const badges = await trust.badgesFor(
    slug,
    rows.map((r) => r.user)
  );
  return rows.map((r) => ({ ...r, authorBadges: badges.get(String(r.user?._id)) || [] }));
}

/** Posts ready for the app: author badges, and booking info on "Join my trip" posts. */
async function finishPosts(slug, rows, viewerId) {
  return joinTrip.withJoinInfo(await withBadges(slug, rows), viewerId);
}

/** Filter: posts still in date. Conditions and buddy posts expire; the rest never do. */
const notExpired = () => ({ $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] });

function shapeComment(comment, viewerId) {
  return {
    ...withoutReportCount(comment),
    status: comment.status || 'visible',
    isMine: sameUser(comment.user, viewerId),
  };
}

async function votesFor(viewerId, postIds) {
  if (!viewerId || !postIds.length) return new Map();
  const rows = await CommunityVote.find({ user: viewerId, post: { $in: postIds } }).lean();
  return new Map(rows.map((r) => [String(r.post), r.value]));
}

/**
 * Real numbers per community: { slug: { members, online } }.
 * members = people who joined; online = those members with the app open now
 * (from shared/presence, so it scales with it).
 */
async function memberStats() {
  const ids = (await presence.onlineUserIds()).filter((id) => mongoose.isValidObjectId(id));
  const [all, live] = await Promise.all([
    CommunityMember.aggregate([{ $group: { _id: '$community', n: { $sum: 1 } } }]),
    ids.length
      ? CommunityMember.aggregate([
          { $match: { user: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) } } },
          { $group: { _id: '$community', n: { $sum: 1 } } },
        ])
      : [],
  ]);
  const out = Object.fromEntries([...SLUGS].map((s) => [s, { members: 0, online: 0 }]));
  for (const r of all) if (out[r._id]) out[r._id].members = r.n;
  for (const r of live) if (out[r._id]) out[r._id].online = r.n;
  return out;
}

async function joinedSlugs(userId) {
  return (await CommunityMember.find({ user: userId }).lean()).map((m) => m.community);
}

async function join(user, slug) {
  assertSlug(slug);
  await CommunityMember.updateOne(
    { user: user._id, community: slug },
    { $setOnInsert: { user: user._id, community: slug } },
    { upsert: true }
  );
  return { joined: true };
}

async function leave(user, slug) {
  assertSlug(slug);
  await CommunityMember.deleteOne({ user: user._id, community: slug });
  return { joined: false };
}

/** Older app builds: the latest 100 posts as a plain array. */
async function listPosts(slug, viewerId) {
  return (await listPostsPage(slug, viewerId, { limit: 100 })).posts;
}

/**
 * The two ways a feed can be ordered, and the post field each one sorts by
 * (newest first). See communities.trending.js for how Trending works.
 */
const FEED_SORT_FIELDS = {
  new: 'createdAt', // when it was posted
  trending: 'trendingAt', // when it was posted, moved later by its votes
};

/**
 * A community's posts, one page at a time.
 *   sort  'new' (default: newest first) or 'trending' (see communities.trending.js)
 * Next page: `cursor` = the returned `nextCursor`, with the same `sort`.
 * @returns {{ posts: Array, nextCursor: string|null }}
 */
async function listPostsPage(slug, viewerId, { cursor, limit, type, sort } = {}) {
  assertSlug(slug);
  // Unknown or missing sort → New, which is what older app builds expect.
  let sortField = FEED_SORT_FIELDS.new;
  if (sort === 'trending') sortField = FEED_SORT_FIELDS.trending;

  const filter = {
    community: slug,
    // $and: each of these may use $or, and two $or keys in one object would clash.
    $and: [shownTo(viewerId), notExpired(), olderThan(parseCursor(cursor), sortField)],
  };
  // ?type=buddy → only that kind. Older posts with no type count as questions.
  if (POST_TYPES.includes(type)) {
    filter.$and.push(type === 'question' ? { type: { $in: ['question', null] } } : { type });
  }
  // Sorted by the chosen field, then _id to break ties (the cursor needs
  // both). Each sort has its own index: { community, createdAt } or
  // { community, trendingAt }.
  const order = { [sortField]: -1, _id: -1 };
  const query = CommunityPost.find(filter).sort(order).populate('user', PUBLIC_USER).lean();
  const { rows, nextCursor } = await page(query, pageSize(limit, 20, 100), sortField);
  const mine = await votesFor(
    viewerId,
    rows.map((p) => p._id)
  );
  const posts = await finishPosts(
    slug,
    rows.map((p) => shape(p, mine, viewerId)),
    viewerId
  );
  // First page: also the pinned posts, for the app to show on top. They stay
  // in `posts` too, so older app builds (which ignore `pinned`) still see them.
  if (!cursor) return { posts, nextCursor, pinned: await pinnedPosts(slug, viewerId) };
  return { posts, nextCursor };
}

/** A community's pinned posts (visible and in date), newest first. */
async function pinnedPosts(slug, viewerId) {
  const rows = await CommunityPost.find({ community: slug, pinned: true, $and: [IS_OPEN, notExpired()] })
    .sort({ createdAt: -1 })
    .limit(moderation.MAX_PINNED)
    .populate('user', PUBLIC_USER)
    .lean();
  const mine = await votesFor(
    viewerId,
    rows.map((p) => p._id)
  );
  return finishPosts(
    slug,
    rows.map((p) => shape(p, mine, viewerId)),
    viewerId
  );
}

/**
 * A post's comments, oldest first (a thread reads top to bottom), one page
 * at a time. Next page: `after` = the returned `nextCursor`.
 * @returns {{ comments: Array, nextCursor: string|null }}
 */
async function listComments(postId, viewerId, { after, limit } = {}) {
  assertId(postId);
  const query = CommunityComment.find({ post: postId, $and: [shownTo(viewerId), newerThan(parseCursor(after))] })
    .sort({ createdAt: 1, _id: 1 }) // uses the { post, createdAt } index
    .populate('user', PUBLIC_USER)
    .lean();
  const { rows, nextCursor } = await page(query, pageSize(limit, 30, 100));
  // Badges depend on the community (its regions): find the post's.
  const post = rows.length ? await CommunityPost.findById(postId, 'community').lean() : null;
  const comments = await withBadges(
    post?.community,
    rows.map((c) => shapeComment(c, viewerId))
  );
  return { comments, nextCursor };
}

/** What you can attach as proof to a trip report here (see communities.trust.js). */
async function reportProofs(user, slug, { limit } = {}) {
  assertSlug(slug);
  return trust.reportProofsFor(user._id, slug, { limit });
}

/** "Join my trip": the trips you can post for (see communities.joinTrip.js). */
async function joinableTrips(user, slug, { place } = {}) {
  assertSlug(slug);
  return joinTrip.joinableTrips(user._id, { place });
}

/** For the app's "New post" button: { canPost, reason?, code?, postsLeftToday? }. */
async function canPost(user, slug) {
  assertSlug(slug);
  const check = await checkCanPost(user, slug);
  if (check.canPost) return check;
  return { canPost: false, code: check.code, reason: check.reason };
}

async function createPost(user, slug, body = {}) {
  assertSlug(slug);
  // The posting rules (member, account age or a tape, daily cap): see communities.rules.js
  const check = await checkCanPost(user, slug);
  if (!check.canPost) throw new HttpError(check.status, check.reason, check.code);

  const fields = typeFields(body); // type, flair, and that type's own fields (place, dates…)
  // A trip report must come with proof: a completed booking or your own tape from here.
  if (fields.type === 'report') {
    fields.proof = await trust.checkReportProof(user._id, slug, body.proof);
    if (!fields.proof) {
      throw new HttpError(
        400,
        'Trip reports need proof: a completed trip booked on TripTape, or a tape you posted from this region',
        'PROOF_REQUIRED'
      );
    }
  }

  // "Join my trip": a TripTape trip and one of its dates (communities.joinTrip.js).
  if (fields.type === 'buddy') Object.assign(fields, await joinTrip.checkJoinTrip(body));

  const title = cleanText(body.title, LIMITS.title, 'Title');
  const text = cleanText(body.body, LIMITS.body, 'Post', false);
  const photos = await checkPostPhotos(body.photos, user._id); // last: it asks storage

  // A new post has no votes yet, so its trending time is simply now.
  const now = new Date();
  const post = await CommunityPost.create({
    community: slug,
    user: user._id,
    title,
    body: text,
    ...(photos.length ? { photos } : {}),
    ...fields,
    createdAt: now,
    trendingAt: trendingTime(0, now),
  });
  const full = await CommunityPost.findById(post._id).populate('user', PUBLIC_USER).lean();
  const [shaped] = await finishPosts(slug, [shape(full, new Map(), user._id)], user._id);
  return shaped;
}

/**
 * One post with the first page of its comments. `commentsNextCursor`
 * fetches the rest (listComments). Older app builds (no `paged`) get up to
 * 500 comments at once, as before.
 */
async function getPost(postId, viewerId, { paged } = {}) {
  assertId(postId);
  const post = await CommunityPost.findById(postId).populate('user', PUBLIC_USER).lean();
  // Removed: gone for everyone. Hidden: only its author can still open it.
  const canSee = post && post.status !== 'removed' && (post.status !== 'hidden' || sameUser(post.user, viewerId));
  if (!canSee) throw new HttpError(404, 'Post not found');
  const [{ comments, nextCursor }, mine] = await Promise.all([
    listComments(postId, viewerId, { limit: paged ? 30 : 500 }),
    votesFor(viewerId, [post._id]),
  ]);
  const [shaped] = await finishPosts(post.community, [shape(post, mine, viewerId)], viewerId);
  return { ...shaped, comments, commentsNextCursor: nextCursor };
}

async function addComment(user, postId, text) {
  assertId(postId);
  const clean = cleanText(text, LIMITS.comment, 'Comment');
  const post = await CommunityPost.findOne({ _id: postId, ...IS_OPEN }, 'community').lean();
  if (!post) throw new HttpError(404, 'Post not found');
  if (await moderation.isBanned(user._id, post.community)) {
    throw new HttpError(403, "You've been banned from this community", 'BANNED');
  }
  const c = await CommunityComment.create({ post: postId, user: user._id, text: clean });
  await CommunityPost.updateOne({ _id: postId }, { $inc: { commentCount: 1 } });
  const full = await CommunityComment.findById(c._id).populate('user', PUBLIC_USER).lean();
  const [shaped] = await withBadges(post.community, [shapeComment(full, user._id)]);
  return shaped;
}

/**
 * value: 1, -1 or 0 (clear). The score is recounted from the vote rows
 * (ups minus downs, on top of a starter post's baseScore), so it is always
 * exact and repeats are harmless. The post's place in Trending moves with it.
 */
async function vote(user, postId, value) {
  assertId(postId);
  const v = Number(value);
  if (![1, -1, 0].includes(v)) throw new HttpError(400, 'Vote must be 1, -1 or 0');
  const post = await CommunityPost.findOne({ _id: postId, ...IS_OPEN }, 'baseScore createdAt').lean();
  if (!post) throw new HttpError(404, 'Post not found');

  if (v === 0) await CommunityVote.deleteOne({ user: user._id, post: postId });
  else await CommunityVote.updateOne({ user: user._id, post: postId }, { $set: { value: v } }, { upsert: true });

  const [agg] = await CommunityVote.aggregate([
    { $match: { post: new mongoose.Types.ObjectId(postId) } },
    { $group: { _id: null, score: { $sum: '$value' } } },
  ]);
  const score = (post.baseScore || 0) + (agg?.score || 0);
  const trendingAt = trendingTime(score, post.createdAt);
  await CommunityPost.updateOne({ _id: postId }, { $set: { score, trendingAt } });
  await hidePostIfNeeded(postId); // heavily downvoted → hidden for review
  return { score, userVote: v };
}

// ---------------------------------------------------------------------------
// Question posts: the best answer. Buddy posts: request to join.
// ---------------------------------------------------------------------------

/**
 * The asker marks one comment as the best answer (commentId), or clears it
 * (null). Only on question posts, only by the post's author.
 */
async function acceptAnswer(user, postId, commentId) {
  assertId(postId);
  const post = await CommunityPost.findOne({ _id: postId, ...IS_OPEN }, 'user type').lean();
  if (!post) throw new HttpError(404, 'Post not found');
  if (!sameUser(post.user, user._id)) throw new HttpError(403, 'Only the person who asked can pick the best answer');
  if ((post.type || 'question') !== 'question') throw new HttpError(400, 'Only questions have a best answer');

  if (commentId === null) {
    await CommunityPost.updateOne({ _id: post._id }, { $set: { acceptedComment: null } });
    return { acceptedComment: null };
  }
  assertId(commentId, 'comment');
  const comment = await CommunityComment.exists({ _id: commentId, post: post._id, ...IS_OPEN });
  if (!comment) throw new HttpError(404, 'Comment not found');
  await CommunityPost.updateOne({ _id: post._id }, { $set: { acceptedComment: comment._id } });
  return { acceptedComment: String(comment._id) };
}

const tripDates = (b) => {
  const fmt = (d) => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return `${fmt(b.startDate)} – ${fmt(b.endDate)}`;
};

/**
 * "Request to join" on a buddy post: opens a chat with the author and sends
 * them a first message about the trip. Asking twice sends nothing new; it
 * just opens the same chat again.
 * @returns {{ conversation, requestCount }}
 */
async function requestToJoin(user, postId) {
  assertId(postId);
  const post = await CommunityPost.findOne({ _id: postId, type: 'buddy', ...IS_OPEN, ...notExpired() }).lean();
  if (!post || !post.buddy?.startDate) throw new HttpError(404, 'Trip not found');
  if (sameUser(post.user, user._id)) throw new HttpError(400, "That's your own trip");
  // Messaging opens once you've booked the same trip and date, so plans
  // don't move off TripTape before anyone books.
  if (post.buddy.trip && !(await joinTrip.hasBookedPostTrip(user._id, post))) {
    throw new HttpError(403, 'Book this trip on the same date first, then you can message them.', 'BOOK_FIRST');
  }

  // Add you to the list only if you aren't on it yet. (Not modifiedCount: Mongoose
  // bumps updatedAt on every update, so that is always 1. matchedCount is 1 only
  // when the "not on the list yet" filter matched.)
  const res = await CommunityPost.updateOne(
    { _id: post._id, 'buddy.requestedBy': { $ne: user._id } },
    { $push: { 'buddy.requestedBy': user._id } }
  );
  const isNew = res.matchedCount === 1;

  const conversation = await chat.findOrCreateConversation(user._id, { userId: String(post.user) });
  if (isNew) {
    await chat.checkSendRate(user._id);
    const text = post.buddy.trip
      ? `Hi! I've booked ${post.buddy.tripName} (${tripDates(post.buddy)}) too, through your post. See you there!`
      : `Hi! I'd like to join your trip "${post.title}" (${post.place}, ${tripDates(post.buddy)}).`;
    // clientId: the chat module stores one message per (chat, sender, clientId), so
    // one id per post = one join message per trip, even if this runs twice.
    await chat.sendMessage(conversation._id, user._id, { text, clientId: `join-${post._id}` });
  }
  const after = await CommunityPost.findById(post._id, 'buddy.requestedBy').lean();
  return { conversation, requestCount: after.buddy.requestedBy.length };
}

// ---------------------------------------------------------------------------
// Reports, auto-hide and delete
// ---------------------------------------------------------------------------

/**
 * Hides an open post once it has enough reports or a low enough score.
 * One atomic update: the conditions are checked by the database, so two
 * reports arriving together can't race each other.
 */
async function hidePostIfNeeded(postId) {
  await CommunityPost.updateOne(
    {
      _id: postId,
      ...IS_OPEN,
      approvedAt: null, // a moderator restored it: reports and downvotes alone don't hide it again
      $or: [{ reportCount: { $gte: AUTO_HIDE.reports } }, { score: { $lte: AUTO_HIDE.score } }],
    },
    { $set: { status: 'hidden' } }
  );
}

/** Same for a comment (reports only). The post's comment count drops by one. */
async function hideCommentIfNeeded(comment) {
  const res = await CommunityComment.updateOne(
    { _id: comment._id, ...IS_OPEN, approvedAt: null, reportCount: { $gte: AUTO_HIDE.reports } },
    { $set: { status: 'hidden' } }
  );
  if (res.matchedCount === 1) {
    // matched = it was open and had enough reports, so it just became hidden
    await CommunityPost.updateOne({ _id: comment.post }, { $inc: { commentCount: -1 } });
  }
}

/**
 * Saves one person's report. Returns true if it is new, false if they had
 * already reported this item (then nothing changes: one report per person).
 */
async function saveReport(key, reason) {
  try {
    // Upsert: insert only if there is no row for this user + item yet.
    const res = await CommunityReport.updateOne(key, { $setOnInsert: { reason } }, { upsert: true });
    return res.upsertedCount === 1;
  } catch (err) {
    if (err.code === 11000) return false; // the same report sent twice at once
    throw err;
  }
}

/** Report a post: { reason }. You can't report your own. */
async function reportPost(user, postId, reason) {
  assertId(postId);
  assertReason(reason);
  const post = await CommunityPost.findOne({ _id: postId, ...IS_OPEN }, 'user').lean();
  if (!post) throw new HttpError(404, 'Post not found');
  if (sameUser(post.user, user._id)) throw new HttpError(400, "You can't report your own post");

  if (await saveReport({ user: user._id, post: post._id, comment: null }, reason)) {
    await CommunityPost.updateOne({ _id: post._id }, { $inc: { reportCount: 1 } });
    await hidePostIfNeeded(post._id);
  }
  return { reported: true };
}

/** Report a comment: { reason }. You can't report your own. */
async function reportComment(user, commentId, reason) {
  assertId(commentId, 'comment');
  assertReason(reason);
  const comment = await CommunityComment.findOne({ _id: commentId, ...IS_OPEN }, 'user post').lean();
  if (!comment) throw new HttpError(404, 'Comment not found');
  if (sameUser(comment.user, user._id)) throw new HttpError(400, "You can't report your own comment");

  if (await saveReport({ user: user._id, post: null, comment: comment._id }, reason)) {
    await CommunityComment.updateOne({ _id: comment._id }, { $inc: { reportCount: 1 } });
    await hideCommentIfNeeded(comment);
  }
  return { reported: true };
}

/**
 * The author (or a moderator of its community) deletes a post. It is marked
 * `removed` rather than erased, so its reports and comments still point at
 * something. A moderator's removal is logged (communities.moderation.js).
 */
async function deletePost(user, postId) {
  assertId(postId);
  const post = await CommunityPost.findOne({ _id: postId, status: { $ne: 'removed' } }, 'user community').lean();
  if (!post) throw new HttpError(404, 'Post not found');
  const byModerator = !sameUser(post.user, user._id);
  if (byModerator && !(await moderation.isModerator(user._id, post.community))) {
    throw new HttpError(403, 'You can only delete your own post');
  }
  await CommunityPost.updateOne({ _id: post._id }, { $set: { status: 'removed', pinned: false } });
  if (byModerator) await moderation.log(user, post.community, 'remove', { post: post._id });
  return { removed: true };
}

/** The author (or a moderator) deletes a comment; the post's comment count drops if it was showing. */
async function deleteComment(user, commentId) {
  assertId(commentId, 'comment');
  const comment = await CommunityComment.findOne({ _id: commentId, status: { $ne: 'removed' } }).lean();
  if (!comment) throw new HttpError(404, 'Comment not found');
  const byModerator = !sameUser(comment.user, user._id);
  if (byModerator) {
    const post = await CommunityPost.findById(comment.post, 'community').lean();
    if (!post || !(await moderation.isModerator(user._id, post.community))) {
      throw new HttpError(403, 'You can only delete your own comment');
    }
    await moderation.log(user, post.community, 'remove', { comment: comment._id });
  }
  await CommunityComment.updateOne({ _id: comment._id }, { $set: { status: 'removed' } });
  const wasShowing = !NOT_SHOWN.includes(comment.status);
  if (wasShowing) await CommunityPost.updateOne({ _id: comment.post }, { $inc: { commentCount: -1 } });
  return { removed: true };
}

/** Account deletion: their posts (with replies + votes), comments, votes, memberships. */
async function removeUserData(userId) {
  const posts = (await CommunityPost.find({ user: userId }, '_id').lean()).map((p) => p._id);
  const comments = (await CommunityComment.find({ user: userId }, '_id').lean()).map((c) => c._id);
  await Promise.all([
    // reports they made, and reports about their posts and comments
    CommunityReport.deleteMany({ $or: [{ user: userId }, { post: { $in: posts } }, { comment: { $in: comments } }] }),
    CommunityComment.deleteMany({ $or: [{ user: userId }, { post: { $in: posts } }] }),
    CommunityVote.deleteMany({ $or: [{ user: userId }, { post: { $in: posts } }] }),
    CommunityMember.deleteMany({ user: userId }),
    CommunityModerator.deleteMany({ user: userId }),
    CommunityBan.deleteMany({ user: userId }),
  ]);
  await CommunityPost.deleteMany({ _id: { $in: posts } });
}

module.exports = {
  memberStats,
  joinedSlugs,
  join,
  leave,
  listPosts,
  listPostsPage,
  listComments,
  canPost,
  reportProofs,
  createPost,
  getPost,
  addComment,
  vote,
  acceptAnswer,
  requestToJoin,
  joinableTrips,
  reportPost,
  reportComment,
  deletePost,
  deleteComment,
  removeUserData,
};
