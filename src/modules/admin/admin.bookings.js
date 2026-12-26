/**
 * Trip and stay bookings in the admin area, with what happened to the money
 * when one was cancelled. Nothing here moves money: a refund made by hand in
 * the Razorpay dashboard is only recorded, and only for bookings made before
 * online payments. Online money (bookings with a paymentPlan) is refunded
 * automatically; a refund that failed for good is retried from
 * /api/admin/payments (admin.payments.js), never marked done by hand.
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const Booking = require('../booking/booking.model');
const { StayBooking } = require('../stays/stay.models');

const SHARED = 'user agency checkIn checkOut totalAmount status payment paymentPlan cancelledBy cancelledAt createdAt';
// Bookings made before online payments: their money is settled by hand.
const LEGACY = { paymentPlan: { $exists: false } };
// A cancelled booking whose money still has to be sent back (by hand, or by retrying its refund).
const REFUND_DUE = {
  trip: {
    status: 'cancelled',
    $or: [{ ...LEGACY, 'payment.provider': 'razorpay', 'payment.status': 'paid' }, { 'refund.status': 'failed' }],
  },
  stay: { status: 'cancelled', 'refund.status': 'failed' },
};
// What markRefunded may change: legacy bookings only.
const HAND_REFUND = {
  trip: { status: 'cancelled', ...LEGACY, 'payment.provider': 'razorpay', 'payment.status': 'paid' },
  stay: {
    status: 'cancelled',
    'refund.status': 'failed',
    $or: [LEGACY, { 'paymentPlan.amountPaidPaise': { $lte: 0 } }],
  },
};
const KINDS = {
  trip: {
    Model: Booking,
    fields: `${SHARED} trip adults children discount taxAmount platformFee referralPointsUsed refund cancelReason`,
    listing: 'trip',
  },
  stay: {
    Model: StayBooking,
    fields: `${SHARED} stay roomName units guests nights taxAmount cancelReason cancellationPolicy refund phone`,
    listing: 'stay',
  },
};

/** { status, amount, percent, online, ref, startedAt, doneAt } or null when not cancelled. status: due | sending | refunded | none */
function refundOf(kind, b) {
  if (b.status !== 'cancelled') return null;
  const online = b.payment?.provider === 'razorpay';
  if (kind === 'stay') {
    const r = b.refund || {};
    const status =
      { failed: 'due', initiated: 'sending', processing: 'sending', refunded: 'refunded' }[r.status] || 'none';
    return {
      status,
      online,
      amount: r.amount || 0,
      percent: r.percent || 0,
      ref: r.ref,
      startedAt: r.initiatedAt,
      doneAt: r.refundedAt,
    };
  }
  // Online bookings: the refund summary kept by tripPayments.
  if (b.refund?.status && b.refund.status !== 'none') {
    const r = b.refund;
    return {
      status: { failed: 'due', pending: 'sending', processing: 'sending', refunded: 'refunded' }[r.status] || 'none',
      online,
      amount: (r.amountPaise || 0) / 100,
      percent: r.percent || 0,
      ref: undefined,
      startedAt: r.requestedAt,
      doneAt: r.refundedAt,
    };
  }
  if (b.paymentPlan) return { status: 'none', online, amount: 0, percent: 0 }; // nothing was paid back: nothing was due
  // Same rule as the traveller's ticket (booking/ticketFields.js).
  const settled = !online || b.payment.status === 'refunded';
  const status = settled ? 'refunded' : b.payment.status === 'paid' ? 'due' : 'none';
  const back = status === 'none' ? 0 : b.totalAmount;
  return {
    status,
    online,
    amount: back,
    percent: back ? 100 : 0,
    ref: b.payment?.refundRef,
    doneAt: b.payment?.refundedAt,
  };
}

const paise = (plan, key) => (plan ? plan[key] || 0 : undefined);
const shape = (kind, { payment, paymentPlan, ...b }) => ({
  ...b,
  kind,
  payment: {
    online: payment?.provider === 'razorpay',
    status: payment?.status,
    paymentId: payment?.paymentId,
    paidAt: payment?.paidAt,
    paidPaise: paise(paymentPlan, 'amountPaidPaise'),
    outstandingPaise: paise(paymentPlan, kind === 'trip' ? 'outstandingPaise' : 'payAtPropertyPaise'),
    refundedPaise: paise(paymentPlan, 'amountRefundedPaise'),
  },
  refund: refundOf(kind, { ...b, payment, paymentPlan }),
});

const load = ({ fields, listing }, query) =>
  query.select(fields).populate('user', 'name email phone').populate(listing, 'name').populate('agency', 'name');

async function list(kind, filter, { skip, limit }) {
  const type = KINDS[kind];
  const query = { cancelled: { status: 'cancelled' }, refunds: REFUND_DUE[kind] }[String(filter)] || {};
  const [rows, total] = await Promise.all([
    load(type, type.Model.find(query).sort({ _id: -1 }).skip(skip).limit(limit)).lean(),
    type.Model.countDocuments(query),
  ]);
  return { rows: rows.map((b) => shape(kind, b)), total };
}

const refundsDue = async () =>
  (await Booking.countDocuments(REFUND_DUE.trip)) + (await StayBooking.countDocuments(REFUND_DUE.stay));

/** Records a refund already sent by hand. The traveller's ticket then says "Refunded". */
async function markRefunded(kind, id, ref) {
  const type = Object.hasOwn(KINDS, kind) ? KINDS[kind] : null;
  if (!type || !mongoose.isValidObjectId(id)) throw new HttpError(404, 'Booking not found');
  const reference = typeof ref === 'string' ? ref.trim() : '';
  if (!/^[\w-]{6,60}$/.test(reference)) {
    throw new HttpError(400, 'Enter the refund ID from Razorpay, like rfnd_ABC123');
  }
  const set =
    kind === 'trip'
      ? { 'payment.status': 'refunded', 'payment.refundRef': reference, 'payment.refundedAt': new Date() }
      : { 'refund.status': 'refunded', 'refund.ref': reference, 'refund.refundedAt': new Date() };
  const booking = await load(
    type,
    type.Model.findOneAndUpdate({ _id: id, ...HAND_REFUND[kind] }, { $set: set }, { returnDocument: 'after' })
  ).lean();
  if (!booking) {
    const online = await type.Model.exists({ _id: id, ...REFUND_DUE[kind] });
    throw new HttpError(
      409,
      online
        ? 'This refund is tracked with Razorpay. Retry it from Payments → Failed refunds instead.'
        : 'This booking has no refund waiting'
    );
  }
  return shape(kind, booking);
}

module.exports = { list, refundsDue, markRefunded };
