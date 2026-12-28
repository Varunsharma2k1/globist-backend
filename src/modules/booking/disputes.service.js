/**
 * Admin side of WhatsApp bookings (called from the admin module).
 *
 *   listDisputed({ skip, limit })          bookings an agency objected to
 *   resolveDispute(id, decision)           'confirm' -> confirmed/completed (points can move again)
 *                                          'cancel'  -> cancelled (seats back if before the trip,
 *                                                       pending points void)
 *   proofUrl(id)                           expiring link to the payment screenshot
 */
const mongoose = require('mongoose');
const Booking = require('./booking.model');
const seats = require('./seats');
const storage = require('../../infra/storage');
const { HttpError } = require('../../shared/http');

const stayModel = () => require('../stays/stay.models').StayBooking;

async function listDisputed({ skip = 0, limit = 25 } = {}, kind = 'trip') {
  if (kind === 'stay') return listStayDisputes({ skip, limit });
  const filter = { status: 'disputed' };
  const [items, total] = await Promise.all([
    Booking.find(filter)
      .sort({ 'dispute.at': -1 })
      .skip(skip)
      .limit(limit)
      .select(
        'user agency trip code checkIn checkOut adults children totalAmount status dispute confirmedBy confirmedAt paymentProof checkins'
      )
      .populate('user', 'name email')
      .populate('agency', 'name')
      .populate('trip', 'name')
      .lean(),
    Booking.countDocuments(filter),
  ]);
  return {
    items: items.map(({ paymentProof, checkins, ...b }) => ({
      ...b,
      hasProof: Boolean(paymentProof?.key),
      bookerCheckedIn: (checkins || []).some((c) => String(c.user) === String(b.user?._id) && c.passed),
    })),
    total,
  };
}

async function listStayDisputes({ skip, limit }) {
  const StayBooking = stayModel();
  const filter = { status: 'disputed' };
  const [items, total] = await Promise.all([
    StayBooking.find(filter)
      .sort({ 'dispute.at': -1 })
      .skip(skip)
      .limit(limit)
      .select('user agency stay code checkIn checkOut guests totalAmount status dispute confirmedBy paymentProof')
      .populate('user', 'name email')
      .populate('agency', 'name')
      .populate('stay', 'name')
      .lean(),
    StayBooking.countDocuments(filter),
  ]);
  return {
    items: items.map(({ paymentProof, ...b }) => ({ ...b, kind: 'stay', hasProof: Boolean(paymentProof?.key) })),
    total,
  };
}

/** A disputed stay: confirm (completed if checkout passed) or cancel (beds back if before check-in). */
async function resolveStayDispute(bookingId, decision) {
  const StayBooking = stayModel();
  const stock = require('../stays/stays.stock');
  const b = await StayBooking.findOne({ _id: bookingId, status: 'disputed' }).lean();
  if (!b) throw new HttpError(404, 'No open dispute on this booking');
  const today = stock.todayIST();
  const set =
    decision === 'confirm'
      ? { status: b.checkOut <= today ? 'completed' : 'confirmed', confirmedBy: 'admin', confirmedAt: new Date() }
      : { status: 'cancelled', cancelledBy: 'admin', cancelledAt: new Date(), refund: { status: 'none' } };
  const updated = await StayBooking.findOneAndUpdate(
    { _id: b._id, status: 'disputed' },
    { $set: set },
    { returnDocument: 'after' }
  ).lean();
  if (!updated) throw new HttpError(409, 'This booking just changed', 'CHANGED');
  if (decision === 'cancel') {
    if (b.checkIn > today) await stock.release(b.stay, b.room, stock.nightsBetween(b.checkIn, b.checkOut), b.units);
    await require('../points/points.service').voidForBooking(b._id, 'booking_cancelled', 'stay');
  }
  return updated;
}

async function resolveDispute(bookingId, decision, kind = 'trip') {
  if (!['confirm', 'cancel'].includes(decision)) throw new HttpError(400, 'decision must be confirm or cancel');
  if (!mongoose.isValidObjectId(bookingId)) throw new HttpError(404, 'Booking not found');
  if (kind === 'stay') return resolveStayDispute(bookingId, decision);
  const b = await Booking.findOne({ _id: bookingId, status: 'disputed' });
  if (!b) throw new HttpError(404, 'No open dispute on this booking');
  const ended = new Date(b.checkOut).getTime() <= Date.now();
  if (decision === 'confirm') {
    const updated = await Booking.findOneAndUpdate(
      { _id: b._id, status: 'disputed' },
      { $set: { status: ended ? 'completed' : 'confirmed', confirmedBy: 'admin', confirmedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!updated) throw new HttpError(409, 'This booking just changed', 'CHANGED');
    return updated;
  }
  const updated = await Booking.findOneAndUpdate(
    { _id: b._id, status: 'disputed' },
    { $set: { status: 'cancelled', cancelledBy: 'admin', cancelledAt: new Date() } },
    { returnDocument: 'after' }
  );
  if (!updated) throw new HttpError(409, 'This booking just changed', 'CHANGED');
  if (!ended) await seats.release(updated);
  const { undoRewards } = require('./booking.service');
  await undoRewards(updated, { wasConfirmed: Boolean(b.confirmedAt) }); // also voids pending points
  return updated;
}

async function proofUrl(bookingId, kind = 'trip') {
  if (!mongoose.isValidObjectId(bookingId)) throw new HttpError(404, 'Booking not found');
  const Model = kind === 'stay' ? stayModel() : Booking;
  const b = await Model.findById(bookingId).select('paymentProof').lean();
  if (!b?.paymentProof?.key) throw new HttpError(404, 'No screenshot on this booking', 'NO_PROOF');
  return { url: await storage.signedGetUrl({ key: b.paymentProof.key, bucket: 'raw', expiresIn: 600 }) };
}

module.exports = { listDisputed, resolveDispute, proofUrl };
