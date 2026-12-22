const express = require('express');
const { auth, optionalAuth } = require('../../shared/middleware/auth');
const rateLimit = require('../../shared/middleware/rateLimit');
const { asyncHandler } = require('../../shared/http');
const communities = require('./communities.service');
const moderation = require('./communities.moderation');

const router = express.Router();
const limitPost = rateLimit({ name: 'community-post', max: 5 });
const limitComment = rateLimit({ name: 'community-comment', max: 15 });
const limitVote = rateLimit({ name: 'community-vote', max: 120 });
const limitJoin = rateLimit({ name: 'community-join', max: 30 });
const limitReport = rateLimit({ name: 'community-report', max: 20 });

// GET /api/communities/stats -> { slug: { members, online } }
router.get(
  '/stats',
  asyncHandler(async (req, res) => {
    res.json(await communities.memberStats());
  })
);

// GET /api/communities/mine -> ['slug', ...]
router.get(
  '/mine',
  auth,
  asyncHandler(async (req, res) => {
    res.json(await communities.joinedSlugs(req.user._id));
  })
);

router.put(
  '/:slug/join',
  auth,
  limitJoin,
  asyncHandler(async (req, res) => {
    res.json(await communities.join(req.user, req.params.slug));
  })
);
router.delete(
  '/:slug/join',
  auth,
  limitJoin,
  asyncHandler(async (req, res) => {
    res.json(await communities.leave(req.user, req.params.slug));
  })
);

// GET /:slug/can-post → { canPost: true, postsLeftToday } or { canPost: false, code, reason }
// The app asks before opening the post composer (see communities.rules.js).
router.get(
  '/:slug/can-post',
  auth,
  asyncHandler(async (req, res) => {
    res.json(await communities.canPost(req.user, req.params.slug));
  })
);

// GET /:slug/info → { rules, joined, isModerator, banned } (signed out: rules only, the rest false)
router.get(
  '/:slug/info',
  optionalAuth,
  asyncHandler(async (req, res) => {
    res.json(await moderation.info(req.user, req.params.slug));
  })
);

// ── Moderators only (communities.moderation.js) ──

// GET /:slug/mod-queue → { posts, comments }: what reports or downvotes hid, with report reasons
router.get(
  '/:slug/mod-queue',
  auth,
  asyncHandler(async (req, res) => {
    res.json(await moderation.queue(req.user, req.params.slug));
  })
);
// PUT /:slug/bans/:userId { banned: true|false, reason? } → ban or unban from posting and commenting
router.put(
  '/:slug/bans/:userId',
  auth,
  asyncHandler(async (req, res) => {
    const { banned, reason } = req.body || {};
    res.json(await moderation.setBan(req.user, req.params.slug, req.params.userId, Boolean(banned), reason));
  })
);
// PUT /posts/:id/pin { pinned: true|false }
router.put(
  '/posts/:id/pin',
  auth,
  asyncHandler(async (req, res) => {
    res.json(await moderation.setPinned(req.user, req.params.id, Boolean(req.body?.pinned)));
  })
);
// PUT /posts/:id/restore, PUT /comments/:id/restore → put back something reports hid
router.put(
  '/posts/:id/restore',
  auth,
  asyncHandler(async (req, res) => {
    res.json(await moderation.restorePost(req.user, req.params.id));
  })
);
router.put(
  '/comments/:id/restore',
  auth,
  asyncHandler(async (req, res) => {
    res.json(await moderation.restoreComment(req.user, req.params.id));
  })
);

// GET /:slug/joinable-trips?place=Manali → { booked: [...], trips: [...] }: the
// TripTape trips you can post "Join my trip" for (yours first, then by place).
router.get(
  '/:slug/joinable-trips',
  auth,
  rateLimit({ name: 'joinable-trips', max: 120 }), // asked while typing a place
  asyncHandler(async (req, res) => {
    const place = String(req.query.place || '').slice(0, 100);
    res.json(await communities.joinableTrips(req.user, req.params.slug, { place }));
  })
);

// GET /:slug/report-proofs?limit=4 → { bookings, tapes, hasMore }: what can prove
// a trip report here. Without limit: all of them ("View all").
router.get(
  '/:slug/report-proofs',
  auth,
  asyncHandler(async (req, res) => {
    const n = Number.parseInt(req.query.limit, 10);
    const limit = n > 0 ? Math.min(n, 50) : undefined;
    res.json(await communities.reportProofs(req.user, req.params.slug, { limit }));
  })
);

// Posts
// GET /:slug/posts?paged=1&sort=trending|new&cursor=&limit=20 → { posts, nextCursor }
//   sort=new (the default): newest first. sort=trending: newest first, but each
//   post's votes move it later (communities.trending.js).
// Without `paged` (older app builds): the latest 100 as a plain array.
router.get(
  '/:slug/posts',
  optionalAuth,
  asyncHandler(async (req, res) => {
    if (req.query.paged) res.json(await communities.listPostsPage(req.params.slug, req.user?._id, req.query));
    else res.json(await communities.listPosts(req.params.slug, req.user?._id));
  })
);
router.post(
  '/:slug/posts',
  auth,
  limitPost,
  asyncHandler(async (req, res) => {
    res.status(201).json(await communities.createPost(req.user, req.params.slug, req.body));
  })
);
// GET /posts/:id?paged=1 → the post + its first 30 comments + commentsNextCursor
router.get(
  '/posts/:id',
  optionalAuth,
  asyncHandler(async (req, res) => {
    res.json(await communities.getPost(req.params.id, req.user?._id, { paged: Boolean(req.query.paged) }));
  })
);
// GET /posts/:id/comments?after=<cursor>&limit=30 → { comments, nextCursor }, oldest first
router.get(
  '/posts/:id/comments',
  optionalAuth,
  asyncHandler(async (req, res) => {
    res.json(await communities.listComments(req.params.id, req.user?._id, req.query));
  })
);
router.post(
  '/posts/:id/comments',
  auth,
  limitComment,
  asyncHandler(async (req, res) => {
    res.status(201).json(await communities.addComment(req.user, req.params.id, req.body?.text));
  })
);
router.put(
  '/posts/:id/vote',
  auth,
  limitVote,
  asyncHandler(async (req, res) => {
    res.json(await communities.vote(req.user, req.params.id, req.body?.value));
  })
);

// PUT /posts/:id/accept { commentId } → the asker picks the best answer (null clears it)
router.put(
  '/posts/:id/accept',
  auth,
  asyncHandler(async (req, res) => {
    const commentId = req.body?.commentId ?? null;
    res.json(await communities.acceptAnswer(req.user, req.params.id, commentId));
  })
);

// POST /posts/:id/join-request → buddy post: opens a chat with the author → { conversation, requestCount }
router.post(
  '/posts/:id/join-request',
  auth,
  limitJoin,
  asyncHandler(async (req, res) => {
    res.json(await communities.requestToJoin(req.user, req.params.id));
  })
);

// Delete your own post / comment (kept as "removed", hidden from everyone).
// A moderator of the community can delete anyone's (logged).
router.delete(
  '/posts/:id',
  auth,
  asyncHandler(async (req, res) => {
    res.json(await communities.deletePost(req.user, req.params.id));
  })
);
router.delete(
  '/comments/:id',
  auth,
  asyncHandler(async (req, res) => {
    res.json(await communities.deleteComment(req.user, req.params.id));
  })
);

// Report: body { reason: 'fake' | 'spam' | 'unsafe' | 'wrong-info' | 'other' }.
// Enough reports from different people hide the post or comment for review.
router.post(
  '/posts/:id/report',
  auth,
  limitReport,
  asyncHandler(async (req, res) => {
    res.json(await communities.reportPost(req.user, req.params.id, req.body?.reason));
  })
);
router.post(
  '/comments/:id/report',
  auth,
  limitReport,
  asyncHandler(async (req, res) => {
    res.json(await communities.reportComment(req.user, req.params.id, req.body?.reason));
  })
);

module.exports = router;
