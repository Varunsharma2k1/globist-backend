/**
 * Spending points on a booking. OFF for launch (POINTS_REDEEM_ENABLED=false):
 * agencies collect the money, so a discount needs their buy-in first.
 * Built so it can be switched on: a negative 'redeem' line, never below zero.
 */
const mongoose = require('mongoose');
const env = require('../../config/env');
const PointsEntry = require('./points.model');
const { summary } = require('./points.service');
const { HttpError } = require('../../shared/http');

async function redeem(user, { points, bookingId } = {}) {
  if (!env.points.redeemEnabled) {
    throw new HttpError(403, 'Redeeming points is coming soon', 'REDEEM_OFF');
  }
  const n = parseInt(points, 10);
  if (!Number.isInteger(n) || n <= 0 || n > 1e6) throw new HttpError(400, 'Pick how many points to use');
  if (!mongoose.isValidObjectId(bookingId)) throw new HttpError(400, 'Pick a booking');
  const Booking = require('../booking/booking.model');
  const booking = await Booking.exists({ _id: bookingId, user: user._id, status: { $in: ['requested', 'confirmed'] } });
  if (!booking) throw new HttpError(404, 'Booking not found');
  if ((await summary(user._id)).available < n) throw new HttpError(409, 'Not enough points', 'NOT_ENOUGH_POINTS');
  const entry = await PointsEntry.create({
    user: user._id,
    type: 'redeem',
    points: -n,
    status: 'available',
    booking: bookingId,
  });
  // Two redeems at once: if the balance went below zero, undo this one.
  if ((await summary(user._id)).available < 0) {
    await PointsEntry.deleteOne({ _id: entry._id });
    throw new HttpError(409, 'Not enough points', 'NOT_ENOUGH_POINTS');
  }
  return { entry, ...(await summary(user._id)) };
}

module.exports = { redeem };
