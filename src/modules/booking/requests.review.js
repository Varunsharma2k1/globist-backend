/**
 * The agency's side of a WhatsApp booking, and the payment screenshot.
 *
 *   dispute(owner, id, { reason })  "not my customer" | "not paid" | "cancelled"
 *   proofLink(viewer, id)           expiring link to the screenshot (booker or that agency)
 *
 * Silence from the agency means the booking is fine: they only act to object.
 */
const mongoose = require('mongoose');
const env = require('../../config/env');
const Booking = require('./booking.model');
const Agency = require('../trips/agency.model');
const seats = require('./seats');
const storage = require('../../infra/storage');
const { HttpError } = require('../../shared/http');

const DAY_MS = 24 * 3600 * 1000;

/**
 * The agency objects to a booking: 'not_my_customer' | 'not_paid' |
 * 'cancelled'. Allowed until 7 days after the trip ends. Before the trip,
 * 'cancelled' simply cancels it (seats back); anything else is put under
 * review (no points move) for an admin to decide.
 */
async function dispute(agencyOwner, bookingId, { reason } = {}, { cancelBooking }) {
  if (!['not_my_customer', 'not_paid', 'cancelled'].includes(reason)) {
    throw new HttpError(400, 'Pick a reason', 'BAD_REASON');
  }
  if (!mongoose.isValidObjectId(bookingId)) throw new HttpError(404, 'Booking not found');
  const agency = await Agency.findOne({ owner: agencyOwner._id }).select('_id').lean();
  const booking = agency && (await Booking.findOne({ _id: bookingId, agency: agency._id }));
  if (!booking) throw new HttpError(404, 'Booking not found');
  if (!['requested', 'confirmed', 'completed'].includes(booking.status)) {
    throw new HttpError(409, 'This booking can’t be disputed', 'NOT_DISPUTABLE');
  }
  if (Date.now() > new Date(booking.checkOut).getTime() + env.booking.disputeDays * DAY_MS) {
    throw new HttpError(409, `Disputes close ${env.booking.disputeDays} days after the trip ends`, 'DISPUTE_CLOSED');
  }
  const beforeTrip = new Date(booking.checkIn).getTime() > Date.now();
  if (reason === 'cancelled' && beforeTrip) return { booking: await cancelBooking(agencyOwner, booking._id), cancelled: true };

  const updated = await Booking.findOneAndUpdate(
    { _id: booking._id, status: booking.status },
    { $set: { status: 'disputed', dispute: { reason, by: agencyOwner._id, at: new Date() } }, $unset: { holdExpiresAt: 1 } },
    { returnDocument: 'after' }
  );
  if (!updated) throw new HttpError(409, 'This booking just changed. Refresh and try again.', 'CHANGED');
  // An unpaid request under review gives its seats back.
  if (booking.status === 'requested') await seats.release(booking);
  return { booking: updated, cancelled: false };
}

/** A signed, expiring link to the payment screenshot (booker or that agency only). */
async function proofLink(viewer, bookingId, { asAgency = false } = {}) {
  if (!mongoose.isValidObjectId(bookingId)) throw new HttpError(404, 'Booking not found');
  let filter = { _id: bookingId, user: viewer._id };
  if (asAgency) {
    const agency = await Agency.findOne({ owner: viewer._id }).select('_id').lean();
    if (!agency) throw new HttpError(404, 'Booking not found');
    filter = { _id: bookingId, agency: agency._id };
  }
  const booking = await Booking.findOne(filter).select('paymentProof').lean();
  if (!booking) throw new HttpError(404, 'Booking not found');
  if (!booking.paymentProof?.key) throw new HttpError(404, 'No screenshot on this booking', 'NO_PROOF');
  const url = await storage.signedGetUrl({ key: booking.paymentProof.key, bucket: 'raw', expiresIn: 3600 });
  return { url };
}

module.exports = { dispute, proofLink };
