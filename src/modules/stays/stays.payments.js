/**
 * Paying for stay bookings: the stay side of the payments module (mirrors
 * booking/tripPayments.js for trips). What is paid online comes from the
 * property's payment mode (stays.paymentPolicy.js):
 *
 *   pay_at_property  booked and confirmed at once; nothing charged online.
 *   full_online /    1. book      -> beds reserved, booking 'pending' until
 *   deposit                         holdExpiresAt, the first payment opened;
 *                                   the app gets `checkout`.
 *                    2. paid      -> captured (callback / webhook / reconciliation)
 *                                   -> applyPayment -> 'confirmed', host told.
 *                    3. not paid  -> the hold runs out (maintenance job) ->
 *                                   'cancelled' by 'system', beds freed. Money
 *                                   that still arrives re-books the beds if free,
 *                                   else is refunded.
 *   Refunds of money paid online go through Razorpay (payments/refunds.service).
 *
 * Every transition is a guarded update on the current status, so a repeated
 * webhook, a callback racing the webhook, or two workers never apply twice.
 */
const env = require('../../config/env');
const logger = require('../../infra/logger');
const notifications = require('../notifications/notifications.service');
const { Stay, StayBooking } = require('./stay.models');
const stock = require('./stays.stock');
const policy = require('./stays.paymentPolicy');

const payments = () => require('../payments/payments.service');
const refunds = () => require('../payments/refunds.service');

const holdMs = () => env.payments.holdMinutes * 60000;

/** True when properties without a mode are paid online (GET /api/payments/config). */
const online = () => env.payments.staysOnline;

/** What a new booking starts as, from the property's payment plan. */
function initialState(plan, now = Date.now()) {
  if (plan.dueNowPaise > 0) {
    return {
      status: 'pending',
      holdExpiresAt: new Date(now + holdMs()),
      payment: { provider: 'razorpay' },
      paymentPlan: plan,
    };
  }
  return { status: 'confirmed', payment: { provider: 'none' }, paymentPlan: plan };
}

const planFor = (stay, totalAmount) => policy.planFor(stay, totalAmount);

/** The first payment for a pending booking (same payment and order on every retry). */
async function checkout(booking, user) {
  if (booking.status !== 'pending') return null;
  const plan = booking.paymentPlan || { dueNowPaise: Math.round(booking.totalAmount * 100), mode: 'full_online' };
  const payment = await payments().openPayment({
    kind: 'stay',
    booking: booking._id,
    user: booking.user,
    stage: 'initial',
    option: plan.mode === 'deposit' ? 'deposit' : 'full',
    amount: plan.dueNowPaise,
    expiresAt: booking.holdExpiresAt,
  });
  await StayBooking.updateOne(
    { _id: booking._id, 'payment.orderId': { $in: [null, ''] } },
    {
      $set: {
        'payment.orderId': payment.razorpayOrderId,
        'payment.amount': plan.dueNowPaise / 100,
        'payment.status': 'created',
      },
    }
  );
  return payments().checkoutFor(payment, {
    user,
    description: `Stay booking ${String(booking._id).slice(-8).toUpperCase()}`,
  });
}

/** Tells the host about a booking once it's confirmed. */
async function tellHost(b) {
  const full = await StayBooking.findById(b._id).populate('stay', 'name').populate('agency', 'owner').lean();
  if (full?.agency?.owner) {
    notifications.record({
      user: full.agency.owner,
      actor: full.user,
      type: 'new_booking',
      text: full.stay?.name || 'your stay',
    });
  }
}

/**
 * Captured money -> this stay booking. Returns the paise it used; the rest is
 * refunded by the payments module. Idempotent (paymentPlan.applied).
 */
async function applyPayment(payment) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const b = await StayBooking.findById(payment.booking);
    if (!b) return 0;
    const plan = b.paymentPlan;
    const prior = plan?.applied?.find((a) => String(a.payment) === String(payment._id));
    if (prior) return prior.amount;
    if (b.status === 'cancelled' && b.cancelReason === 'Payment not completed in time') {
      const revived = await revive(b, payment);
      if (revived !== null) return revived;
    }
    const owed = plan ? plan.dueNowPaise - plan.amountPaidPaise : Math.round(b.totalAmount * 100);
    const applied = b.status === 'pending' ? Math.min(payment.amountCaptured, Math.max(0, owed)) : 0;
    const update = {
      $push: { 'paymentPlan.applied': { payment: payment._id, amount: applied, at: new Date() } },
      $inc: { 'paymentPlan.amountPaidPaise': applied },
    };
    if (applied > 0) {
      update.$set = {
        status: 'confirmed',
        'payment.provider': 'razorpay',
        'payment.paymentId': payment.razorpayPaymentId,
        'payment.status': 'paid',
        'payment.paidAt': new Date(),
      };
      update.$unset = { holdExpiresAt: 1 };
    }
    const saved = await StayBooking.findOneAndUpdate(
      { _id: b._id, status: b.status, 'paymentPlan.applied.payment': { $ne: payment._id } },
      update,
      { new: true }
    );
    if (!saved) continue;
    if (applied > 0) await tellHost(saved);
    else
      logger.warn('payment arrived for a stay booking that can’t take it: refunding', {
        payment: String(payment._id),
        status: b.status,
      });
    return applied;
  }
  throw new Error(`Stay booking ${payment.booking} kept changing while applying payment ${payment._id}`);
}

/** Money arrived after the hold ran out: take the beds again if they're free. null = refund it. */
async function revive(b, payment) {
  if (b.checkIn <= stock.todayIST()) return null;
  const stay = await Stay.findById(b.stay).select('rooms');
  const room = stay?.rooms?.find((r) => String(r._id) === String(b.room));
  if (!room) return null;
  const dates = stock.nightsBetween(b.checkIn, b.checkOut);
  try {
    await stock.reserve(stay._id, room, dates, b.units);
  } catch {
    return null;
  }
  const applied = Math.min(payment.amountCaptured, b.paymentPlan.dueNowPaise - b.paymentPlan.amountPaidPaise);
  const saved = await StayBooking.findOneAndUpdate(
    {
      _id: b._id,
      status: 'cancelled',
      cancelReason: 'Payment not completed in time',
      'paymentPlan.applied.payment': { $ne: payment._id },
    },
    {
      $set: {
        status: 'confirmed',
        'payment.provider': 'razorpay',
        'payment.paymentId': payment.razorpayPaymentId,
        'payment.status': 'paid',
        'payment.paidAt': new Date(),
        refund: { percent: 0, amount: 0, status: 'none' },
      },
      $unset: { cancelledBy: 1, cancelledAt: 1, cancelReason: 1, holdExpiresAt: 1 },
      $inc: { 'paymentPlan.amountPaidPaise': applied },
      $push: { 'paymentPlan.applied': { payment: payment._id, amount: applied, at: new Date() } },
    },
    { new: true }
  );
  if (!saved) {
    await stock.release(stay._id, room._id, dates, b.units);
    return null;
  }
  logger.info('late payment re-booked an expired stay hold', { booking: String(b._id) });
  await tellHost(saved);
  return applied;
}

/** Not paid (the hold ran out, or the traveller gave up): pending -> cancelled, beds back on sale. */
async function failWhere(filter, { reason, by = 'system' }) {
  const b = await StayBooking.findOneAndUpdate(
    { ...filter, status: 'pending' },
    {
      $set: {
        status: 'cancelled',
        cancelledBy: by,
        cancelledAt: new Date(),
        cancelReason: reason,
        'payment.status': 'failed',
        refund: { percent: 0, amount: 0, status: 'none' },
      },
      $unset: { holdExpiresAt: 1 },
    },
    { new: true }
  ).lean();
  if (!b) return null;
  await stock.release(b.stay, b.room, stock.nightsBetween(b.checkIn, b.checkOut), b.units);
  await payments().expireForBooking('stay', b._id, reason);
  return b;
}

/** Maintenance job (every minute): check the gateway once more, then free unpaid holds past their time. */
async function expireStale(now = new Date()) {
  const stale = await StayBooking.find({ status: 'pending', holdExpiresAt: { $lt: now } })
    .select('_id holdExpiresAt')
    .limit(200)
    .lean();
  let n = 0;
  for (const s of stale) {
    const asked = await payments().syncBooking('stay', s._id);
    if (!asked && now - s.holdExpiresAt < 15 * 60000) continue;
    if (await failWhere({ _id: s._id }, { reason: 'Payment not completed in time' })) n += 1;
  }
  return n;
}

/** Traveller gives up on paying: frees the beds now instead of waiting for the hold to run out. */
const abandon = (userId, bookingId) =>
  failWhere({ _id: bookingId, user: userId }, { reason: 'Payment not completed', by: 'traveller' });

/** Refunds a cancelled booking's online money (idempotent: one key per payment). */
async function refundOnline(b, amountRupees) {
  const paise = Math.round(amountRupees * 100);
  if (paise < 100 || !b.paymentPlan || b.paymentPlan.amountPaidPaise <= 0) return;
  await refunds().refundAcross({
    kind: 'stay',
    booking: b._id,
    amount: paise,
    reason: 'cancellation',
    keyPrefix: `cancel:${b._id}`,
  });
}

/** Keeps the booking's refund record (what the app shows) in step with its Refund records. */
async function onRefundUpdate(refund) {
  if (!['cancellation', 'admin'].includes(refund.reason)) return;
  const { Refund } = require('../payments/payment.models');
  const all = await Refund.find({ kind: 'stay', booking: refund.booking, reason: 'cancellation' })
    .sort({ createdAt: 1 })
    .lean();
  const processed = all.filter((r) => r.status === 'processed').reduce((s, r) => s + r.amount, 0);
  await StayBooking.updateOne({ _id: refund.booking }, { $max: { 'paymentPlan.amountRefundedPaise': processed } });
  const b = await StayBooking.findById(refund.booking).populate('stay', 'name').lean();
  if (!b?.refund || ['none', undefined].includes(b.refund.status)) return;
  // A failed refund that an admin retried counts as in progress again.
  const open = all.some((r) => ['pending', 'processing'].includes(r.status));
  let status = 'initiated';
  if (processed >= Math.round(b.refund.amount * 100)) status = 'refunded';
  else if (open) status = all.some((r) => ['processing', 'processed'].includes(r.status)) ? 'processing' : 'initiated';
  else if (all.some((r) => r.status === 'failed')) status = 'failed';
  const ref = [...all].reverse().find((r) => r.razorpayRefundId)?.razorpayRefundId;
  const done = await StayBooking.findOneAndUpdate(
    { _id: b._id, 'refund.status': { $nin: ['refunded', status] } },
    {
      $set: {
        'refund.status': status,
        ...(ref ? { 'refund.ref': ref } : {}),
        ...(status === 'refunded' ? { 'refund.refundedAt': new Date() } : {}),
      },
    }
  );
  if (done && status === 'refunded') {
    notifications.record({
      user: b.user,
      type: 'stay_refunded',
      text: `Your refund of ₹${b.refund.amount.toLocaleString('en-IN')} for ${b.stay?.name || 'your stay'} is done.`,
    });
  }
}

module.exports = {
  online,
  planFor,
  initialState,
  checkout,
  applyPayment,
  expireStale,
  abandon,
  refundOnline,
  onRefundUpdate,
};
