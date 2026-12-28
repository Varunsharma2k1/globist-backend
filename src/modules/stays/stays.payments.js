/**
 * Online payment for hostel/stay bookings (Razorpay), mirroring trips
 * (payments/payments.service.js).
 *
 *   STAYS_PAY_ONLINE off (today): booking is instant; payment.provider 'none'
 *     (nothing collected online).
 *   STAYS_PAY_ONLINE on:
 *     1. book      -> beds reserved, booking 'pending' until holdExpiresAt,
 *                     a Razorpay order for the server's total (mock order
 *                     without keys). The app gets `checkout` and opens it.
 *     2. paid      -> POST /api/payments/verify (checkout callback) or the
 *                     webhook (payment.captured / order.paid) -> 'confirmed'.
 *     3. not paid  -> payment.failed webhook, or the hold runs out
 *                     (maintenance job) -> 'cancelled' by 'system', beds freed.
 *   Refunds of paid bookings go back through Razorpay (stays.refunds.js);
 *   the refund.processed / refund.failed webhooks finish them.
 *
 * Every transition is a guarded update on the current status, so a repeated
 * webhook, a callback racing the webhook, or two workers never apply twice.
 */
const env = require('../../config/env');
const razorpay = require('../../integrations/razorpay');
const notifications = require('../notifications/notifications.service');
const { StayBooking } = require('./stay.models');
const stock = require('./stays.stock');

// In-app payment exists only in razorpay booking mode (BOOKING_MODE).
const online = () => env.payments.staysOnline && env.booking.mode === 'razorpay';
const holdMs = () => Math.max(1, env.payments.holdMinutes) * 60000;

/** What a new booking starts as: held until paid when online payment is on. */
function initialState(now = Date.now()) {
  // WhatsApp mode: beds held until the guest says they paid the host (stays.requests.js).
  if (env.booking.mode === 'whatsapp') {
    return {
      status: 'requested',
      holdExpiresAt: new Date(now + env.booking.requestHoldHours * 3600000),
      payment: { provider: 'none' },
    };
  }
  return online()
    ? { status: 'pending', holdExpiresAt: new Date(now + holdMs()), payment: { provider: 'razorpay' } }
    : { status: 'confirmed', payment: { provider: 'none' } };
}

/**
 * The gateway order for a pending booking (made once, reused if the app asks
 * again) and everything the app's checkout needs. Amounts in paise.
 */
async function checkout(booking, user) {
  if (booking.status !== 'pending') return null;
  let orderId = booking.payment?.orderId;
  let mock = String(orderId || '').startsWith('order_mock_');
  if (!orderId) {
    const order = await razorpay.createOrder({
      amountPaise: Math.round(booking.totalAmount * 100), // the server's total, never the app's
      receipt: String(booking._id),
      notes: { kind: 'stay', bookingId: String(booking._id) },
    });
    orderId = order.id;
    mock = Boolean(order.mock);
    await StayBooking.updateOne(
      { _id: booking._id, status: 'pending', 'payment.orderId': { $in: [null, ''] } },
      {
        $set: {
          'payment.provider': 'razorpay',
          'payment.orderId': orderId,
          'payment.amount': booking.totalAmount,
          'payment.status': 'created',
        },
      }
    );
    // Two requests raced: keep whichever order was saved first.
    orderId = (await StayBooking.findById(booking._id).select('payment.orderId').lean())?.payment?.orderId || orderId;
  }
  return {
    required: true,
    provider: 'razorpay',
    mock, // no keys on the server: the app confirms with the dev-only mock endpoint
    keyId: razorpay.publicKeyId(),
    orderId,
    amount: Math.round(booking.totalAmount * 100),
    currency: 'INR',
    holdExpiresAt: booking.holdExpiresAt,
    name: 'TripTape',
    description: `Stay booking ${String(booking._id).slice(-8).toUpperCase()}`,
    prefill: user ? { name: user.name || '', email: user.email || '' } : {},
  };
}

/** Paid: pending -> confirmed. Idempotent; the host hears about the booking only now. */
async function confirmByOrder(orderId, paymentId) {
  const booking = await StayBooking.findOneAndUpdate(
    { 'payment.orderId': orderId, status: 'pending' },
    {
      $set: {
        status: 'confirmed',
        'payment.paymentId': paymentId,
        'payment.status': 'paid',
        'payment.paidAt': new Date(),
      },
      $unset: { holdExpiresAt: 1 },
    },
    { new: true }
  )
    .populate('stay', 'name')
    .populate('agency', 'owner');
  if (!booking)
    return { booking: await StayBooking.findOne({ 'payment.orderId': orderId }).lean(), alreadyHandled: true };
  if (booking.agency?.owner) {
    notifications.record({
      user: booking.agency.owner,
      actor: booking.user,
      type: 'new_booking',
      text: booking.stay?.name || 'your stay',
    });
  }
  return { booking: booking.toObject(), alreadyHandled: false };
}

/** Not paid (failed, or the hold ran out): pending -> cancelled by 'system', beds back on sale. */
function failByOrder(orderId) {
  return failWhere({ 'payment.orderId': orderId }, { reason: 'Payment failed' });
}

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
  if (b) await stock.release(b.stay, b.room, stock.nightsBetween(b.checkIn, b.checkOut), b.units);
  return b;
}

/** Maintenance job (every minute): unpaid holds past their time free their beds. */
async function expireStale(now = new Date()) {
  const stale = await StayBooking.find({ status: 'pending', holdExpiresAt: { $lt: now } })
    .select('_id')
    .limit(200)
    .lean();
  let n = 0;
  for (const s of stale) if (await failWhere({ _id: s._id }, { reason: 'Payment not completed in time' })) n += 1;
  return n;
}

/** Traveller gives up on paying: frees the beds now instead of waiting for the hold to run out. */
const abandon = (userId, bookingId) =>
  failWhere({ _id: bookingId, user: userId }, { reason: 'Payment not completed', by: 'traveller' });

/** Webhook refund.processed / refund.failed for a stay refund (matched by the gateway's refund id). */
async function onRefundEvent(refundId, processed) {
  const set = processed
    ? { 'refund.status': 'refunded', 'refund.refundedAt': new Date() }
    : { 'refund.status': 'failed' };
  const b = await StayBooking.findOneAndUpdate(
    { 'refund.ref': refundId, 'refund.status': { $in: ['initiated', 'processing'] } },
    { $set: set },
    { new: true }
  )
    .populate('stay', 'name')
    .lean();
  if (b && processed) {
    notifications.record({
      user: b.user,
      type: 'stay_refunded',
      text: `Your refund of ₹${b.refund.amount.toLocaleString('en-IN')} for ${b.stay?.name || 'your stay'} is done.`,
    });
  }
  return Boolean(b);
}

/** Which kind of booking a gateway order belongs to (trip bookings live in another collection). */
const ownsOrder = (orderId, userId) =>
  StayBooking.exists({ 'payment.orderId': orderId, ...(userId ? { user: userId } : {}) });

module.exports = {
  online,
  initialState,
  checkout,
  confirmByOrder,
  failByOrder,
  expireStale,
  abandon,
  onRefundEvent,
  ownsOrder,
};
