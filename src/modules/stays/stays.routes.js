/**
 * Stays (hostels, homestays, ...).
 *
 * Travellers, /api/stays:
 *   GET    /region/:key              live stays in a state (Region Hub)
 *   GET    /search?q=&room=&cursor=  live stays across India, cheapest first (dorm | private)
 *   GET    /places                   places with live stays, most first (search chips)
 *   GET    /states                   live stays grouped by state, each with its places (Home cards)
 *   GET    /bookings/mine            my stay bookings
 *   GET    /bookings/:id/whatsapp    WhatsApp mode: the chat link again
 *   POST   /bookings/:id/mark-paid   { proofKey? } "I've paid" -> { booking } (confirmed)
 *   GET    /bookings/:id/payment-proof  expiring link to my screenshot
 *   POST   /bookings/:id/check-in    { lat, lng, mocked? } on arrival
 *   POST   /bookings/:id/checkout    pay again for a booking awaiting payment -> { ...booking, checkout }
 *   GET    /bookings/:id/cancel-quote  what cancelling now refunds (+ reasons)
 *   POST   /bookings/:id/cancel      { reason?, expectRefund? } -> refund worked out on the server
 *   GET    /bookings/:id             one of my bookings (details + invoice)
 *   GET    /:id?checkIn=&checkOut=   property page (+ what's free for those dates)
 *   GET    /:id/calendar?from=&days= night by night: free beds/rooms, sold out (max 120 days)
 *   POST   /:id/book                 { roomId, checkIn, checkOut, units, guests?, phone?, clientKey? }
 *                                     -> booking; with online payment on: status 'pending' + `checkout` (see stays.payments)
 *
 * Hosts (business partner accounts with stays on), /api/agency/stays:
 *   GET / · POST / · GET /:id · PATCH /:id
 *   GET  /bookings/list?scope=&stayId=
 *   POST /bookings/:id/cancel
 *   POST /bookings/:id/dispute { reason }   GET /bookings/:id/payment-proof
 */
const express = require('express');
const { auth, optionalAuth } = require('../../shared/middleware/auth');
const rateLimit = require('../../shared/middleware/rateLimit');
const env = require('../../config/env');
const { asyncHandler, HttpError } = require('../../shared/http');
const pub = require('./stays.public');
const { states } = require('./stays.states');
const host = require('./stays.host');
const stayRequests = require('./stays.requests');
const stayCheckin = require('./stays.checkin');
const validate = require('./stays.validate');

const h = (fn) => asyncHandler(async (req, res) => res.json(await fn(req, res)));

const travellers = express.Router();
const browse = rateLimit({ name: 'stays-browse', max: 120 });
travellers.get(
  '/region/:key',
  browse,
  h((req) => pub.forRegion(req.params.key, req.query))
);
travellers.get(
  '/search',
  browse,
  h((req) => pub.search(req.query))
);
travellers.get(
  '/places',
  browse,
  h((req) => pub.places(req.query))
);
travellers.get(
  '/states',
  browse,
  h(() => states())
);
travellers.get(
  '/bookings/mine',
  auth,
  h((req) => pub.mine(req.user._id))
);
travellers.get(
  '/bookings/:id',
  auth,
  browse,
  h((req) => pub.mineOne(req.user._id, req.params.id))
);
travellers.get(
  '/bookings/:id/cancel-quote',
  auth,
  browse,
  h((req) => pub.cancelQuote(req.user._id, req.params.id))
);
// WhatsApp bookings (BOOKING_MODE=whatsapp): reopen the chat, "I've paid", screenshot, check-in.
travellers.get(
  '/bookings/:id/whatsapp',
  auth,
  h((req) => stayRequests.linkFor(req.user, req.params.id))
);
travellers.post(
  '/bookings/:id/mark-paid',
  auth,
  rateLimit({ name: 'stays-mark-paid', max: 30 }),
  h(async (req) => ({
    booking: await stayRequests.markPaid(req.user, req.params.id, { proofKey: req.body?.proofKey }),
  }))
);
travellers.get(
  '/bookings/:id/payment-proof',
  auth,
  h((req) => stayRequests.proofLink(req.user, req.params.id))
);
travellers.post(
  '/bookings/:id/check-in',
  auth,
  rateLimit({ name: 'stays-checkin', max: 20 }),
  h((req) => stayCheckin.checkIn(req.user, req.params.id, req.body || {}))
);
travellers.post(
  '/bookings/:id/checkout',
  auth,
  rateLimit({ name: 'stays-checkout', max: 30 }),
  h((req) => {
    if (env.booking.mode !== 'razorpay')
      throw new HttpError(409, 'Payments happen with the host directly', 'NO_IN_APP_PAYMENTS');
    return pub.resumeCheckout(req.user, req.params.id);
  })
);
travellers.post(
  '/bookings/:id/cancel',
  auth,
  rateLimit({ name: 'stays-cancel', max: 20 }),
  h((req) => pub.cancel(req.user._id, req.params.id, req.body))
);
travellers.get(
  '/:id',
  optionalAuth,
  browse,
  h((req) => pub.detail(req.params.id, req.query))
);
travellers.get(
  '/:id/calendar',
  browse,
  h((req) => pub.calendar(req.params.id, req.query))
);
travellers.post(
  '/:id/book',
  auth,
  rateLimit({ name: 'stays-book', max: 20 }),
  asyncHandler(async (req, res) => res.status(201).json(await pub.book(req.user, req.params.id, req.body)))
);

const hosts = express.Router();
const writes = rateLimit({ name: 'stays-host-write', max: 60 });
hosts.use(auth, (req, res, next) => {
  if (req.user.role !== 'agency')
    return next(new HttpError(403, 'This is for business partner accounts', 'NOT_AGENCY'));
  next();
});
hosts.get(
  '/',
  h((req) => host.list(req.user))
);
hosts.post(
  '/',
  writes,
  asyncHandler(async (req, res) => {
    const fields = validate.stay(req.body, { creating: true, ownerId: String(req.user._id) });
    res.status(201).json(await host.create(req.user, fields, validate.status(req.body?.status) || 'draft'));
  })
);
hosts.get(
  '/bookings/list',
  h((req) =>
    host.bookings(req.user, {
      scope: typeof req.query.scope === 'string' ? req.query.scope : 'upcoming',
      stayId: typeof req.query.stayId === 'string' ? req.query.stayId : undefined,
    })
  )
);
hosts.post(
  '/bookings/:id/cancel',
  writes,
  h((req) => host.cancel(req.user, req.params.id))
);
// WhatsApp bookings: object to one, or see the guest's payment screenshot.
hosts.post(
  '/bookings/:id/dispute',
  writes,
  h((req) =>
    stayRequests.dispute(req.user, req.params.id, { reason: req.body?.reason }, { cancelBooking: host.cancel })
  )
);
hosts.get(
  '/bookings/:id/payment-proof',
  h((req) => stayRequests.proofLink(req.user, req.params.id, { asHost: true }))
);
hosts.get(
  '/:id',
  h(async (req) => (await host.get(req.user, req.params.id)).stay)
);
hosts.patch(
  '/:id',
  writes,
  h((req) =>
    host.update(
      req.user,
      req.params.id,
      validate.stay(req.body, { ownerId: String(req.user._id) }),
      validate.status(req.body?.status)
    )
  )
);

module.exports = { travellers, hosts };
