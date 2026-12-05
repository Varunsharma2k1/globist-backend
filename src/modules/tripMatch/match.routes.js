/**
 * GET /api/trips/match?region&from&to&people&budgetMax&days&vibes=snow,trek
 * Mounted ahead of the trips router so "match" is never read as a trip id.
 * Public (guests can plan too), validated, rate-limited, cached.
 */
const express = require('express');
const rateLimit = require('../../shared/middleware/rateLimit');
const { asyncHandler } = require('../../shared/http');
const { parseMatchQuery } = require('./match.validate');
const { matchTrips } = require('./match.service');

const router = express.Router();

router.get(
  '/match',
  rateLimit({ name: 'trip-match', max: 60 }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'public, max-age=30');
    res.json(await matchTrips(parseMatchQuery(req.query)));
  })
);

module.exports = router;
