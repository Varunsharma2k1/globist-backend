/**
 * Points, worked out on the server only (the app is never trusted for them).
 *
 *   awardTape({ user, reel, booking, kind })   a tagged tape (one per person per booking)
 *   awardReferral({ booking, kind })            a trip booked through your tape, once it completed
 *   unlockDue(now)                              worker: pending -> available when due
 *   summary(userId) / history(userId, opts)     the Points screen
 *   voidForBooking / voidForReels               cancelled bookings, deleted tapes
 *
 * Rules: unlock POINTS_UNLOCK_DAYS after the trip ends, never while the
 * booking is disputed; without a passed check-in an admin must approve;
 * at most POINTS_MONTHLY_CAP earned per calendar month (India time), the
 * rest is recorded as void (reason 'cap').
 */
const mongoose = require('mongoose');
const env = require('../../config/env');
const PointsEntry = require('./points.model');
const { tapeReward, referralReward } = require('../booking/rewards');

const DAY = 86400000;
const IST_MS = 330 * 60000;
const EARNED = ['tape', 'referral'];

/** When the trip/stay ended: trips store a Date, stays a 'YYYY-MM-DD' (India). */
const endOf = (booking, kind) =>
  kind === 'stay' ? new Date(`${booking.checkOut}T23:59:59+05:30`) : new Date(booking.checkOut);

const onBooking = (b, userId) =>
  String(b.user?._id || b.user) === String(userId) ||
  (b.companions || []).some((c) => String(c.user?._id || c.user) === String(userId));

const checkedIn = (b, userId) => (b.checkins || []).some((c) => String(c.user) === String(userId) && c.passed);

const people = (b) => Math.max(1, (b.adults || 0) + (b.children || 0) || b.guests || b.beds || 1);

/** The trip price before tax/fees, per person: what rewards are based on. */
const basePerPerson = (b) =>
  Math.max(0, (b.totalAmount || 0) - (b.taxAmount || 0) - (b.platformFee || 0) + (b.discount || 0)) / people(b);

function monthStart(now = new Date()) {
  const d = new Date(now.getTime() + IST_MS);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - IST_MS);
}

/** Points already earned this month (not void) — for the monthly cap. */
async function earnedThisMonth(userId, now) {
  const [row] = await PointsEntry.aggregate([
    {
      $match: {
        user: new mongoose.Types.ObjectId(String(userId)),
        type: { $in: EARNED },
        status: { $ne: 'void' },
        createdAt: { $gte: monthStart(now) },
      },
    },
    { $group: { _id: null, total: { $sum: '$points' } } },
  ]);
  return row?.total || 0;
}

/** Creates an earned entry, void if it would pass the monthly cap. Idempotent (unique indexes). */
async function createEarned(doc, now = new Date()) {
  if (!(doc.points > 0)) return null;
  const over = (await earnedThisMonth(doc.user, now)) + doc.points > env.points.monthlyCap;
  try {
    return await PointsEntry.create(over ? { ...doc, status: 'void', reason: 'cap' } : doc);
  } catch (err) {
    if (err.code === 11000) return null; // already awarded (a retry or a race)
    throw err;
  }
}

const bookingRef = (kind, booking) => (kind === 'stay' ? { stayBooking: booking._id } : { booking: booking._id });

/** A verified tape tagged to a booking: pending points for the person who posted it. */
async function awardTape({ user, reel, booking, kind = 'trip', points: amount }, now = new Date()) {
  const userId = user._id || user;
  if (!onBooking(booking, userId)) return null;
  return createEarned(
    {
      user: userId,
      type: 'tape',
      points: amount ?? tapeReward(basePerPerson(booking)), // a stay has one tape: its own reward
      ...bookingRef(kind, booking),
      reel: reel?._id || reel,
      unlocksAt: new Date(endOf(booking, kind).getTime() + env.points.unlockDays * DAY),
      needsApproval: !checkedIn(booking, userId),
    },
    now
  );
}

/**
 * Someone booked through your tape and the trip completed. Blocked if you're
 * the booker or on the booking yourself. Needs approval if the booker didn't
 * check in. → { status: 'awarded' | 'blocked', reason? }
 */
async function awardReferral({ booking, kind = 'trip' }, now = new Date()) {
  const referrer = booking.referredBy?._id || booking.referredBy;
  if (!referrer) return { status: 'blocked', reason: 'no_referrer' };
  if (onBooking(booking, referrer)) return { status: 'blocked', reason: 'self' };
  const base = Math.max(0, (booking.totalAmount || 0) - (booking.taxAmount || 0) - (booking.platformFee || 0));
  await createEarned(
    {
      user: referrer,
      type: 'referral',
      points: referralReward(base),
      ...bookingRef(kind, booking),
      unlocksAt: new Date(endOf(booking, kind).getTime() + env.points.unlockDays * DAY),
      needsApproval: !checkedIn(booking, booking.user?._id || booking.user),
    },
    now
  );
  return { status: 'awarded' };
}

/** Worker: pending entries that are due become available (or void if their booking was cancelled). */
async function unlockDue(now = new Date(), limit = 500) {
  const Booking = require('../booking/booking.model');
  const { StayBooking } = require('../stays/stay.models');
  const due = await PointsEntry.find({ status: 'pending', needsApproval: false, unlocksAt: { $lte: now } })
    .select('booking stayBooking')
    .limit(limit)
    .lean();
  if (!due.length) return 0;
  const ids = (k) => [
    ...new Set(
      due
        .map((e) => e[k])
        .filter(Boolean)
        .map(String)
    ),
  ];
  const [trips, stays] = await Promise.all([
    Booking.find({ _id: { $in: ids('booking') } })
      .select('status')
      .lean(),
    StayBooking.find({ _id: { $in: ids('stayBooking') } })
      .select('status')
      .lean(),
  ]);
  const status = new Map([...trips, ...stays].map((b) => [String(b._id), b.status]));
  let unlocked = 0;
  for (const e of due) {
    const s = status.get(String(e.booking || e.stayBooking));
    if (s === 'disputed') continue; // no points move while disputed
    const ok = s === 'completed' || s === 'confirmed';
    const set = ok ? { status: 'available' } : { status: 'void', reason: 'booking_cancelled' };
    const r = await PointsEntry.updateOne({ _id: e._id, status: 'pending' }, { $set: set });
    if (ok) unlocked += r.modifiedCount;
  }
  return unlocked;
}

/** A booking was cancelled (or a dispute ended in cancel): its pending points never count. */
const voidForBooking = (bookingId, reason = 'booking_cancelled', kind = 'trip') =>
  PointsEntry.updateMany(
    { [kind === 'stay' ? 'stayBooking' : 'booking']: bookingId, status: 'pending' },
    { $set: { status: 'void', reason } }
  );

/** Tapes deleted before their points unlocked: those points never count. */
const voidForReels = (reelIds) =>
  reelIds.length
    ? PointsEntry.updateMany(
        { reel: { $in: reelIds }, status: 'pending' },
        { $set: { status: 'void', reason: 'tape_deleted' } }
      )
    : null;

/** { available, pending, nextUnlock } for the Points screen. */
async function summary(userId) {
  const rows = await PointsEntry.aggregate([
    { $match: { user: new mongoose.Types.ObjectId(String(userId)), status: { $in: ['available', 'pending'] } } },
    { $group: { _id: '$status', total: { $sum: '$points' }, next: { $min: '$unlocksAt' } } },
  ]);
  const by = Object.fromEntries(rows.map((r) => [r._id, r]));
  return {
    available: by.available?.total || 0,
    pending: by.pending?.total || 0,
    nextUnlock: by.pending?.next || null,
    redeemEnabled: env.points.redeemEnabled,
  };
}

/** Newest first, 30 at a time. */
async function history(userId, { before, limit } = {}) {
  const n = Math.min(Math.max(parseInt(limit, 10) || 30, 1), 100);
  const filter = { user: userId };
  if (before && mongoose.isValidObjectId(before)) filter._id = { $lt: new mongoose.Types.ObjectId(before) };
  const rows = await PointsEntry.find(filter)
    .sort({ _id: -1 })
    .limit(n + 1)
    .select('type points status unlocksAt needsApproval reason createdAt booking stayBooking reel')
    .lean();
  const items = rows.slice(0, n);
  return { items, nextCursor: rows.length > n ? String(items[items.length - 1]._id) : null };
}

module.exports = {
  awardTape,
  awardReferral,
  unlockDue,
  voidForBooking,
  voidForReels,
  summary,
  history,
  checkedIn,
  endOf,
  _internal: { monthStart, basePerPerson, earnedThisMonth },
};
