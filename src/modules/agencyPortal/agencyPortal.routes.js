/**
 * /api/agency — the agency's own business tools (agency accounts only).
 *
 *   GET   /me                 dashboard: my agency page + numbers (agency: null until set up)
 *   POST  /phone/send-otp     text a code to the business phone
 *   POST  /phone/verify-otp   { phone, code }
 *   PUT   /me                 create / update my agency page (starts unverified)
 *   GET   /payout             my payout details (masked) or null
 *   PUT   /payout             { pan, accountNumber, ifsc } checked by KYC
 *   GET   /trips              all my trips (draft, live, paused) with seats booked
 *   POST  /trips              new trip (draft unless verified + status: 'live')
 *   GET   /trips/:id          one of my trips
 *   PATCH /trips/:id          edit / publish / pause one of my trips
 *   GET   /bookings?scope=    who booked: upcoming | past | cancelled | all (&tripId=)
 *   PATCH /bookings/:id/cancel  call off an upcoming booking (traveller is told)
 *   POST  /bookings/:id/dispute { reason } not_my_customer | not_paid | cancelled
 *   GET   /bookings/:id/payment-proof  expiring link to the traveller's screenshot
 */
const express = require('express');
const { auth } = require('../../shared/middleware/auth');
const rateLimit = require('../../shared/middleware/rateLimit');
const { asyncHandler, HttpError } = require('../../shared/http');
const portal = require('./agencyPortal.service');
const validate = require('./agencyPortal.validate');
const phoneOtp = require('./phoneOtp.service');
const payout = require('./payout.service');
const review = require('../booking/requests.review');

const router = express.Router();
const limitWrites = rateLimit({ name: 'agency-write', max: 60 });

router.use(auth, (req, res, next) => {
  if (req.user.role !== 'agency')
    return next(new HttpError(403, 'This is for business partner accounts', 'NOT_AGENCY'));
  next();
});

router.get(
  '/me',
  asyncHandler(async (req, res) => {
    res.json(await portal.dashboard(req.user));
  })
);

router.put(
  '/me',
  limitWrites,
  asyncHandler(async (req, res) => {
    const existing = await portal.myAgency(req.user);
    const fields = validate.agencyProfile(req.body, { creating: !existing });
    // What the business runs is chosen once, at sign-up.
    if (existing) delete fields.kinds;
    // A new or changed phone must have been verified by OTP on this account.
    if (fields.phone !== undefined) {
      const phone = phoneOtp.normalizePhone(fields.phone);
      if (!phone) throw new HttpError(400, 'Enter a valid 10-digit Indian mobile number', 'INVALID_PHONE');
      if (phone !== existing?.phone && !(await phoneOtp.isVerifiedPhone(req.user._id, phone))) {
        throw new HttpError(400, 'Verify your phone number with the OTP first', 'PHONE_NOT_VERIFIED');
      }
      fields.phone = phone;
      fields.phoneVerified = true;
    }
    res.json(await portal.saveProfile(req.user, fields));
  })
);

// Business phone OTP. Tight limits: SMS costs money and must not be spammable.
const limitOtp = rateLimit({ name: 'agency-otp', max: 5, windowSec: 3600 });
const limitOtpVerify = rateLimit({ name: 'agency-otp-verify', max: 20, windowSec: 3600 });

router.post(
  '/phone/send-otp',
  limitOtp,
  asyncHandler(async (req, res) => {
    res.json(await phoneOtp.sendCode(req.user, req.body?.phone));
  })
);

router.post(
  '/phone/verify-otp',
  limitOtpVerify,
  asyncHandler(async (req, res) => {
    res.json(await phoneOtp.verifyCode(req.user, req.body?.phone, req.body?.code));
  })
);

// Paid KYC checks are capped per business per day in the service; this just stops spam.
const limitPayout = rateLimit({ name: 'agency-payout', max: 30, windowSec: 3600 });

router.get(
  '/payout',
  asyncHandler(async (req, res) => {
    res.json({ payout: payout.summary(await portal.myAgency(req.user)) });
  })
);

router.put(
  '/payout',
  limitPayout,
  asyncHandler(async (req, res) => {
    res.json({ payout: await payout.save(req.user, req.body) });
  })
);

router.get(
  '/trips',
  asyncHandler(async (req, res) => {
    res.json(await portal.listTrips(req.user));
  })
);

router.post(
  '/trips',
  limitWrites,
  asyncHandler(async (req, res) => {
    const fields = validate.trip(req.body, { creating: true, ownerId: String(req.user._id) });
    const status = validate.tripStatus(req.body?.status) || 'draft';
    res.status(201).json(await portal.createTrip(req.user, fields, status));
  })
);

router.get(
  '/trips/:id',
  asyncHandler(async (req, res) => {
    res.json((await portal.getTrip(req.user, req.params.id)).trip);
  })
);

router.patch(
  '/trips/:id',
  limitWrites,
  asyncHandler(async (req, res) => {
    const fields = validate.trip(req.body, { ownerId: String(req.user._id) });
    const status = validate.tripStatus(req.body?.status);
    res.json(await portal.updateTrip(req.user, req.params.id, fields, status));
  })
);

router.get(
  '/bookings',
  asyncHandler(async (req, res) => {
    const scope = typeof req.query.scope === 'string' ? req.query.scope : 'upcoming';
    const tripId = typeof req.query.tripId === 'string' ? req.query.tripId : undefined;
    res.json(await portal.listBookings(req.user, { scope, tripId }));
  })
);

// WhatsApp bookings: object to one ("not my customer" | "not paid" | "cancelled").
router.post(
  '/bookings/:id/dispute',
  limitWrites,
  asyncHandler(async (req, res) => {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    res.json(await review.dispute(req.user, req.params.id, { reason }, { cancelBooking: portal.cancelBooking }));
  })
);

// The traveller's payment screenshot: an expiring link, this agency's bookings only.
router.get(
  '/bookings/:id/payment-proof',
  asyncHandler(async (req, res) => {
    res.json(await review.proofLink(req.user, req.params.id, { asAgency: true }));
  })
);

router.patch(
  '/bookings/:id/cancel',
  limitWrites,
  asyncHandler(async (req, res) => {
    res.json({ booking: await portal.cancelBooking(req.user, req.params.id) });
  })
);

module.exports = router;
