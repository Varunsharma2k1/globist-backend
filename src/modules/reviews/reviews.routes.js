const express = require('express');
const { auth } = require('../../shared/middleware/auth');
const rateLimit = require('../../shared/middleware/rateLimit');
const { asyncHandler } = require('../../shared/http');
const ratings = require('./ratings.service');

const router = express.Router();

// Reviews on an agency's page come only from travellers who finished a trip
// with it (the star ratings below); there is no open comment box.

// ---- Star ratings for finished trips ----
const limitRate = rateLimit({ name: 'rating-post', max: 10 });

// GET /api/reviews/agency/:agencyId/ratings -> { average, count, breakdown, ratings, hasMore }
router.get(
  '/agency/:agencyId/ratings',
  asyncHandler(async (req, res) => {
    res.json(await ratings.forAgency(req.params.agencyId, req.query));
  })
);

// GET /api/reviews/mine -> { [bookingId]: { stars, text } }
router.get(
  '/mine',
  auth,
  asyncHandler(async (req, res) => {
    res.json(await ratings.mine(req.user));
  })
);

// GET /api/reviews/pending -> finished trips not rated yet
router.get(
  '/pending',
  auth,
  asyncHandler(async (req, res) => {
    res.json(await ratings.pending(req.user));
  })
);

// GET /api/reviews/required -> [{ bookingId, tripName, agencyName }]: tapes posted, trip not rated yet
router.get(
  '/required',
  auth,
  asyncHandler(async (req, res) => {
    res.json(await ratings.required(req.user));
  })
);

// PUT /api/reviews/booking/:bookingId { stars, text } -> { rating, agency }  (create or edit)
router.put(
  '/booking/:bookingId',
  auth,
  limitRate,
  asyncHandler(async (req, res) => {
    res.json(await ratings.rateBooking(req.user, req.params.bookingId, req.body));
  })
);

// PUT /api/reviews/ratings/:id/reply { text } -> { reply }  (agency owner; empty text removes it)
router.put(
  '/ratings/:id/reply',
  auth,
  rateLimit({ name: 'rating-reply', max: 20 }),
  asyncHandler(async (req, res) => {
    res.json(await ratings.reply(req.user, req.params.id, req.body));
  })
);

module.exports = router;
