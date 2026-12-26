/**
 * /api/admin: the website's admin area. Only the website's server calls this;
 * it keeps the token in a cookie that page scripts can't read.
 *
 *   POST  /login { username, password }    -> { token, expiresAt, username }
 *   POST  /logout
 *   GET   /me
 *   GET   /overview
 *   GET   /usage?range=24h|7d|30d
 *   GET   /businesses?filter=waiting|approved|declined|all&search=&page=
 *   GET   /businesses/:id
 *   POST  /businesses/:id/approve          see admin.businesses.js
 *   POST  /businesses/:id/reject { reason }
 *   POST  /businesses/:id/revoke
 *   POST  /businesses/:id/delete { name }  for good; refused when it has bookings
 *   PATCH /listings/:kind/:id { status }   kind: trip | stay, status: live | paused
 *   GET   /trip-bookings /stay-bookings    ?filter=cancelled|refunds&page=
 *   POST  /bookings/:kind/:id/refunded { ref }  records a refund already sent by hand (bookings
 *                                          made before online payments only)
 *   GET   /payments/reconciliation?hours=  ledger <-> payments <-> bookings check (admin.payments.js)
 *   GET   /payments/refunds/failed /payments/webhooks/dead   money that needs a person
 *   POST  /payments/refunds/:id/retry      try a failed refund again (asks Razorpay first)
 *   POST  /payments/webhooks/:id/retry     try a dead webhook again
 *   POST  /payments/:id/refund { amountPaise, key, note }   refund part of a payment
 *   GET   /users /problems /enquiries /activity   (?page=&search=)
 *   PATCH /problems/:id { status }
 */
const express = require('express');
const rateLimit = require('../../shared/middleware/rateLimit');
const { asyncHandler } = require('../../shared/http');
const auth = require('./admin.auth');
const businesses = require('./admin.businesses');
const bookings = require('./admin.bookings');
const adminPayments = require('./admin.payments');
const reports = require('./admin.reports');

const router = express.Router();
const PAGE_SIZE = 25;

router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store'); // personal details: never cached
  next();
});

const WINDOW = 15 * 60;
router.post(
  '/login',
  rateLimit({ name: 'admin-login-ip', max: 20, windowSec: WINDOW }),
  rateLimit({ name: 'admin-login', max: 8, windowSec: WINDOW, key: (req) => auth.usernameOf(req.body?.username) }),
  asyncHandler(async (req, res) => {
    res.json(await auth.login(req.body, req.ip));
  })
);

router.use(auth.requireAdmin);

const paging = (req) => {
  const page = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), 10000);
  const text = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 60) : '';
  return {
    skip: (page - 1) * PAGE_SIZE,
    limit: PAGE_SIZE,
    search: text ? new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null,
  };
};
const send = (load) => asyncHandler(async (req, res) => res.json(await load(req)));
const list = (load) => send(async (req) => ({ ...(await load(paging(req), req)), pageSize: PAGE_SIZE }));

router.get('/me', (req, res) => res.json({ username: req.admin.username }));
router.post(
  '/logout',
  send(async (req) => {
    await auth.logout(req.adminSession);
    return { ok: true };
  })
);

router.get('/overview', send(reports.overview));
router.get(
  '/usage',
  send((req) => reports.usage(String(req.query.range)))
);

router.get(
  '/businesses',
  list((p, req) => businesses.list(String(req.query.filter || 'waiting'), p))
);
router.get(
  '/businesses/:id',
  send((req) => businesses.get(req.params.id))
);
router.post(
  '/businesses/:id/approve',
  send((req) => businesses.approve(req.admin, req.params.id, req.body))
);
router.post(
  '/businesses/:id/revoke',
  send((req) => businesses.revoke(req.admin, req.params.id))
);
router.post(
  '/businesses/:id/reject',
  send((req) => businesses.reject(req.admin, req.params.id, req.body?.reason))
);
router.post(
  '/businesses/:id/delete',
  send((req) => businesses.remove(req.admin, req.params.id, req.body?.name))
);
router.patch(
  '/listings/:kind/:id',
  send((req) => businesses.setListing(req.admin, req.params.kind, req.params.id, req.body?.status))
);

router.get('/users', list(reports.users));
for (const kind of ['trip', 'stay']) {
  router.get(
    `/${kind}-bookings`,
    list((p, req) => bookings.list(kind, req.query.filter, p))
  );
}
router.post(
  '/bookings/:kind/:id/refunded',
  send(async (req) => {
    const booking = await bookings.markRefunded(req.params.kind, req.params.id, req.body?.ref);
    await auth.log(req.admin, 'Recorded a refund', {
      target: booking.user?.name || 'Deleted user',
      targetId: booking._id,
      details: `₹${booking.refund.amount.toLocaleString('en-IN')}, ${booking.refund.ref}`,
    });
    return booking;
  })
);

// Payments: see admin.payments.js. Every money action is written to the activity log.
router.get(
  '/payments/reconciliation',
  send((req) => adminPayments.reconciliation(req.query.hours))
);
router.get('/payments/refunds/failed', list(adminPayments.failedRefunds));
router.get('/payments/webhooks/dead', list(adminPayments.deadWebhooks));
router.post(
  '/payments/refunds/:id/retry',
  send(async (req) => {
    const result = await adminPayments.retryRefund(req.params.id);
    await auth.log(req.admin, result.alreadyDone ? 'Found a failed refund already done' : 'Retried a refund', {
      target: `Refund ${req.params.id}`,
      targetId: result.refund._id,
      details: `₹${(result.refund.amount / 100).toLocaleString('en-IN')}`,
    });
    return result;
  })
);
router.post(
  '/payments/webhooks/:id/retry',
  send(async (req) => {
    const event = await adminPayments.reviveWebhook(req.params.id);
    await auth.log(req.admin, 'Retried a payment webhook', {
      target: event.type,
      targetId: event._id,
      details: event.status,
    });
    return event;
  })
);
router.post(
  '/payments/:id/refund',
  send(async (req) => {
    const result = await adminPayments.refundPayment(req.params.id, req.body || {});
    await auth.log(req.admin, 'Refunded a payment', {
      target: `Payment ${req.params.id}`,
      targetId: result.refund._id,
      details: `₹${(result.refund.amount / 100).toLocaleString('en-IN')}`,
    });
    return result;
  })
);

router.get('/problems', list(reports.problems));
router.get('/enquiries', list(reports.enquiries));
router.get('/activity', list(reports.activity));
router.patch(
  '/problems/:id',
  send(async (req) => {
    const report = await reports.setProblemStatus(req.params.id, req.body?.status);
    await auth.log(req.admin, `Marked a problem report as ${report.status.replace('_', ' ')}`, {
      target: report.message.slice(0, 60),
      targetId: report._id,
    });
    return report;
  })
);

module.exports = router;
