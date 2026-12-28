/**
 * /api/plans: group trip plans. Everything needs an account except the
 * invite preview. Creating things takes an Idempotency-Key (safe retries);
 * votes and joins are idempotent by design. Rate limits are per user.
 */
const express = require('express');
const { auth, optionalAuth } = require('../../shared/middleware/auth');
const rateLimit = require('../../shared/middleware/rateLimit');
const idempotency = require('../../shared/middleware/idempotency');
const { asyncHandler } = require('../../shared/http');
const plans = require('./plans.service');
const items = require('./plans.items');
const invites = require('./plans.invites');
const admin = require('./plans.admin');
const polls = require('./plans.polls');
const inbox = require('./plans.inbox');

const router = express.Router();
const h = (fn) => asyncHandler(async (req, res) => res.json(await fn(req, res)));
const limits = {
  create: rateLimit({ name: 'plan-create', max: 20 }), // the 10-open-plans cap is the real limit
  write: rateLimit({ name: 'plan-write', max: 60 }),
  vote: rateLimit({ name: 'plan-vote', max: 120 }),
  pollVote: rateLimit({ name: 'plan-poll-vote', max: 30, windowSec: 600 }),
  inbox: rateLimit({ name: 'plan-inbox', max: 120 }),
  invite: rateLimit({ name: 'plan-invite', max: 10, windowSec: 3600 }),
  join: rateLimit({ name: 'plan-join', max: 20, windowSec: 600 }),
  preview: rateLimit({ name: 'plan-preview', max: 30, windowSec: 600 }),
};

// Invites first (static paths before /:id).
router.get(
  '/invites/:token',
  optionalAuth,
  limits.preview,
  h((req) => invites.preview(req.params.token, req.user?._id))
);
router.post(
  '/join',
  auth,
  limits.join,
  idempotency(),
  h((req) => invites.join(req.body?.token, req.user))
);

router.use(auth);

router.get(
  '/',
  h((req) => plans.list(req.user._id))
);
// My plans inbox (before /:id so "mine" isn't read as a plan id).
router.get(
  '/mine',
  limits.inbox,
  h((req) => inbox.mine(req.user._id, req.query))
);
router.post(
  '/',
  limits.create,
  idempotency(),
  asyncHandler(async (req, res) => res.status(201).json(await plans.create(req.user, req.body)))
);
router.get(
  '/:id',
  h((req) => plans.get(req.params.id, req.user._id))
);
router.patch(
  '/:id',
  limits.write,
  h((req) => plans.update(req.params.id, req.user._id, req.body))
);
router.delete(
  '/:id',
  limits.write,
  h((req) => plans.archive(req.params.id, req.user._id))
);
router.post(
  '/:id/leave',
  limits.write,
  h((req) => plans.leave(req.params.id, req.user._id))
);
router.delete(
  '/:id/members/:userId',
  limits.write,
  h((req) => plans.removeMember(req.params.id, req.user._id, req.params.userId))
);

router.post(
  '/:id/items',
  limits.write,
  idempotency(),
  asyncHandler(async (req, res) => {
    const out = await items.addItem(req.params.id, req.user._id, req.body?.tripId);
    res.status(out.created ? 201 : 200).json(out);
  })
);
router.delete(
  '/:id/items/:itemId',
  limits.write,
  h((req) => items.removeItem(req.params.id, req.user._id, req.params.itemId))
);
router.put(
  '/:id/items/:itemId/vote',
  limits.vote,
  h((req) => items.vote(req.params.id, req.user._id, req.params.itemId, true))
);
router.delete(
  '/:id/items/:itemId/vote',
  limits.vote,
  h((req) => items.vote(req.params.id, req.user._id, req.params.itemId, false))
);
router.post(
  '/:id/decide',
  limits.write,
  h((req) => items.decide(req.params.id, req.user._id, req.body?.itemId))
);
router.delete(
  '/:id/decide',
  limits.write,
  h((req) => items.undecide(req.params.id, req.user._id))
);

router.post(
  '/:id/polls',
  limits.write,
  h((req) => polls.start(req.params.id, req.user._id, req.body))
);
router.post(
  '/:id/polls/:pollId/vote',
  limits.pollVote,
  h((req) => polls.vote(req.params.id, req.params.pollId, req.user._id, req.body?.optionId))
);

// ── Group admin (WhatsApp-style) ──
router.put(
  '/:id/members/:userId/admin',
  limits.write,
  h((req) => admin.makeAdmin(req.params.id, req.user._id, req.params.userId))
);
router.delete(
  '/:id/members/:userId/admin',
  limits.write,
  h((req) => admin.dismissAdmin(req.params.id, req.user._id, req.params.userId))
);
router.patch(
  '/:id/settings',
  limits.write,
  h((req) => admin.updateSettings(req.params.id, req.user._id, req.body))
);
router.post(
  '/:id/invites/reset',
  limits.write,
  h((req) => admin.resetInvites(req.params.id, req.user._id))
);
router.post(
  '/:id/requests/:userId/approve',
  limits.write,
  h((req) => admin.approveRequest(req.params.id, req.user._id, req.params.userId))
);
router.delete(
  '/:id/requests/:userId',
  limits.write,
  h((req) => admin.declineRequest(req.params.id, req.user._id, req.params.userId))
);

router.post(
  '/:id/invites',
  limits.invite,
  h((req) => invites.createInvite(req.params.id, req.user._id, req))
);

module.exports = router;
