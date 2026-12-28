/**
 * Booking lifecycle rules shared by routes and workers.
 */
const Booking = require('./booking.model');

/**
 * Trips whose return date has passed become 'completed'. Runs every minute
 * from the maintenance job; this is what unlocks "post a tape" for a trip.
 */
async function completeFinishedTrips(now = new Date()) {
  const { modifiedCount } = await Booking.updateMany(
    { status: 'confirmed', checkOut: { $lte: now } },
    { $set: { status: 'completed' } }
  );
  return modifiedCount;
}

/** True once the trip is over and it wasn't cancelled: the only time a tape can be tagged. */
function tripFinished(booking, now = Date.now()) {
  // Allow-list: only a paid-for trip that really ended counts. Requested,
  // expired, disputed, pending and cancelled bookings never do.
  if (!booking) return false;
  if (booking.status === 'completed') return true;
  return booking.status === 'confirmed' && Boolean(booking.checkOut && new Date(booking.checkOut).getTime() <= now);
}

/**
 * Trips with departure batches: once the "next departure" has passed (or
 * filled up), move it to the next open batch. Runs from the maintenance job.
 */
async function refreshNextDepartures(now = new Date()) {
  const Trip = require('../trips/trip.model');
  const { nextOpen } = require('../agencyPortal/agencyPortal.validate');
  const stale = await Trip.find({
    'departures.0': { $exists: true },
    nextSlot: { $lt: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
  })
    .select('departures')
    .limit(200)
    .lean();
  await Promise.all(stale.map((t) => Trip.updateOne({ _id: t._id }, { $set: { nextSlot: nextOpen(t.departures) } })));
  return stale.length;
}

/**
 * A cancelled booking never happened: take back the referral points its
 * creator earned (so book-then-cancel can't farm rewards) and the
 * traveller's trip count (only confirmed bookings counted). Call once per cancel.
 */
async function undoRewards(booking, { wasConfirmed = true } = {}) {
  const Referral = require('../users/referral.model');
  const User = require('../users/user.model');
  const referral = await Referral.findOneAndDelete({ booking: booking._id });
  if (referral) {
    await User.updateOne(
      { _id: referral.creator },
      { $inc: { referralPoints: -referral.pointsEarned, 'stats.bookingsInspired': -1 } }
    );
  }
  if (wasConfirmed) {
    await User.updateOne({ _id: booking.user, 'stats.trips': { $gt: 0 } }, { $inc: { 'stats.trips': -1 } });
  }
  // Points tied to this booking that haven't unlocked never will.
  await require('../points/points.service').voidForBooking(booking._id);
}

module.exports = { completeFinishedTrips, tripFinished, refreshNextDepartures, undoRewards };
