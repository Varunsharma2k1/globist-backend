/**
 * Paying for trip bookings: the trip side of the payments module.
 *
 *   quoteFor        the payment terms for a trip/date/seat count (TripPaymentPolicyService)
 *   planFor         the immutable terms + running totals saved on a new booking
 *   checkout        pay what's due now: the first payment, or the balance later
 *   applyPayment    captured money -> the booking (confirms it, or pays down the balance)
 *   cancel          traveller / agency / overdue cancellation, refund from the snapshot
 *   expireHolds     unpaid holds that ran out: seats back on sale
 *   remindBalances  balance reminders before the due date
 *   handleOverdue   balances not paid after the grace period: cancel (with refund rules) or notify
 *
 * Concurrency: a booking is only ever changed by a guarded atomic update on the
 * values just read (status, outstanding / paid amount). If another request got
 * there first, nothing is written and we read again (optimistic locking).
 * Seats are taken by one atomic conditional update on the trip (seats.js).
 */
const env = require('../../config/env');
const logger = require('../../infra/logger');
const { track } = require('../../infra/observability');
const { enqueue, QUEUES } = require('../../infra/queue');
const { HttpError } = require('../../shared/http');
const Booking = require('./booking.model');
const Trip = require('../trips/trip.model');
const User = require('../users/user.model');
const policy = require('./tripPaymentPolicy');
const seats = require('./seats');
const notifications = require('../notifications/notifications.service');

const payments = () => require('../payments/payments.service');
const refunds = () => require('../payments/refunds.service');
const models = () => require('../payments/payment.models');

const MIN_MS = 60000;
const MIN_BALANCE_PAISE = 50000; // ₹500: the smallest part-payment of a balance (or all of it, if less)
const REFUND_DAYS = '5–7 working days';
const inr = (paise) => `₹${Math.round(paise / 100).toLocaleString('en-IN')}`;

/** Platform defaults with any TRIP_PAYMENT_DEFAULTS overrides. */
function platformDefaults() {
  const over = env.payments.tripDefaults || {};
  const out = { ...policy.DEFAULTS };
  for (const key of Object.keys(policy.DEFAULTS)) if (over[key] !== undefined) out[key] = over[key];
  return out;
}

/** Per-seat price (paise) for the room sharing picked, or the listed price. */
function seatPricePaise(trip, occupancy) {
  const sharing = (trip.occupancyPricing || []).find((o) => o.occupancy === occupancy);
  return policy.toPaise(sharing ? sharing.pricePerPerson : trip.pricePerPerson);
}

const agencyConfig = (trip) =>
  (trip.paymentPolicy?.toObject ? trip.paymentPolicy.toObject() : trip.paymentPolicy) || {};

/** The payment terms for booking `adults` seats on `departure`. */
function quoteFor(trip, { departure, occupancy, adults, discountRupees = 0, now = new Date() }) {
  return policy.quote({
    seatPricePaise: seatPricePaise(trip, occupancy),
    departureDate: departure,
    seats: adults,
    agencyConfig: agencyConfig(trip),
    gstPercent: trip.gstPercent || 0,
    feePercent: env.pricing.platformFeePercent,
    discountPaise: policy.toPaise(discountRupees),
    now,
    defaults: platformDefaults(),
  });
}

/** The paymentPlan saved on a new booking: the terms (frozen) and the running totals. */
function planFor(trip, q, option, now = new Date()) {
  const dueNow = policy.amountDueNow(q, option);
  return {
    currency: 'INR',
    option,
    payablePaise: q.payable,
    minimumPaise: q.minimum,
    dueNowPaise: dueNow,
    balanceDueAt: option === 'full' ? null : q.balanceDueAt,
    amountPaidPaise: 0,
    outstandingPaise: q.payable,
    amountRefundedPaise: 0,
    applied: [],
    remindersSent: [],
    policy: {
      version: 1,
      computedAt: now,
      config: policy.resolveConfig(agencyConfig(trip), platformDefaults()),
      quote: q,
    },
  };
}

const description = (b) => `Trip booking ${String(b._id).slice(-8).toUpperCase()}`;

// ── Paying ────────────────────────────────────────────────────────

/** The first payment for a pending booking (same payment and order on every retry). */
async function checkoutInitial(booking, user) {
  if (booking.status !== 'pending' || !booking.paymentPlan) return null;
  if (booking.holdExpiresAt && booking.holdExpiresAt < new Date()) {
    throw new HttpError(409, 'The time to pay for this booking ran out. Book again.', 'HOLD_EXPIRED');
  }
  const payment = await payments().openPayment({
    kind: 'trip',
    booking: booking._id,
    user: booking.user,
    stage: 'initial',
    option: booking.paymentPlan.option,
    amount: booking.paymentPlan.dueNowPaise,
    expiresAt: booking.holdExpiresAt,
  });
  return payments().checkoutFor(payment, { user, description: description(booking) });
}

/**
 * POST /api/bookings/:id/checkout: pay what's due now. A pending booking pays
 * its first payment; a confirmed one pays (part of) its balance, never more
 * than what's outstanding.
 */
async function checkout(user, bookingId, { amountPaise, idempotencyKey } = {}) {
  const b = await Booking.findOne({ _id: bookingId, user: user._id });
  if (!b) throw new HttpError(404, 'Booking not found');
  if (!b.paymentPlan) throw new HttpError(409, 'This booking isn’t paid online', 'NOT_ONLINE');
  if (b.status === 'pending') return { booking: b, checkout: await checkoutInitial(b, user) };
  if (b.status !== 'confirmed')
    throw new HttpError(409, 'This booking isn’t waiting for a payment', 'NOT_AWAITING_PAYMENT');
  const outstanding = b.paymentPlan.outstandingPaise;
  if (outstanding <= 0) throw new HttpError(409, 'Nothing is left to pay on this booking', 'NOTHING_DUE');
  const amount = amountPaise === undefined || amountPaise === null ? outstanding : Number(amountPaise);
  const smallest = Math.min(MIN_BALANCE_PAISE, outstanding);
  if (!Number.isInteger(amount) || amount < smallest || amount > outstanding) {
    throw new HttpError(400, `Pay between ${inr(smallest)} and ${inr(outstanding)}`, 'BAD_AMOUNT');
  }
  const payment = await payments().openPayment({
    kind: 'trip',
    booking: b._id,
    user: user._id,
    stage: 'balance',
    option: 'balance',
    amount,
    expiresAt: new Date(Date.now() + env.payments.balanceWindowMinutes * MIN_MS),
    idempotencyKey,
  });
  return { booking: b, checkout: payments().checkoutFor(payment, { user, description: description(b) }) };
}

// ── Applying captured money ─────────────────────────────────────────

const summaryStatus = (after) => (after === 0 ? 'paid' : 'partially_paid');

/**
 * Captured money -> this booking. Returns the paise it used (the rest is
 * refunded by the payments module). Idempotent: the payment id is recorded in
 * paymentPlan.applied in the same atomic write that adds the money.
 */
async function applyPayment(payment) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const b = await Booking.findById(payment.booking);
    const plan = b?.paymentPlan;
    if (!plan) {
      logger.error('captured payment for a booking without a payment plan', { payment: String(payment._id) });
      return 0;
    }
    const prior = plan.applied.find((a) => String(a.payment) === String(payment._id));
    if (prior) return prior.amount;

    // Paid after the hold ran out: book the seats again if they're still free.
    if (b.status === 'cancelled' && b.cancelReason === 'hold_expired' && payment.stage === 'initial') {
      const revived = await revive(b, payment);
      if (revived !== null) return revived;
    }
    const canTake = ['pending', 'confirmed', 'completed'].includes(b.status);
    const applied = canTake ? Math.min(payment.amountCaptured, plan.outstandingPaise) : 0;
    const after = plan.outstandingPaise - applied;
    const confirms = b.status === 'pending' && plan.amountPaidPaise + applied >= plan.minimumPaise;

    const set = {};
    if (applied > 0) {
      Object.assign(set, {
        'payment.provider': 'razorpay',
        'payment.status': summaryStatus(after),
        'payment.paymentId': payment.razorpayPaymentId,
      });
    }
    if (confirms) set.status = 'confirmed';
    const update = {
      $inc: { 'paymentPlan.amountPaidPaise': applied, 'paymentPlan.outstandingPaise': -applied },
      $push: { 'paymentPlan.applied': { payment: payment._id, amount: applied, at: new Date() } },
    };
    if (Object.keys(set).length) update.$set = set;
    if (confirms) update.$unset = { holdExpiresAt: 1 };
    const saved = await Booking.findOneAndUpdate(
      {
        _id: b._id,
        status: b.status,
        'paymentPlan.outstandingPaise': plan.outstandingPaise,
        'paymentPlan.applied.payment': { $ne: payment._id },
      },
      update,
      { new: true }
    );
    if (!saved) continue; // changed meanwhile (another payment, a cancel): read again
    if (confirms) await onConfirmed(saved);
    else if (applied > 0 && b.status !== 'pending') {
      notifications.record({
        user: saved.user,
        type: 'booking',
        text: after === 0 ? 'Your trip is fully paid.' : `${inr(applied)} received. ${inr(after)} left to pay.`,
      });
    }
    if (!canTake)
      logger.warn('payment arrived for a booking that can’t take it: refunding', {
        payment: String(payment._id),
        status: b.status,
      });
    return applied;
  }
  throw new Error(`Booking ${payment.booking} kept changing while applying payment ${payment._id}`);
}

/**
 * Money arrived after the hold expired: take the seats again (atomically, as
 * at booking time) and confirm. Returns the paise applied, or null when it
 * can't be done (seats gone, trip started, points spent): then it's refunded.
 */
async function revive(b, payment) {
  const plan = b.paymentPlan;
  const applied = Math.min(payment.amountCaptured, plan.outstandingPaise);
  if (b.checkIn <= new Date() || plan.amountPaidPaise + applied < plan.minimumPaise) return null;
  const trip = await Trip.findById(b.trip).select('departures');
  if (!trip) return null;
  const points = b.referralPointsUsed || 0;
  if (points > 0) {
    const took = await User.updateOne(
      { _id: b.user, referralPoints: { $gte: points } },
      { $inc: { referralPoints: -points } }
    );
    if (!took.modifiedCount) return null;
  }
  const giveBackPoints = () =>
    points > 0 ? User.updateOne({ _id: b.user }, { $inc: { referralPoints: points } }) : null;
  let held;
  try {
    held = await seats.reserve(trip, b.checkIn, b.adults);
  } catch {
    await giveBackPoints();
    return null;
  }
  const after = plan.outstandingPaise - applied;
  const saved = await Booking.findOneAndUpdate(
    {
      _id: b._id,
      status: 'cancelled',
      cancelReason: 'hold_expired',
      'paymentPlan.outstandingPaise': plan.outstandingPaise,
      'paymentPlan.applied.payment': { $ne: payment._id },
    },
    {
      $set: {
        status: 'confirmed',
        departureStart: held.departureStart,
        seatsReserved: held.seatsReserved,
        'payment.provider': 'razorpay',
        'payment.status': summaryStatus(after),
        'payment.paymentId': payment.razorpayPaymentId,
      },
      $unset: { cancelledBy: 1, cancelledAt: 1, cancelReason: 1, holdExpiresAt: 1 },
      $inc: { 'paymentPlan.amountPaidPaise': applied, 'paymentPlan.outstandingPaise': -applied },
      $push: { 'paymentPlan.applied': { payment: payment._id, amount: applied, at: new Date() } },
    },
    { new: true }
  );
  if (!saved) {
    await seats.giveBack(trip._id, held.departureStart, held.seatsReserved);
    await giveBackPoints();
    return null;
  }
  logger.info('late payment re-booked an expired hold', { booking: String(b._id), payment: String(payment._id) });
  await onConfirmed(saved);
  return applied;
}

/**
 * Everything a newly confirmed booking sets off: trip count, the referral
 * reward, notifications, the domain event. Runs once per booking (claimed
 * with confirmedEffectsAt first).
 */
async function onConfirmed(booking) {
  const claimed = await Booking.findOneAndUpdate(
    { _id: booking._id, confirmedEffectsAt: { $exists: false } },
    { $set: { confirmedEffectsAt: new Date() } }
  );
  if (!claimed) return;
  const Referral = require('../users/referral.model');
  await User.updateOne({ _id: booking.user }, { $inc: { 'stats.trips': 1 } });
  if (booking.referredBy) {
    await Referral.create({
      creator: booking.referredBy,
      booking: booking._id,
      pointsEarned: booking.rewards.referral,
      percentage: env.rewards.referralPercent,
    });
    await User.updateOne(
      { _id: booking.referredBy },
      { $inc: { referralPoints: booking.rewards.referral, 'stats.bookingsInspired': 1 } }
    );
  }
  const trip = await Trip.findById(booking.trip).select('name title agency').populate('agency', 'owner').lean();
  const name = trip?.name || trip?.title || 'your trip';
  notifications.record({ user: booking.user, type: 'booking', text: name });
  if (trip?.agency?.owner) {
    notifications.record({
      user: trip.agency.owner,
      actor: booking.user,
      type: 'new_booking',
      text: trip.name || 'a trip',
    });
  }
  await enqueue(QUEUES.EVENTS, 'BookingConfirmed', { bookingId: String(booking._id) }).catch(() => {});
  track(booking.user, 'booking_confirmed', { amount: booking.totalAmount });
}

// ── Cancelling ────────────────────────────────────────────────────

/** What cancelling now refunds, from the booking's own policy snapshot. */
function cancelQuote(b, { by = 'traveller', now = new Date() } = {}) {
  const plan = b.paymentPlan;
  if (!plan)
    return { online: false, refundPaise: 0, feePaise: 0, refundPercent: 100, paidPaise: 0, refundDays: REFUND_DAYS };
  const paid = plan.amountPaidPaise - plan.amountRefundedPaise;
  const r = policy.cancellationRefund({
    payablePaise: plan.payablePaise,
    netPaidPaise: paid,
    departureDate: b.departureStart || b.checkIn,
    tiers: plan.policy?.config?.cancellationTiers || policy.DEFAULTS.cancellationTiers,
    by: by === 'agency' ? 'agency' : 'traveller',
    now,
  });
  return { online: true, ...r, paidPaise: paid, refundDays: REFUND_DAYS };
}

/** Returns what a cancelled booking took: seats, points, rewards. Once per booking (callers' guarded update). */
async function undoBooking(b, { wasConfirmed }) {
  const { undoRewards } = require('./booking.service');
  await seats.release(b);
  await undoRewards(b, { wasConfirmed });
  if (b.referralPointsUsed > 0)
    await User.updateOne({ _id: b.user }, { $inc: { referralPoints: b.referralPointsUsed } });
}

/** A pending (unpaid) booking ends: seats back on sale, its payments closed. */
async function abandon(b, { by, reason }) {
  const saved = await Booking.findOneAndUpdate(
    { _id: b._id, status: 'pending' },
    {
      $set: {
        status: 'cancelled',
        cancelledBy: by,
        cancelledAt: new Date(),
        cancelReason: reason,
        'payment.status': 'failed',
      },
      $unset: { holdExpiresAt: 1 },
    },
    { new: true }
  );
  if (!saved) return null;
  await undoBooking(saved, { wasConfirmed: false });
  await payments().expireForBooking('trip', saved._id, reason);
  return saved;
}

/** Refunds booking money over its captured payments (idempotent per payment). */
const refundBooking = (b, amount, reason, keyPrefix) =>
  refunds().refundAcross({ kind: 'trip', booking: b._id, amount, reason, keyPrefix });

const CANCEL_NOTICE = {
  traveller: (trip) => ({ user: trip.agency?.owner, type: 'traveller_cancelled', text: trip.name || 'a trip' }),
  agency: (trip, b) => ({ user: b.user, type: 'booking_cancelled', text: trip.name || 'your trip' }),
  system: (trip, b) => ({
    user: b.user,
    type: 'booking_cancelled',
    text: `${trip.name || 'your trip'} (balance not paid)`,
  }),
};

/**
 * Cancels a confirmed booking (or drops a pending one). The refund comes from
 * the booking's own snapshot, worked out here, never sent by the app.
 *
 * @param {Object} opts.filter  who may cancel it (e.g. { user } or { agency })
 * @param {string} opts.by      traveller | agency | system
 * @param {number} [opts.expectRefundPaise]  refuse if the refund changed since the app's quote
 */
async function cancel(bookingId, { filter = {}, by, actorId, reason, expectRefundPaise } = {}) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const b = await Booking.findOne({ _id: bookingId, ...filter });
    if (!b) throw new HttpError(404, 'Booking not found');
    if (b.status === 'cancelled') throw new HttpError(400, 'Booking already cancelled');
    if (b.status === 'pending') {
      const gone = await abandon(b, { by, reason: 'abandoned' });
      if (gone) return gone;
      continue;
    }
    if (b.status === 'completed' || (b.checkIn && b.checkIn.getTime() <= Date.now())) {
      throw new HttpError(
        409,
        by === 'agency'
          ? 'This trip has already started, so it can’t be cancelled.'
          : 'This trip has already started, so it can’t be cancelled here. Contact support for help.',
        'TRIP_STARTED'
      );
    }
    const q = cancelQuote(b, { by });
    if (expectRefundPaise !== undefined && expectRefundPaise !== null && Number(expectRefundPaise) !== q.refundPaise) {
      throw new HttpError(409, 'The refund for this booking has changed. Check the new amount.', 'REFUND_CHANGED');
    }
    const set = { status: 'cancelled', cancelledBy: by, cancelledAt: new Date(), cancelReason: reason || by };
    if (b.paymentPlan) {
      set.refund = {
        amountPaise: q.refundPaise,
        refundedPaise: 0,
        percent: q.refundPercent,
        feePaise: q.feePaise,
        status: q.refundPaise > 0 ? 'pending' : 'none',
        requestedAt: new Date(),
      };
    }
    // The paid amount we based the refund on must still be the paid amount.
    const guard = b.paymentPlan ? { 'paymentPlan.amountPaidPaise': b.paymentPlan.amountPaidPaise } : {};
    const saved = await Booking.findOneAndUpdate(
      { _id: b._id, status: 'confirmed', ...guard },
      { $set: set },
      { new: true }
    );
    if (!saved) continue;
    await undoBooking(saved, { wasConfirmed: true });
    // A balance payment still open closes now (money that arrives anyway is refunded in full).
    await payments().expireForBooking('trip', saved._id, 'booking cancelled');
    if (q.refundPaise > 0) await refundBooking(saved, q.refundPaise, 'cancellation', `cancel:${saved._id}`);
    const trip = await Trip.findById(saved.trip).select('name agency').populate('agency', 'owner').lean();
    const notice = trip && CANCEL_NOTICE[by]?.(trip, saved);
    if (notice?.user) notifications.record({ ...notice, actor: actorId });
    if (by === 'system' && trip?.agency?.owner) {
      notifications.record({
        user: trip.agency.owner,
        type: 'traveller_cancelled',
        text: `${trip.name || 'a trip'} (balance not paid)`,
      });
    }
    return Booking.findById(saved._id);
  }
  throw new HttpError(409, 'This booking changed. Pull to refresh.', 'BOOKING_CHANGED');
}

/** Keeps the booking's refund summary in step with its Refund records. */
async function onRefundUpdate(refund) {
  if (!['cancellation', 'admin'].includes(refund.reason)) return; // money the booking never used
  const { Refund } = models();
  const all = await Refund.find({
    kind: 'trip',
    booking: refund.booking,
    reason: { $in: ['cancellation', 'admin'] },
  }).lean();
  const processed = all.filter((r) => r.status === 'processed').reduce((s, r) => s + r.amount, 0);
  await Booking.updateOne(
    { _id: refund.booking },
    { $max: { 'paymentPlan.amountRefundedPaise': processed, 'refund.refundedPaise': processed } }
  );
  const b = await Booking.findById(refund.booking).select('refund user trip').lean();
  if (!b?.refund?.status || b.refund.status === 'none') return;
  const cancelRefunds = all.filter((r) => r.reason === 'cancellation');
  // A failed refund that an admin retried counts as in progress again.
  const open = cancelRefunds.filter((r) => r.status === 'pending' || r.status === 'processing');
  let status = 'pending';
  if (processed >= b.refund.amountPaise) status = 'refunded';
  else if (open.length)
    status = cancelRefunds.some((r) => r.status === 'processing' || r.status === 'processed')
      ? 'processing'
      : 'pending';
  else if (cancelRefunds.some((r) => r.status === 'failed')) status = 'failed';
  const done = await Booking.findOneAndUpdate(
    { _id: refund.booking, 'refund.status': { $nin: ['refunded', status] } },
    {
      $set: {
        'refund.status': status,
        ...(status === 'refunded' ? { 'refund.refundedAt': new Date(), 'payment.status': 'refunded' } : {}),
      },
    }
  );
  if (done && status === 'refunded') {
    notifications.record({
      user: b.user,
      type: 'booking',
      text: `Your refund of ${inr(b.refund.amountPaise)} is done.`,
    });
  }
}

// ── Background jobs (worker, every minute) ──────────────────────────

/** Unpaid holds that ran out: check the gateway once more, then free the seats. */
async function expireHolds(now = new Date(), { limit = 200 } = {}) {
  const stale = await Booking.find({ status: 'pending', holdExpiresAt: { $lt: now } }).limit(limit);
  let n = 0;
  for (const b of stale) {
    const asked = await payments().syncBooking('trip', b._id);
    if (!asked && now - b.holdExpiresAt < 15 * MIN_MS) continue; // gateway down: give it a moment
    if (await abandon(b, { by: 'system', reason: 'hold_expired' })) n += 1;
  }
  return n;
}

const confirmedOwing = (extra = {}) => ({ status: 'confirmed', 'paymentPlan.outstandingPaise': { $gt: 0 }, ...extra });

/** Balance reminders, a few days before the due date (each sent once). */
async function remindBalances(now = new Date(), { limit = 200 } = {}) {
  const horizon = new Date(now.getTime() + 8 * 86400000);
  const owing = await Booking.find(confirmedOwing({ 'paymentPlan.balanceDueAt': { $gt: now, $lte: horizon } })).limit(
    limit
  );
  let sent = 0;
  for (const b of owing) {
    const days = b.paymentPlan.policy?.config?.reminderDaysBefore || platformDefaults().reminderDaysBefore;
    const left = (b.paymentPlan.balanceDueAt - now) / 86400000;
    const due = [...days].sort((x, y) => x - y).find((d) => left <= d && !b.paymentPlan.remindersSent.includes(d));
    if (due === undefined) continue;
    const marked = await Booking.updateOne(
      { _id: b._id, 'paymentPlan.remindersSent': { $ne: due } },
      { $addToSet: { 'paymentPlan.remindersSent': due } }
    );
    if (!marked.modifiedCount) continue;
    sent += 1;
    notifications.record({
      user: b.user,
      type: 'booking',
      text: `${inr(b.paymentPlan.outstandingPaise)} left to pay for your trip, due ${b.paymentPlan.balanceDueAt.toDateString()}.`,
    });
  }
  return sent;
}

/**
 * Balances still unpaid after the due date + grace period. Each booking's own
 * snapshot says what happens: 'cancel' cancels it WITH its cancellation and
 * refund rules applied; 'notify' only tells the traveller and the agency.
 */
async function handleOverdue(now = new Date(), { limit = 100 } = {}) {
  const overdue = await Booking.find(confirmedOwing({ 'paymentPlan.balanceDueAt': { $lt: now } })).limit(limit);
  let handled = 0;
  for (const b of overdue) {
    const rule = b.paymentPlan.policy?.config?.overdue || platformDefaults().overdue;
    if (now - b.paymentPlan.balanceDueAt < (rule.graceHours || 0) * 3600000) continue;
    try {
      if (rule.action === 'cancel') {
        await cancel(b._id, { by: 'system', reason: 'balance_overdue' });
        handled += 1;
      } else if (!b.paymentPlan.overdueNotifiedAt) {
        const marked = await Booking.updateOne(
          { _id: b._id, 'paymentPlan.overdueNotifiedAt': { $exists: false } },
          { $set: { 'paymentPlan.overdueNotifiedAt': now } }
        );
        if (marked.modifiedCount) {
          notifications.record({
            user: b.user,
            type: 'booking',
            text: `Your trip balance of ${inr(b.paymentPlan.outstandingPaise)} is overdue.`,
          });
          handled += 1;
        }
      }
    } catch (err) {
      logger.warn('overdue balance handling failed', { booking: String(b._id), err: err.message });
    }
  }
  return handled;
}

/** Cancelled bookings whose refund was never asked for (a crash right after cancelling): ask now. */
async function retryCancellationRefunds(now = new Date(), { limit = 50 } = {}) {
  const { Refund } = models();
  const stuck = await Booking.find({
    status: 'cancelled',
    'refund.status': 'pending',
    'refund.requestedAt': { $lt: new Date(now.getTime() - 2 * MIN_MS) },
  }).limit(limit);
  for (const b of stuck) {
    const asked = await Refund.countDocuments({ kind: 'trip', booking: b._id, reason: 'cancellation' });
    if (!asked) await refundBooking(b, b.refund.amountPaise, 'cancellation', `cancel:${b._id}`);
  }
  return stuck.length;
}

// ── Reading ───────────────────────────────────────────────────────

/** The booking's money in one place, for the traveller. */
async function paymentSummary(b) {
  const plan = b.paymentPlan;
  if (!plan) return { online: false };
  const { Payment, Refund } = models();
  const [list, refundList] = await Promise.all([
    Payment.find({ kind: 'trip', booking: b._id }).sort({ createdAt: 1 }).lean(),
    Refund.find({ kind: 'trip', booking: b._id }).sort({ createdAt: 1 }).lean(),
  ]);
  return {
    online: true,
    currency: plan.currency,
    option: plan.option,
    payablePaise: plan.payablePaise,
    minimumPaise: plan.minimumPaise,
    dueNowPaise: plan.dueNowPaise,
    amountPaidPaise: plan.amountPaidPaise,
    outstandingPaise: plan.outstandingPaise,
    amountRefundedPaise: plan.amountRefundedPaise,
    balanceDueAt: plan.balanceDueAt,
    canPayBalance: b.status === 'confirmed' && plan.outstandingPaise > 0,
    holdExpiresAt: b.status === 'pending' ? b.holdExpiresAt : undefined,
    cancellation: plan.policy?.config?.cancellationTiers,
    refund: b.refund,
    payments: list.map(payments().publicView),
    refunds: refundList.map(refunds().publicView),
  };
}

module.exports = {
  platformDefaults,
  quoteFor,
  planFor,
  checkoutInitial,
  checkout,
  applyPayment,
  onConfirmed,
  cancelQuote,
  cancel,
  onRefundUpdate,
  expireHolds,
  remindBalances,
  handleOverdue,
  retryCancellationRefunds,
  paymentSummary,
};
