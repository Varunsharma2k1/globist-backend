/**
 * Agency portal: everything an agency account does to run its business on
 * TripTape — its page, its trips, who booked, its tapes.
 *
 * The agency is always found from the signed-in account (Agency.owner),
 * never from an id in the request, so one agency can never read or change
 * another's data.
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const Agency = require('../trips/agency.model');
const Trip = require('../trips/trip.model');
const catalog = require('../trips/catalogCache');
const Booking = require('../booking/booking.model');
const Reel = require('../reels/reel.model');
const User = require('../users/user.model');
const notifications = require('../notifications/notifications.service');
const seatBank = require('../booking/seats');
const { undoRewards } = require('../booking/booking.service');
const payout = require('./payout.service');

const PRIVATE_FIELDS = ['phone', 'gstin', ...Agency.PAYOUT_FIELDS].map((field) => `+${field}`).join(' ');

const myAgency = (user) => Agency.findOne({ owner: user._id }).select(PRIVATE_FIELDS);

async function requireMyAgency(user) {
  const agency = await myAgency(user);
  if (!agency) throw new HttpError(404, 'Set up your agency profile first', 'AGENCY_PROFILE_MISSING');
  return agency;
}

/** Lowest live price, shown as "from ₹…" on the agency's tapes and page. */
async function refreshStartingPrice(agencyId) {
  const cheapest = await Trip.findOne({ agency: agencyId, status: 'live' })
    .sort({ pricePerPerson: 1 })
    .select('pricePerPerson')
    .lean();
  await Agency.updateOne({ _id: agencyId }, { startingPrice: cheapest?.pricePerPerson || 0 });
}

/** Create the agency page on first save, update it afterwards. */
/** Business names are unique (ignoring case, spaces and punctuation). */
async function assertNameFree(name, myId) {
  const key = Agency.nameKeyOf(name);
  const others = { _id: { $ne: myId } };
  const taken =
    (key && (await Agency.exists({ nameKey: key, ...others }))) ||
    // Older pages saved before nameKey existed: exact name, any case.
    (await Agency.findOne({ name: name.trim(), ...others })
      .collation({ locale: 'en', strength: 2 })
      .select('_id')
      .lean());
  if (taken) {
    throw new HttpError(409, 'A business with this name is already on TripTape. Try another name', 'NAME_TAKEN');
  }
}

/** Saves, retrying if a freshly made partner ID happens to be taken already. */
async function saveWithCode(agency) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await agency.save();
    } catch (err) {
      if (err.code !== 11000 || !err.keyPattern?.code || attempt >= 3) throw err;
      agency.code = undefined; // pre-validate makes a new one
    }
  }
}

async function saveProfile(user, fields) {
  let agency = await myAgency(user);
  if (fields.name !== undefined) await assertNameFree(fields.name, agency?._id);
  if (!agency) {
    agency = new Agency({ ...fields, owner: user._id, isVerified: false, submittedAt: new Date() });
  } else {
    agency.set(fields);
  }
  await saveWithCode(agency);
  await Agency.reviewAgain(agency._id);
  await catalog.clear();
  return agency;
}

// Still going ahead (or might): WhatsApp requests and disputes included.
const ACTIVE = ['requested', 'pending', 'confirmed', 'disputed'];

async function dashboard(user) {
  const agency = await myAgency(user);
  if (!agency) return { agency: null, stats: null };
  if (!agency.code) await saveWithCode(agency); // older pages get their partner ID now
  const now = new Date();
  const [trips, upcoming, earned, verifiedTapes] = await Promise.all([
    Trip.aggregate([{ $match: { agency: agency._id } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    Booking.aggregate([
      { $match: { agency: agency._id, status: { $in: ACTIVE }, checkIn: { $gte: now } } },
      { $group: { _id: null, bookings: { $sum: 1 }, travellers: { $sum: { $add: ['$adults', '$children'] } } } },
    ]),
    Booking.aggregate([
      { $match: { agency: agency._id, status: { $in: ['confirmed', 'completed'] } } },
      { $group: { _id: null, total: { $sum: '$totalAmount' }, bookings: { $sum: 1 } } },
    ]),
    Reel.countDocuments({ agency: agency._id, postedByAgency: { $ne: true } }),
  ]);
  const byStatus = Object.fromEntries(trips.map((t) => [t._id || 'live', t.n]));
  const stays = (agency.kinds || []).includes('stays') ? await stayStats(agency._id) : null;
  return {
    agency,
    kinds: agency.kinds?.length ? agency.kinds : ['trips'],
    stays,
    payout: payout.summary(agency),
    stats: {
      liveTrips: byStatus.live || 0,
      draftTrips: (byStatus.draft || 0) + (byStatus.paused || 0),
      upcomingBookings: upcoming[0]?.bookings || 0,
      upcomingTravellers: upcoming[0]?.travellers || 0,
      totalBookings: earned[0]?.bookings || 0,
      totalRevenue: earned[0]?.total || 0,
      verifiedTapes,
      rating: agency.rating,
      reviewCount: agency.reviewCount,
    },
  };
}

/** Stays numbers for the dashboard (business partners with stays on). */
async function stayStats(agencyId) {
  const { Stay, StayBooking } = require('../stays/stay.models'); // lazy: stays depends on this module
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const [byStatus, upcoming, earned] = await Promise.all([
    Stay.aggregate([{ $match: { agency: agencyId } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    StayBooking.aggregate([
      { $match: { agency: agencyId, status: 'confirmed', checkOut: { $gt: today } } },
      { $group: { _id: null, bookings: { $sum: 1 }, guests: { $sum: '$guests' } } },
    ]),
    StayBooking.aggregate([
      { $match: { agency: agencyId, status: { $ne: 'cancelled' } } },
      { $group: { _id: null, total: { $sum: '$totalAmount' } } },
    ]),
  ]);
  const n = Object.fromEntries(byStatus.map((x) => [x._id, x.n]));
  return {
    liveStays: n.live || 0,
    draftStays: (n.draft || 0) + (n.paused || 0),
    upcomingBookings: upcoming[0]?.bookings || 0,
    upcomingGuests: upcoming[0]?.guests || 0,
    totalRevenue: earned[0]?.total || 0,
  };
}

/** Seats taken on upcoming departures, per trip. */
async function bookedSeats(agencyId) {
  const rows = await Booking.aggregate([
    { $match: { agency: agencyId, status: { $in: ACTIVE }, checkIn: { $gte: new Date() } } },
    { $group: { _id: '$trip', seats: { $sum: { $add: ['$adults', '$children'] } }, bookings: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r]));
}

async function listTrips(user) {
  const agency = await requireMyAgency(user);
  const [trips, seats] = await Promise.all([
    Trip.find({ agency: agency._id }).populate('region', 'name').sort({ updatedAt: -1 }).lean(),
    bookedSeats(agency._id),
  ]);
  return trips.map((t) => ({
    ...t,
    status: t.status || 'live',
    upcomingSeats: seats.get(String(t._id))?.seats || 0,
    upcomingBookings: seats.get(String(t._id))?.bookings || 0,
  }));
}

async function getTrip(user, tripId) {
  if (!mongoose.isValidObjectId(tripId)) throw new HttpError(404, 'Trip not found');
  const agency = await requireMyAgency(user);
  const trip = await Trip.findOne({ _id: tripId, agency: agency._id }).populate('region', 'name');
  if (!trip) throw new HttpError(404, 'Trip not found');
  return { agency, trip };
}

function assertCanGoLive(agency, status) {
  if (status === 'live') payout.assertPublishable(agency, 'trips');
}

/**
 * Travellers always see a day-by-day plan: a trip can't be live without
 * one. Drafts can be saved with an empty itinerary and finished later.
 */
function assertHasItinerary(status, itinerary) {
  if (status === 'live' && !itinerary?.length) {
    throw new HttpError(
      400,
      'Add a day-by-day itinerary (at least Day 1) before publishing. Save it as a draft for now.',
      'ITINERARY_REQUIRED'
    );
  }
}

async function createTrip(user, fields, status = 'draft') {
  const agency = await requireMyAgency(user);
  assertCanGoLive(agency, status);
  assertHasItinerary(status, fields.itinerary);
  const count = await Trip.countDocuments({ agency: agency._id });
  if (count >= 100) throw new HttpError(409, 'You’ve reached the limit of 100 trips', 'TRIP_LIMIT');
  const trip = await Trip.create({ ...fields, agency: agency._id, status });
  await refreshStartingPrice(agency._id);
  await catalog.clear();
  return trip;
}

async function updateTrip(user, tripId, fields, status) {
  const { agency, trip } = await getTrip(user, tripId);
  if (status) {
    assertCanGoLive(agency, status);
    trip.status = status;
  }
  trip.set(fields);
  // Checked after the edit: covers publishing a draft, and clearing every
  // day from a trip that's already live.
  assertHasItinerary(trip.status || 'live', trip.itinerary);
  await trip.save();
  await refreshStartingPrice(agency._id);
  await catalog.clear();
  return trip;
}

const BOOKING_SCOPES = {
  upcoming: () => ({ status: { $in: ACTIVE }, checkIn: { $gte: new Date() } }),
  past: () => ({
    $or: [{ status: 'completed' }, { checkIn: { $lt: new Date() }, status: { $nin: ['cancelled', 'expired', 'requested'] } }],
  }),
  cancelled: () => ({ status: { $in: ['cancelled', 'expired'] } }),
  all: () => ({}),
};

async function listBookings(user, { scope = 'upcoming', tripId } = {}) {
  const agency = await requireMyAgency(user);
  const filter = { agency: agency._id, ...(BOOKING_SCOPES[scope] || BOOKING_SCOPES.upcoming)() };
  if (tripId) {
    if (!mongoose.isValidObjectId(tripId)) return [];
    filter.trip = tripId;
  }
  // Traveller name and photo only: no email or phone until there's a reason to share them.
  const rows = await Booking.find(filter)
    .select(
      'user trip checkIn checkOut adults children totalAmount status createdAt paymentMethod code confirmedBy dispute holdExpiresAt paymentProof'
    )
    .populate('user', 'name avatar username')
    .populate('trip', 'name duration')
    .sort(scope === 'upcoming' ? { checkIn: 1 } : { checkIn: -1 })
    .limit(200)
    .lean();
  // The screenshot's storage key stays private: the app asks for a signed link.
  return rows.map(({ paymentProof, ...b }) => ({ ...b, paymentProof: { attached: Boolean(paymentProof?.key) } }));
}

/**
 * The agency calls off an upcoming booking (e.g. the departure is cancelled).
 * Points the traveller spent go back to them and they're told in-app.
 * Money refunds go through payments/support, not here.
 */
async function cancelBooking(user, bookingId) {
  if (!mongoose.isValidObjectId(bookingId)) throw new HttpError(404, 'Booking not found');
  const agency = await requireMyAgency(user);
  const booking = await Booking.findOne({ _id: bookingId, agency: agency._id }).populate('trip', 'name');
  if (!booking) throw new HttpError(404, 'Booking not found');
  if (booking.status === 'cancelled') throw new HttpError(400, 'Booking already cancelled');
  if (booking.status === 'expired') throw new HttpError(409, 'This request already expired', 'REQUEST_EXPIRED');
  if (booking.status === 'completed' || booking.checkIn.getTime() <= Date.now()) {
    throw new HttpError(409, 'This trip has already started, so it can’t be cancelled.', 'TRIP_STARTED');
  }
  const wasConfirmed = booking.status === 'confirmed';
  booking.status = 'cancelled';
  booking.cancelledBy = 'agency';
  booking.cancelledAt = new Date();
  await booking.save();
  await seatBank.release(booking);
  await undoRewards(booking, { wasConfirmed });
  if (booking.referralPointsUsed > 0) {
    await User.updateOne({ _id: booking.user }, { $inc: { referralPoints: booking.referralPointsUsed } });
  }
  notifications.record({
    user: booking.user,
    actor: user._id,
    type: 'booking_cancelled',
    text: booking.trip?.name || 'your trip',
  });
  return booking;
}

module.exports = {
  refreshStartingPrice,
  myAgency,
  saveProfile,
  dashboard,
  listTrips,
  getTrip,
  createTrip,
  updateTrip,
  listBookings,
  cancelBooking,
};
