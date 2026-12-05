const express = require('express');
const { asyncHandler, HttpError } = require('../../shared/http');
const rateLimit = require('../../shared/middleware/rateLimit');
const { happeningPage } = require('../regionHub/hub.happening');

const router = express.Router();
const limit = rateLimit({ name: 'happening', max: 120 });

// GET /api/happening?cursor=&limit=20: "Happening now" across India, paged.
router.get(
  '/',
  limit,
  asyncHandler(async (req, res) => {
    const cursor = req.query.cursor === undefined || req.query.cursor === '' ? 0 : Number(req.query.cursor);
    const size = req.query.limit === undefined ? 20 : Number(req.query.limit);
    if (!Number.isInteger(cursor) || cursor < 0 || cursor > 10000) throw new HttpError(400, 'Bad cursor');
    if (!Number.isInteger(size) || size < 1 || size > 50) throw new HttpError(400, 'limit must be 1-50');
    res.set('Cache-Control', 'public, max-age=60');
    res.json(await happeningPage({ cursor, limit: size }));
  })
);

module.exports = router;
