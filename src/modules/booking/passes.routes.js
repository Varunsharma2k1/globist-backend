/**
 * /api/passes: sharing a booking's pass with co-travellers (see
 * passes.service.js). Everything needs an account except the link preview.
 */
const express = require('express');
const { auth, optionalAuth } = require('../../shared/middleware/auth');
const rateLimit = require('../../shared/middleware/rateLimit');
const idempotency = require('../../shared/middleware/idempotency');
const { asyncHandler } = require('../../shared/http');
const passes = require('./passes.service');

const router = express.Router();
const h = (fn) => asyncHandler(async (req, res) => res.json(await fn(req, res)));
const limits = {
  invite: rateLimit({ name: 'pass-invite', max: 10, windowSec: 3600 }),
  join: rateLimit({ name: 'pass-join', max: 20, windowSec: 600 }),
  preview: rateLimit({ name: 'pass-preview', max: 30, windowSec: 600 }),
  write: rateLimit({ name: 'pass-write', max: 30, windowSec: 600 }),
};

router.get(
  '/shared',
  auth,
  h((req) => passes.shared(req.user._id, req.query))
);
router.get(
  '/invites/:token',
  optionalAuth,
  limits.preview,
  h((req) => passes.preview(req.params.token, req.user?._id))
);
router.post(
  '/join',
  auth,
  limits.join,
  idempotency(),
  h((req) => passes.join(req.body?.token, req.user))
);
router.post(
  '/:bookingId/invite',
  auth,
  limits.invite,
  h((req) => passes.createInvite(req.params.bookingId, req.user._id, req))
);
router.delete(
  '/:bookingId/companions/:userId',
  auth,
  limits.write,
  h((req) => passes.removeCompanion(req.params.bookingId, req.params.userId, req.user._id))
);

module.exports = router;
