const express = require('express');
const env = require('../../config/env');
const router = express.Router();
const Reel = require('./reel.model');
const {
  resolveAffiliation,
  afterTagged,
  agencyReels,
  stayReels,
  tapeStats,
  userReels,
  trendingReels,
} = require('./reels.service');
const feed = require('../feed/feed.service');
const places = require('../places/places.service');
const engagement = require('./engagement.service');
const rateLimit = require('../../shared/middleware/rateLimit');
const { asyncHandler } = require('../../shared/http');
const limitEngage = rateLimit({ name: 'reel-like', max: 120 });
const limitComment = rateLimit({ name: 'reel-comment', max: 10 });
// Each share can reach up to 15 chats, so keep the number of share calls low.
const limitShare = rateLimit({ name: 'reel-share', max: 20 });
const shareService = require('../chat/share.service');
const { linksFor } = require('./reelLinkPage');
const { auth, optionalAuth } = require('../../shared/middleware/auth');

// GET /api/reels/mine — the signed-in user's own tapes (incl. still processing)
router.get('/mine', auth, async (req, res, next) => {
  try {
    const reels = await Reel.find({ user: req.user._id })
      .populate('user', 'name explorerTier avatar')
      .populate('agency', 'name location isVerified')
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.json(reels);
  } catch (error) {
    next(error);
  }
});

// GET /api/reels/user/:userId — someone's public tapes (their profile grid)
router.get('/user/:userId', async (req, res, next) => {
  try {
    if (!/^[a-f0-9]{24}$/.test(req.params.userId)) return res.json([]);
    res.json(await userReels(req.params.userId));
  } catch (error) {
    next(error);
  }
});

// GET /api/reels/liked-ids — tapes I liked (fills the hearts)
router.get(
  '/liked-ids',
  auth,
  asyncHandler(async (req, res) => {
    res.json(await engagement.likedIds(req.user._id));
  })
);

// GET /api/reels/stats — { tapes, spots } for the Home live-map card
router.get('/stats', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'public, max-age=60');
    res.json(await tapeStats());
  } catch (error) {
    next(error);
  }
});

// GET /api/reels?cursor=&limit=&agency= — the same paged, cached feed as
// GET /api/feed (kept so older app builds keep working). See feed.service.js.
router.get(
  '/',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const { cursor, limit, agency } = req.query;
    res.json(await feed.getFeedPage({ cursor, limit, agency, userId: req.user?._id }));
  })
);

// GET /api/reels/trending — top 6 playable tapes by likes (cached 5 min)
router.get(
  '/trending',
  asyncHandler(async (req, res) => {
    res.json(await trendingReels());
  })
);

// POST /api/reels — create a tape from a mediaUrl. Dev/test only: it would let
// anyone point a tape at any outside video. Real posting is POST /api/media/reels,
// which only accepts a file actually uploaded to our R2 bucket.
router.post('/', auth, async (req, res, next) => {
  if (env.isProd) return res.status(410).json({ message: 'Use /api/media/reels to post a tape' });
  try {
    // agencyId / isAffiliate from the client are ignored: tagging comes only from a verified booking.
    const { caption, tags, location, bookingId, stayBookingId, imageType, musicTitle, mediaUrl, muted } =
      req.body || {};

    const postingUser = req.user; // posting requires sign-in
    const affiliation = await resolveAffiliation(postingUser, bookingId, stayBookingId);

    const reel = new Reel({
      user: postingUser._id,
      ...affiliation,
      caption: typeof caption === 'string' ? caption.slice(0, 2200) : '',
      tags: Array.isArray(tags) ? tags.filter((t) => typeof t === 'string').slice(0, 30) : [],
      location: typeof location === 'string' ? location.slice(0, 200) : '',
      imageType: imageType || 'mountain',
      mediaUrl: mediaUrl || '',
      musicTitle: musicTitle || '',
      muted: muted === true,
      creatorHandle: `@${postingUser.name.toLowerCase().replace(/\s+/g, '_')}`,
      creatorTier: postingUser.explorerTier || 'bronze',
      likes: 0,
      comments: 0,
      shares: 0,
    });

    await reel.save();
    await afterTagged(reel); // tagged to a trip: slot noted + pending points
    places.warm(reel.location); // map pin for this location (background)
    await feed.onReelReady(reel); // playable straight away: into the feed now

    const populatedReel = await Reel.findById(reel._id)
      .populate('user', 'name explorerTier avatar')
      .populate('agency', 'name location startingPrice rating imageType');

    res.status(201).json(populatedReel);
  } catch (error) {
    next(error);
  }
});

// Likes: PUT to like, DELETE to unlike (both safe to repeat).
router.put(
  '/:id/like',
  auth,
  limitEngage,
  asyncHandler(async (req, res) => {
    res.json(await engagement.like(req.user, req.params.id));
  })
);
router.delete(
  '/:id/like',
  auth,
  limitEngage,
  asyncHandler(async (req, res) => {
    res.json(await engagement.unlike(req.user, req.params.id));
  })
);

// GET /api/reels/:id/link → { webUrl, appUrl } (the sheet's "Copy link", Gmail…)
router.get(
  '/:id/link',
  asyncHandler(async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(404).json({ message: 'Tape not found' });
    return res.json(linksFor(req.params.id, req));
  })
);

// POST /api/reels/:id/share { userIds?, conversationIds?, text?, clientId? }
// Sends the tape into chats (the "send to" sheet). See chat/share.service.js.
// → 200 { sent: [{ conversationId, message }], failed: [{ ..., reason }], shares }
router.post(
  '/:id/share',
  auth,
  limitShare,
  asyncHandler(async (req, res) => {
    res.json(await shareService.shareReel(req.user._id, req.params.id, req.body || {}));
  })
);

// Comments (Instagram-style: replies one level deep, likes on comments)
// GET /api/reels/:id/comments?before=<cursor> → top-level comments, newest first
router.get(
  '/:id/comments',
  optionalAuth, // signed in → each comment says likedByMe
  asyncHandler(async (req, res) => {
    res.json(await engagement.listComments(req.params.id, req.query, req.user?._id));
  })
);
// POST /api/reels/:id/comments { text, parentId?, clientId? }
// clientId makes it safe to retry: the same one returns the same comment.
router.post(
  '/:id/comments',
  auth,
  limitComment,
  asyncHandler(async (req, res) => {
    const { text, parentId, clientId } = req.body || {};
    res.status(201).json(await engagement.addComment(req.user, req.params.id, text, { parentId, clientId }));
  })
);
// GET /api/reels/comments/:commentId/replies?after=<cursor> → replies, oldest first
router.get(
  '/comments/:commentId/replies',
  optionalAuth,
  asyncHandler(async (req, res) => {
    res.json(await engagement.listReplies(req.params.commentId, req.query, req.user?._id));
  })
);
// PUT / DELETE /api/reels/comments/:commentId/like → { liked, likes } (idempotent)
router.put(
  '/comments/:commentId/like',
  auth,
  limitEngage,
  asyncHandler(async (req, res) => {
    res.json(await engagement.likeComment(req.user, req.params.commentId));
  })
);
router.delete(
  '/comments/:commentId/like',
  auth,
  limitEngage,
  asyncHandler(async (req, res) => {
    res.json(await engagement.unlikeComment(req.user, req.params.commentId));
  })
);
router.delete(
  '/comments/:commentId',
  auth,
  asyncHandler(async (req, res) => {
    await engagement.deleteComment(req.user, req.params.commentId);
    res.json({ message: 'Deleted' });
  })
);

// GET /api/reels/stay/:stayId — guest tapes of a hostel/stay (its page)
router.get(
  '/stay/:stayId',
  asyncHandler(async (req, res) => {
    if (!/^[a-f0-9]{24}$/.test(req.params.stayId)) return res.json([]);
    res.json(await stayReels(req.params.stayId));
  })
);

// GET /api/reels/agency/:agencyId — Reels for a specific agency
router.get('/agency/:agencyId', async (req, res, next) => {
  try {
    if (!/^[a-f0-9]{24}$/.test(req.params.agencyId)) return res.json([]);
    res.json(await agencyReels(req.params.agencyId));
  } catch (error) {
    next(error);
  }
});

// DELETE /api/reels/:id — delete my tape everywhere (DB, feed, likes/comments, R2 files).
// Someone else's tape answers 404, exactly like a missing one.
router.delete(
  '/:id',
  auth,
  rateLimit({ name: 'reel-delete', max: 30 }),
  asyncHandler(async (req, res) => {
    res.json(await require('./reels.remove').deleteOwnReel(req.user, req.params.id));
  })
);

// GET /api/reels/:id: one playable tape, shaped like a feed item (Home's
// "Tape of the day" and shared links open the viewer by id). Served from
// the cached card plus live counts (see feed.getReel), never private fields.
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(404).json({ message: 'Tape not found' });
    const reel = await feed.getReel(req.params.id);
    if (!reel) return res.status(404).json({ message: 'Tape not found' });
    res.set('Cache-Control', 'public, max-age=60');
    return res.json(reel);
  })
);

module.exports = router;
