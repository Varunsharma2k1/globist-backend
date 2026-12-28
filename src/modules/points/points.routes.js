/**
 * The signed-in traveller's points (/api/points):
 *
 *   GET  /            { available, pending, nextUnlock, redeemEnabled, items, nextCursor }
 *                     (&before= for the next page of history)
 *   POST /redeem      { points, bookingId } — 403 REDEEM_OFF until POINTS_REDEEM_ENABLED
 */
const express = require('express');
const { auth } = require('../../shared/middleware/auth');
const rateLimit = require('../../shared/middleware/rateLimit');
const { asyncHandler } = require('../../shared/http');
const points = require('./points.service');
const { redeem } = require('./points.redeem');

const router = express.Router();

router.get(
  '/',
  auth,
  asyncHandler(async (req, res) => {
    const before = typeof req.query.before === 'string' ? req.query.before : undefined;
    const [sum, page] = await Promise.all([points.summary(req.user._id), points.history(req.user._id, { before })]);
    res.json({ ...sum, ...page });
  })
);

router.post(
  '/redeem',
  auth,
  rateLimit({ name: 'points-redeem', max: 10 }),
  asyncHandler(async (req, res) => {
    res.json(await redeem(req.user, req.body || {}));
  })
);

module.exports = router;
