/**
 * Feed (HLD flow A). The paging, caching and likedByMe logic lives in
 * feed.service.js; this file only reads the query string.
 * Personalised feeds (feed:{userId} sorted sets filled by the fan-out worker)
 * will slot in behind the same endpoint later.
 */
const express = require('express');
const { optionalAuth } = require('../../shared/middleware/auth');
const { asyncHandler } = require('../../shared/http');
const { getFeedPage } = require('./feed.service');

const router = express.Router();

// GET /api/feed?cursor=<nextCursor>&limit=10
// → { reels: [...each with likedByMe when signed in], nextCursor, hasMore }
router.get(
  '/',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const { cursor, limit } = req.query;
    res.json(await getFeedPage({ cursor, limit, userId: req.user?._id }));
  })
);

module.exports = router;
