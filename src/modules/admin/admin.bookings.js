/**
 * Trip and stay bookings in the admin area, with what happened to the money
 * when one was cancelled. Nothing here moves money: a refund made by hand in
 * the Razorpay dashboard is only recorded.
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const Booking = require('../booking/booking.model');
const { StayBooking } = require('../stays/stay.models');

const SHARED = 'user agency checkIn checkOut totalAmount status payment cancelledBy cancelledAt createdAt';
// A cancelled booking whose money still has to be sent back by hand.
const REFUND_DUE = {
  trip: { status: 'cancelled', 'payment.provider': 'razorpay', 'payment.status': 'paid' },
  stay: { status: 'cancelled', 'refund.status': 'failed' },
};
const KINDS = {
  trip: {
    Model: Booking,
    fields: `${SHARED} trip adults children discount taxAmount platformFee referralPointsUsed`,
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

const shape = (kind, { payment, ...b }) => ({
  ...b,
  kind,
  payment: {
    online: payment?.provider === 'razorpay',
    status: payment?.status,
    paymentId: payment?.paymentId,
    paidAt: payment?.paidAt,
  },
  refund: refundOf(kind, { ...b, payment }),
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
    type.Model.findOneAndUpdate({ _id: id, ...REFUND_DUE[kind] }, { $set: set }, { returnDocument: 'after' })
  ).lean();
  if (!booking) throw new HttpError(409, 'This booking has no refund waiting');
  return shape(kind, booking);
}

module.exports = { list, refundsDue, markRefunded };
