/**
 * "Join my trip" posts (type 'buddy'): finding travel company always goes
 * through a TripTape booking.
 *
 *   1. The author picks a TripTape trip and one of its upcoming dates (a trip
 *      they booked, or one they found by searching a place).
 *   2. Readers see the trip, the date, whether the author has booked, and how
 *      many joined through the post. Their button is "Book this date": it
 *      opens that trip and date in Booking.
 *   3. A booking made from the post names it (booking.communityPost): the
 *      author gets the referral reward, and the post counts the join.
 *   4. Only someone booked on the same trip and date can message the author,
 *      so plans can't move off TripTape before anyone books.
 *
 * Built to scale: every check is a few indexed queries, and the feed adds
 * the booking info for a whole page with 2 queries (withJoinInfo).
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const Trip = require('../trips/trip.model');
require('../trips/agency.model'); // registers "Agency", which the queries below populate
const Booking = require('../booking/booking.model');
const { CommunityPost } = require('./community.models');
const { PUBLIC_TRIP, isPublicTrip, isPublicAgency } = require('../trips/trips.service');
const { regionFromLocation } = require('../agencyPortal/regionFromLocation');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DATES = 6; // upcoming dates offered per trip
const MAX_TRIPS = 10; // trips offered per search
const BOOKED = ['confirmed', 'completed']; // paid bookings (not unpaid holds or cancelled)
const TRIP_FIELDS = 'name places region duration pricePerPerson photos departures nextSlot status agency';

/** A date as the day it falls on: 'YYYY-MM-DD' (how bookings compare days). */
const day = (d) => new Date(d).toISOString().slice(0, 10);
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A trip still has a date ahead that isn't sold out. */
const HAS_UPCOMING = () => ({
  $or: [
    { departures: { $elemMatch: { start: { $gt: new Date() }, status: { $ne: 'sold_out' } } } },
    { 'departures.0': { $exists: false }, nextSlot: { $gt: new Date() } }, // older trips: one date
  ],
});

/** The trip's upcoming dates you can join: [{ date, endDate, seatsLeft }]. */
function upcomingDates(trip) {
  const now = Date.now();
  const nights = Math.max(1, Number(trip.duration) || 1);
  if (trip.departures?.length) {
    return trip.departures
      .filter((b) => b.start.getTime() > now && b.status !== 'sold_out' && b.seatsLeft !== 0)
      .sort((a, b) => a.start - b.start)
      .slice(0, MAX_DATES)
      .map((b) => ({ date: day(b.start), endDate: day(b.end), seatsLeft: b.seatsLeft ?? null }));
  }
  if (trip.nextSlot && trip.nextSlot.getTime() > now) {
    return [
      {
        date: day(trip.nextSlot),
        endDate: day(trip.nextSlot.getTime() + nights * DAY_MS),
        seatsLeft: null,
      },
    ];
  }
  return [];
}

/** Where a trip goes, for the post: its first places, else its region. */
const placeOf = (trip) => (trip.places || []).slice(0, 2).join(', ') || trip.region?.name || '';

/** A trip as the composer lists it. */
function shapeTrip(trip, dates) {
  return {
    _id: String(trip._id),
    name: trip.name,
    place: placeOf(trip),
    duration: trip.duration,
    pricePerPerson: trip.pricePerPerson,
    photo: trip.photos?.[0] || null,
    dates,
  };
}

/**
 * Trips the user can post "Join my trip" for:
 *   booked → their own upcoming booked trips (with that booking's date)
 *   trips  → when `place` is given: trips going there with dates ahead,
 *            matched by the trip's places / name first, then its region
 */
async function joinableTrips(userId, { place } = {}) {
  const now = new Date();
  const bookings = await Booking.find(
    { user: userId, status: 'confirmed', checkIn: { $gt: now } },
    'trip checkIn checkOut'
  )
    .sort({ checkIn: 1 })
    .limit(MAX_TRIPS)
    .populate({ path: 'trip', select: TRIP_FIELDS, populate: { path: 'region', select: 'name' } })
    .lean();
  const booked = bookings
    .filter((b) => b.trip && isPublicTrip(b.trip))
    .map((b) => shapeTrip(b.trip, [{ date: day(b.checkIn), endDate: day(b.checkOut), seatsLeft: null }]));

  const text = String(place || '')
    .trim()
    .slice(0, 100);
  if (!text) return { booked, trips: [] };

  // "Manali, Himachal Pradesh" → trips listing Manali, or named after it…
  const name = new RegExp(escape(text.split(',')[0].trim()), 'i');
  const direct = await Trip.find({ ...PUBLIC_TRIP, $and: [{ $or: [{ places: name }, { name }] }, HAS_UPCOMING()] })
    .select(TRIP_FIELDS)
    .populate('region', 'name')
    .populate('agency', 'owner isVerified')
    .limit(MAX_TRIPS)
    .lean();
  // …then other trips in the same state / region.
  let nearby = [];
  const region = direct.length < MAX_TRIPS ? await regionFromLocation(text) : null;
  if (region) {
    nearby = await Trip.find({
      ...PUBLIC_TRIP,
      region,
      _id: { $nin: direct.map((t) => t._id) },
      $and: [HAS_UPCOMING()],
    })
      .select(TRIP_FIELDS)
      .populate('region', 'name')
      .populate('agency', 'owner isVerified')
      .limit(MAX_TRIPS - direct.length)
      .lean();
  }

  const trips = [...direct, ...nearby]
    .filter((t) => t.agency && isPublicAgency(t.agency))
    .map((t) => shapeTrip(t, upcomingDates(t)))
    .filter((t) => t.dates.length);
  return { booked, trips };
}

/**
 * Checks a new "Join my trip" post: body.buddy = { trip, date }.
 * Returns the fields to save, or throws a 400.
 */
async function checkJoinTrip(body = {}) {
  const b = body.buddy || {};
  if (!mongoose.isValidObjectId(b.trip)) {
    throw new HttpError(400, 'Pick a TripTape trip for "Join my trip"', 'TRIP_REQUIRED');
  }
  const trip = await Trip.findById(b.trip, TRIP_FIELDS)
    .populate('region', 'name')
    .populate('agency', 'owner isVerified')
    .lean();
  if (!trip || !isPublicTrip(trip) || !trip.agency || !isPublicAgency(trip.agency)) {
    throw new HttpError(400, 'This trip isn’t taking bookings right now', 'TRIP_NOT_BOOKABLE');
  }
  const picked = upcomingDates(trip).find((d) => d.date === String(b.date || '').slice(0, 10));
  if (!picked) throw new HttpError(400, 'Pick one of the trip’s upcoming dates', 'BAD_DATE');

  const startDate = new Date(`${picked.date}T00:00:00.000Z`);
  return {
    place: placeOf(trip),
    buddy: {
      trip: trip._id,
      tripName: trip.name,
      startDate,
      endDate: new Date(`${picked.endDate}T00:00:00.000Z`),
    },
    // Once the trip has started nobody can join it: leave the feed the next day.
    expiresAt: new Date(startDate.getTime() + DAY_MS),
  };
}

/**
 * Adds booking info to the "Join my trip" posts of one feed page, in 2
 * queries however many posts there are:
 *   buddy.booked     the author has booked this trip on this date
 *   buddy.joined     bookings made from this post
 *   buddy.bookedByMe the viewer has booked it too (they can message the author)
 */
async function withJoinInfo(rows, viewerId) {
  const posts = rows.filter((p) => p.type === 'buddy' && p.buddy?.trip);
  if (!posts.length) return rows;

  const users = [...new Set(posts.map((p) => String(p.user?._id || p.user)))];
  if (viewerId) users.push(String(viewerId));
  const [joins, booked] = await Promise.all([
    Booking.aggregate([
      { $match: { communityPost: { $in: posts.map((p) => p._id) }, status: { $in: BOOKED } } },
      { $group: { _id: '$communityPost', n: { $sum: 1 } } },
    ]),
    Booking.find(
      { user: { $in: users }, trip: { $in: posts.map((p) => p.buddy.trip) }, status: { $in: BOOKED } },
      'user trip checkIn'
    ).lean(),
  ]);
  const joined = new Map(joins.map((j) => [String(j._id), j.n]));
  // "user|trip|day" for every paid booking found
  const has = new Set(booked.map((b) => `${b.user}|${b.trip}|${day(b.checkIn)}`));
  const hasBooked = (userId, post) => has.has(`${userId}|${post.buddy.trip}|${day(post.buddy.startDate)}`);

  return rows.map((p) => {
    if (!posts.includes(p)) return p;
    return {
      ...p,
      buddy: {
        ...p.buddy,
        booked: hasBooked(String(p.user?._id || p.user), p),
        joined: joined.get(String(p._id)) || 0,
        bookedByMe: Boolean(viewerId) && hasBooked(String(viewerId), p),
      },
    };
  });
}

/** Has this user a paid booking for this post's trip and date? */
async function hasBookedPostTrip(userId, post) {
  const start = new Date(`${day(post.buddy.startDate)}T00:00:00.000Z`);
  return Boolean(
    await Booking.exists({
      user: userId,
      trip: post.buddy.trip,
      status: { $in: BOOKED },
      checkIn: { $gte: start, $lt: new Date(start.getTime() + DAY_MS) },
    })
  );
}

/**
 * For a new booking that came from a "Join my trip" post: the post, if it
 * really is one for this trip and date and isn't the booker's own; else null.
 * The booking then credits the post's author (referral) and counts as a join.
 */
async function postForBooking(postId, { tripId, checkIn, userId }) {
  if (!mongoose.isValidObjectId(postId)) return null;
  const post = await CommunityPost.findOne(
    { _id: postId, type: 'buddy', status: { $ne: 'removed' } },
    'user buddy.trip buddy.startDate'
  ).lean();
  const ok =
    post?.buddy?.trip &&
    String(post.buddy.trip) === String(tripId) &&
    day(post.buddy.startDate) === day(checkIn) &&
    String(post.user) !== String(userId);
  return ok ? post : null;
}

module.exports = { joinableTrips, checkJoinTrip, withJoinInfo, hasBookedPostTrip, postForBooking, day };
