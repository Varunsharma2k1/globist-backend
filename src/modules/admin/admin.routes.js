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
 *   POST  /bookings/:kind/:id/refunded { ref }  records a refund already sent by hand
 *   GET   /users /problems /enquiries /activity   (?page=&search=)
 *   PATCH /problems/:id { status }
 *   GET   /disputes                        WhatsApp bookings an agency objected to (?page=&kind=trip|stay)
 *   GET   /disputes/:id/proof              expiring link to the payment screenshot
 *   POST  /disputes/:id/resolve { decision: confirm|cancel, note }
 *   GET   /points/approvals                pending points with no check-in (?page=)
 *   POST  /points/:id/approve { note }  /  POST /points/:id/void { reason }
 *   POST  /points/adjust { userId, points, reason }
 * Every change is written to the activity log.
 */
const express = require('express');
const rateLimit = require('../../shared/middleware/rateLimit');
const { asyncHandler } = require('../../shared/http');
const auth = require('./admin.auth');
const businesses = require('./admin.businesses');
const bookings = require('./admin.bookings');
const reports = require('./admin.reports');
const disputes = require('../booking/disputes.service');
const pointsAdmin = require('../points/points.admin.service');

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

// WhatsApp bookings: disputes and points waiting for a check.
const note = (req) => (typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 200) : '');
const kindOf = (req) => (req.query.kind === 'stay' || req.body?.kind === 'stay' ? 'stay' : 'trip');
router.get(
  '/disputes',
  list((p, req) => disputes.listDisputed(p, kindOf(req)))
);
router.get(
  '/disputes/:id/proof',
  send(async (req) => {
    const out = await disputes.proofUrl(req.params.id, kindOf(req));
    await auth.log(req.admin, 'Viewed a payment screenshot', { targetId: req.params.id });
    return out;
  })
);
router.post(
  '/disputes/:id/resolve',
  send(async (req) => {
    const decision = String(req.body?.decision || '');
    const booking = await disputes.resolveDispute(req.params.id, decision, kindOf(req));
    await auth.log(
      req.admin,
      decision === 'confirm' ? 'Confirmed a disputed booking' : 'Cancelled a disputed booking',
      {
        target: booking.code || String(booking._id),
        targetId: booking._id,
        details: note(req),
      }
    );
    return booking;
  })
);
router.get('/points/approvals', list(pointsAdmin.listAwaitingApproval));
router.post(
  '/points/adjust',
  send(async (req) => {
    const e = await pointsAdmin.adjust(req.body?.userId, req.body?.points, req.body?.reason);
    await auth.log(req.admin, 'Adjusted points', { targetId: e.user, details: `${e.points} pts · ${e.reason}` });
    return e;
  })
);
router.post(
  '/points/:id/approve',
  send(async (req) => {
    const e = await pointsAdmin.approve(req.params.id);
    await auth.log(req.admin, 'Approved points', {
      target: e.user?.name || 'User',
      targetId: e._id,
      details: [`${e.points} pts`, note(req)].filter(Boolean).join(' · '),
    });
    return e;
  })
);
router.post(
  '/points/:id/void',
  send(async (req) => {
    const e = await pointsAdmin.voidEntry(req.params.id, req.body?.reason);
    await auth.log(req.admin, 'Voided points', {
      target: e.user?.name || 'User',
      targetId: e._id,
      details: `${e.points} pts · ${e.reason}`,
    });
    return e;
  })
);

module.exports = router;
