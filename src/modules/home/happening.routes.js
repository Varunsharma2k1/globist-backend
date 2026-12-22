const express = require('express');
const { asyncHandler, HttpError } = require('../../shared/http');
const rateLimit = require('../../shared/middleware/rateLimit');
const { happeningPage, LIST_KINDS } = require('../regionHub/hub.happening');
const { getItemPage } = require('../regionHub/hub.itemPage');

const router = express.Router();
const limit = rateLimit({ name: 'happening', max: 120 });

// GET /api/happening?cursor=&limit=20&kind=: "Happening now" across India, paged.
// kind (optional): event | weather | road.
router.get(
  '/',
  limit,
  asyncHandler(async (req, res) => {
    const cursor = req.query.cursor === undefined || req.query.cursor === '' ? 0 : Number(req.query.cursor);
    const size = req.query.limit === undefined ? 20 : Number(req.query.limit);
    const kind = req.query.kind === undefined || req.query.kind === '' ? null : String(req.query.kind);
    if (!Number.isInteger(cursor) || cursor < 0 || cursor > 10000) throw new HttpError(400, 'Bad cursor');
    if (!Number.isInteger(size) || size < 1 || size > 50) throw new HttpError(400, 'limit must be 1-50');
    if (kind && !LIST_KINDS.has(kind)) throw new HttpError(400, 'kind must be event, weather or road');
    res.set('Cache-Control', 'public, max-age=60');
    res.json(await happeningPage({ cursor, limit: size, kind }));
  })
);

// GET /api/happening/:slug: one item's page: what and when, plus trips to
// book, tapes and more happening there. Works for "Don't miss" items too.
router.get(
  '/:slug',
  limit,
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    res.json(await getItemPage(req.params.slug));
  })
);

module.exports = router;
