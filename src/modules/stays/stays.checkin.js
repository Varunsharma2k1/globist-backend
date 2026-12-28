/**
 * Check-in for a stay booking (same rules as a trip's, see
 * booking/checkin.service.js): the booker, while the stay is on (check-in
 * day to checkout day, India time), confirmed bookings only, within
 * CHECKIN_RADIUS_KM of the property. Stores who/when/passed and a rounded
 * position (~1 km), never a trail.
 */
const mongoose = require('mongoose');
const env = require('../../config/env');
const { StayBooking } = require('./stay.models');
const stock = require('./stays.stock');
const places = require('../places/places.service');
const { distanceKm } = require('../booking/checkin.service');
const { HttpError } = require('../../shared/http');

const round2 = (n) => Math.round(n * 100) / 100;

async function checkIn(user, bookingId, { lat, lng, mocked } = {}) {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) {
    throw new HttpError(400, 'Location is missing', 'BAD_LOCATION');
  }
  if (mocked === true) throw new HttpError(400, 'Turn off mock location to check in', 'MOCK_LOCATION');
  if (!mongoose.isValidObjectId(bookingId)) throw new HttpError(404, 'Booking not found');
  const b = await StayBooking.findOne({ _id: bookingId, user: user._id })
    .select('status checkIn checkOut checkins stay')
    .populate('stay', 'location address')
    .lean();
  if (!b) throw new HttpError(404, 'Booking not found');
  if (b.status !== 'confirmed') throw new HttpError(409, 'Only confirmed stays can check in', 'NOT_CONFIRMED');
  const today = stock.todayIST();
  if (today < b.checkIn) throw new HttpError(409, 'Check in opens on your check-in day', 'TOO_EARLY');
  if (today > b.checkOut) throw new HttpError(409, 'This stay has ended', 'TOO_LATE');
  const mine = (b.checkins || []).find((c) => String(c.user) === String(user._id));
  if (mine?.passed) return { checkin: { at: mine.at, passed: true }, already: true };

  let best = null;
  for (const name of [b.stay?.address, b.stay?.location].filter(Boolean)) {
    const at = await places.coordsOf(name);
    if (at) best = Math.min(best ?? Infinity, distanceKm({ lat: la, lng: ln }, at));
  }
  if (best === null)
    throw new HttpError(409, 'We couldn’t find where this stay is. Try again later.', 'NO_STAY_LOCATION');
  const entry = {
    user: user._id,
    at: new Date(),
    passed: best <= env.checkin.radiusKm,
    latRounded: round2(la),
    lngRounded: round2(ln),
  };
  await StayBooking.updateOne({ _id: b._id }, { $pull: { checkins: { user: user._id, passed: { $ne: true } } } });
  const res = await StayBooking.updateOne(
    { _id: b._id, checkins: { $not: { $elemMatch: { user: user._id } } } },
    { $push: { checkins: entry } }
  );
  if (!res.modifiedCount) return { checkin: { at: entry.at, passed: true }, already: true };
  return { checkin: { at: entry.at, passed: entry.passed }, distanceKm: Math.round(best) };
}

module.exports = { checkIn };
