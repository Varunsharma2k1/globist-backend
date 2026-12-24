/**
 * Seats on a trip's departure batches. A booking takes `adults` seats from
 * its batch (atomically: two people can't take the last seat), and gives
 * them back when it's cancelled. A batch at 0 seats becomes "sold out";
 * freeing seats reopens it. Batches without a seat count are unlimited.
 */
const Trip = require('../trips/trip.model');
const { HttpError } = require('../../shared/http');

const sameDay = (a, b) => new Date(a).toISOString().slice(0, 10) === new Date(b).toISOString().slice(0, 10);

async function syncNextSlot(tripId) {
  const { nextOpen } = require('../agencyPortal/agencyPortal.validate'); // lazy: avoids a require cycle
  const trip = await Trip.findById(tripId).select('departures').lean();
  if (trip?.departures?.length)
    await Trip.updateOne({ _id: tripId }, { $set: { nextSlot: nextOpen(trip.departures) } });
}

/**
 * Takes `count` seats on the batch starting `day`. Returns { departureStart,
 * seatsReserved } to store on the booking (seatsReserved 0 = nothing counted).
 */
async function reserve(trip, day, count) {
  const batch = (trip.departures || []).find((b) => sameDay(b.start, day));
  if (!batch || typeof batch.seatsLeft !== 'number') return { departureStart: batch?.start, seatsReserved: 0 };
  const res = await Trip.updateOne(
    {
      _id: trip._id,
      departures: { $elemMatch: { start: batch.start, seatsLeft: { $gte: count }, status: { $ne: 'sold_out' } } },
    },
    { $inc: { 'departures.$.seatsLeft': -count } }
  );
  if (!res.modifiedCount) {
    const fresh = await Trip.findById(trip._id).select('departures').lean();
    const left = fresh?.departures?.find((b) => sameDay(b.start, day))?.seatsLeft || 0;
    throw new HttpError(
      409,
      left > 0 ? `Only ${left} seat${left > 1 ? 's' : ''} left on this departure` : 'This departure is sold out',
      'NOT_ENOUGH_SEATS'
    );
  }
  await Trip.updateOne(
    { _id: trip._id, departures: { $elemMatch: { start: batch.start, seatsLeft: 0 } } },
    { $set: { 'departures.$.status': 'sold_out' } }
  );
  await syncNextSlot(trip._id);
  return { departureStart: batch.start, seatsReserved: count };
}

/** Gives a cancelled booking's seats back (once: the booking's count is zeroed). */
async function release(booking) {
  const Booking = require('./booking.model');
  const count = booking.seatsReserved || 0;
  if (!count || !booking.departureStart) return;
  // Claim first so a double cancel can't free the seats twice.
  const claimed = await Booking.updateOne({ _id: booking._id, seatsReserved: count }, { $set: { seatsReserved: 0 } });
  if (!claimed.modifiedCount) return;
  await giveBack(booking.trip?._id || booking.trip, booking.departureStart, count);
}

/**
 * Puts `count` seats back on a departure. Only call it for seats you own and
 * haven't returned yet (release() makes sure of that for a booking).
 */
async function giveBack(tripId, departureStart, count) {
  if (!count || !departureStart) return;
  await Trip.updateOne(
    { _id: tripId, departures: { $elemMatch: { start: departureStart, seatsLeft: { $type: 'number' } } } },
    { $inc: { 'departures.$.seatsLeft': count } }
  );
  // Sold out only because it filled up -> open again.
  await Trip.updateOne(
    {
      _id: tripId,
      departures: { $elemMatch: { start: departureStart, status: 'sold_out', seatsLeft: count } },
    },
    { $set: { 'departures.$.status': 'open' } }
  );
  await syncNextSlot(tripId);
}

module.exports = { reserve, release, giveBack };
