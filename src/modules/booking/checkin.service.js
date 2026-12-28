/**
 * Trip-day check-in: proof the trip really happened, before any points.
 *
 *   checkIn(user, bookingId, { lat, lng, mocked })
 *
 * - The booker and each joined companion check in once each (a failed try
 *   can be retried; a passed one stays).
 * - Only on a confirmed booking, from the departure day to the last day
 *   (India time).
 * - Passed = within CHECKIN_RADIUS_KM of any of the trip's places (start,
 *   pickup, end, listed places, region), looked up through the places module.
 * - Stored: who, when, passed, and the position rounded to 2 decimals (~1 km).
 *   Never a location history.
 */
const mongoose = require('mongoose');
const env = require('../../config/env');
const Booking = require('./booking.model');
const places = require('../places/places.service');
const { HttpError } = require('../../shared/http');

const IST_MS = 330 * 60000;
const DAY = 86400000;
const MAX_POINTS = 8; // place names looked up per trip
const istDay = (d) => Math.floor((new Date(d).getTime() + IST_MS) / DAY);
const round2 = (n) => Math.round(n * 100) / 100;

/** Great-circle distance in km. */
function distanceKm(a, b) {
  const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** Where the trip happens: the names the agency gave, most specific first. */
function placeNames(trip) {
  const names = [trip.startPoint, trip.pickupPoint, ...(trip.places || []), trip.endPoint, trip.region?.name];
  return [...new Set(names.map((n) => String(n || '').trim()).filter(Boolean))].slice(0, MAX_POINTS);
}

async function nearestKm(trip, here) {
  let best = null;
  for (const name of placeNames(trip)) {
    const at = await places.coordsOf(name);
    if (at) {
      const km = distanceKm(here, at);
      if (best === null || km < best) best = km;
      if (km <= env.checkin.radiusKm) break; // close enough: stop looking
    }
  }
  return best;
}

const onBooking = (b, userId) =>
  String(b.user) === String(userId) || (b.companions || []).some((c) => String(c.user) === String(userId));

/** This person's check-in on a booking, or null. */
const checkinOf = (b, userId) => (b?.checkins || []).find((c) => String(c.user) === String(userId)) || null;

async function checkIn(user, bookingId, { lat, lng, mocked } = {}, now = new Date()) {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) {
    throw new HttpError(400, 'Location is missing', 'BAD_LOCATION');
  }
  // The phone says the location is faked: don't even compare.
  if (mocked === true) throw new HttpError(400, 'Turn off mock location to check in', 'MOCK_LOCATION');
  if (!mongoose.isValidObjectId(bookingId)) throw new HttpError(404, 'Booking not found');

  const b = await Booking.findById(bookingId)
    .select('user companions status checkIn checkOut checkins trip')
    .populate({
      path: 'trip',
      select: 'startPoint pickupPoint endPoint places region',
      populate: { path: 'region', select: 'name' },
    });
  if (!b || !onBooking(b, user._id)) throw new HttpError(404, 'Booking not found');
  if (b.status !== 'confirmed') throw new HttpError(409, 'Only confirmed trips can check in', 'NOT_CONFIRMED');
  const today = istDay(now);
  if (today < istDay(b.checkIn)) throw new HttpError(409, 'Check in opens on the trip day', 'TOO_EARLY');
  if (today > istDay(b.checkOut)) throw new HttpError(409, 'This trip has ended', 'TOO_LATE');

  const mine = checkinOf(b, user._id);
  if (mine?.passed) return { checkin: { at: mine.at, passed: true }, already: true };

  const km = await nearestKm(b.trip || {}, { lat: la, lng: ln });
  if (km === null)
    throw new HttpError(409, 'We couldn’t find where this trip goes. Try again later.', 'NO_TRIP_LOCATION');
  const entry = {
    user: user._id,
    at: now,
    passed: km <= env.checkin.radiusKm,
    latRounded: round2(la),
    lngRounded: round2(ln),
  };
  // Replace a failed try; never overwrite a passed one (atomic on that).
  await Booking.updateOne({ _id: b._id }, { $pull: { checkins: { user: user._id, passed: { $ne: true } } } });
  const res = await Booking.updateOne(
    { _id: b._id, checkins: { $not: { $elemMatch: { user: user._id } } } },
    { $push: { checkins: entry } }
  );
  if (!res.modifiedCount) return { checkin: { at: now, passed: true }, already: true }; // a parallel try passed
  return { checkin: { at: entry.at, passed: entry.passed }, distanceKm: Math.round(km) };
}

module.exports = { checkIn, checkinOf, distanceKm, placeNames };
