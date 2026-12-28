/**
 * The checks every new trip booking goes through, whatever the booking mode
 * (WhatsApp request or in-app payment). Nothing from the client is trusted:
 * the trip must be open, the dates come from the trip, the price from the
 * trip's own rates, and the referrer from a real post or tape.
 *
 *   const input = await bookingInput(req.user, req.body);
 *   → { trip, start, end, adults, children, occupancy, referrer, fromPost, sourceReel }
 */
const mongoose = require('mongoose');
const Trip = require('../trips/trip.model');
const User = require('../users/user.model');
const { HttpError } = require('../../shared/http');
const { isPublicTrip, isPublicAgency } = require('../trips/trips.service');
const joinTrip = require('../communities/communities.joinTrip');

const isId = (v) => typeof v === 'string' && mongoose.isValidObjectId(v);
const sameDay = (a, b) => new Date(a).toISOString().slice(0, 10) === new Date(b).toISOString().slice(0, 10);

/** The referrer: a "Join my trip" post's author, else the tape's creator, else a named user. */
async function referrerFor(user, { fromPost, sourceReelId, referredBy }) {
  let sourceReel = null;
  let referrerId = fromPost ? fromPost.user : null;
  if (!referrerId && isId(sourceReelId)) {
    const Reel = require('../reels/reel.model'); // lazy: reels depend on bookings
    sourceReel = await Reel.findById(sourceReelId).select('user').lean();
    referrerId = sourceReel?.user || null;
  }
  if (!referrerId && isId(referredBy)) referrerId = referredBy;
  // Only a real, different person counts (you can't refer yourself).
  const referrer =
    referrerId && String(referrerId) !== String(user._id) ? await User.exists({ _id: referrerId }) : null;
  return { referrer, sourceReel: sourceReel ? sourceReel._id : undefined };
}

async function bookingInput(user, body = {}, { withPhone = false } = {}) {
  const { tripId, checkIn, adults, children, occupancy, communityPostId, referredBy, sourceReel } = body;
  if (!isId(tripId)) throw new HttpError(404, 'This trip is not available for booking yet');
  const trip = await Trip.findById(tripId).populate({
    path: 'agency',
    select: withPhone ? '+phone' : undefined,
  });
  if (!trip || !trip.agency) throw new HttpError(404, 'Trip not found');
  if (!isPublicTrip(trip) || !isPublicAgency(trip.agency)) {
    throw new HttpError(409, 'This trip isn’t taking bookings right now', 'TRIP_NOT_BOOKABLE');
  }
  if (trip.agency.owner && String(trip.agency.owner) === String(user._id)) {
    throw new HttpError(400, 'You can’t book your own trip');
  }

  // Dates: the departure must be real; the return comes from the trip (the client's is ignored).
  const start = new Date(checkIn);
  if (Number.isNaN(start.getTime())) throw new HttpError(400, 'Pick a valid departure date');
  let end = new Date(start);
  end.setDate(end.getDate() + Math.max(1, Number(trip.duration) || 1));
  // Trips with set departure batches can only be booked on one of them.
  if (trip.departures?.length) {
    const batch = trip.departures.find((b) => sameDay(b.start, start));
    if (!batch) throw new HttpError(400, 'Pick one of the trip’s departure dates');
    if (batch.status === 'sold_out' || batch.seatsLeft === 0) {
      throw new HttpError(409, 'This departure is sold out. Pick another date.', 'SOLD_OUT');
    }
    end = batch.end;
  }

  // Trips priced by room sharing must name one of their options.
  const offered = (trip.occupancyPricing || []).map((o) => o.occupancy);
  if (offered.length && !offered.includes(occupancy)) {
    throw new HttpError(400, 'Pick a room sharing option for this trip', 'PICK_OCCUPANCY');
  }

  // Booked from a community "Join my trip" post for this trip and date: its author is the referrer.
  const fromPost = communityPostId
    ? await joinTrip.postForBooking(communityPostId, { tripId: trip._id, checkIn: start, userId: user._id })
    : null;
  const { referrer, sourceReel: reelId } = await referrerFor(user, {
    fromPost,
    sourceReelId: sourceReel,
    referredBy,
  });

  return {
    trip,
    start,
    end,
    adults: Math.min(Math.max(parseInt(adults, 10) || 1, 1), 20),
    children: Math.min(Math.max(parseInt(children, 10) || 0, 0), 20),
    occupancy,
    referrer,
    fromPost,
    sourceReel: reelId,
  };
}

module.exports = { bookingInput };
