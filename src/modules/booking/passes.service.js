/**
 * Shared passes: the person who booked shares one link, and the people on
 * that booking (up to adults + children - 1) join it. Joined co-travellers
 * see the trip in their own My Trips: dates, operator, group. Never the
 * price, payment or invoice (those stay the booker's).
 *
 * The token is 24 random bytes (base64url) returned once; only its SHA-256
 * is stored on the booking. A new link replaces the old one. Links die when
 * the trip ends or the booking is cancelled. Joining is atomic: the seat cap
 * is enforced inside the same update.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const Booking = require('./booking.model');
const { HttpError } = require('../../shared/http');
const { publicBase, appLink } = require('../../shared/publicLinks');
const notifications = require('../notifications/notifications.service');
const { ticketFields } = require('./ticketFields');

const TOKEN = /^[A-Za-z0-9_-]{32}$/;
const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');
const DAY = 86400000;
const MAX_LINK_DAYS = 30;

const seatsFor = (b) => Math.max(0, (b.adults || 0) + (b.children || 0) - 1);
const firstName = (name) =>
  String(name || '')
    .trim()
    .split(/\s+/)[0] || 'Traveller';
const person = (u) => (u && u._id ? { _id: u._id, name: firstName(u.name), avatar: u.avatar || '' } : null);
const isOwner = (b, userId) => String(b.user?._id || b.user) === String(userId);
const isCompanion = (b, userId) => (b.companions || []).some((c) => String(c.user?._id || c.user) === String(userId));

/** Who's on the pass (first names + avatars only), for tickets. */
const companionsOf = (b) => (b.companions || []).map((c) => person(c.user)).filter(Boolean);

function assertOpen(b) {
  if (b.status === 'cancelled') throw new HttpError(410, 'This trip was cancelled');
  if (!['confirmed', 'pending', 'requested'].includes(b.status) || b.checkOut <= new Date()) {
    throw new HttpError(410, 'This trip has already ended');
  }
}

async function createInvite(bookingId, userId, req) {
  if (!mongoose.isValidObjectId(bookingId)) throw new HttpError(404, 'Booking not found');
  const b = await Booking.findOne({ _id: bookingId, user: userId }).populate('trip', 'title name');
  if (!b) throw new HttpError(404, 'Booking not found');
  assertOpen(b);
  const seats = seatsFor(b);
  if (!seats) throw new HttpError(409, 'This booking is just for you');
  if (b.companions.length >= seats) throw new HttpError(409, 'Everyone on this booking has joined');

  const token = crypto.randomBytes(24).toString('base64url');
  const expiresAt = new Date(Math.min(b.checkOut.getTime(), Date.now() + MAX_LINK_DAYS * DAY));
  await Booking.updateOne({ _id: b._id }, { $set: { passInvite: { tokenHash: hash(token), expiresAt } } });
  const base = publicBase(req);
  return {
    token,
    expiresAt,
    appUrl: appLink(`passes/join/${token}`),
    webUrl: base ? `${base}/p/${token}` : null,
    tripTitle: b.trip?.title || b.trip?.name || 'our trip',
    seatsLeft: seats - b.companions.length,
  };
}

async function resolve(token) {
  if (!TOKEN.test(String(token || ''))) throw new HttpError(404, 'This pass link isn’t valid');
  const b = await Booking.findOne({ 'passInvite.tokenHash': hash(token) })
    .populate('user', 'name avatar')
    .populate('trip', 'title name photos');
  if (!b) throw new HttpError(404, 'This pass link isn’t valid');
  if (b.passInvite.expiresAt <= new Date()) throw new HttpError(410, 'This pass link has expired');
  assertOpen(b);
  return b;
}

/** Enough to decide whether to join: no co-traveller list, no price. */
async function preview(token, viewerId) {
  const b = await resolve(token);
  const inIt = viewerId ? isOwner(b, viewerId) || isCompanion(b, viewerId) : false;
  return {
    tripTitle: b.trip?.title || b.trip?.name || 'Trip',
    coverUrl: b.trip?.photos?.[0] || '',
    owner: person(b.user),
    startDate: b.checkIn,
    endDate: b.checkOut,
    seatsLeft: Math.max(0, seatsFor(b) - b.companions.length),
    alreadyIn: inIt,
    isOwner: viewerId ? isOwner(b, viewerId) : false,
  };
}

async function join(token, user) {
  const b = await resolve(token);
  if (isOwner(b, user._id)) throw new HttpError(400, 'This is your own booking');
  if (isCompanion(b, user._id)) return { bookingId: b._id, joined: false };
  const seats = seatsFor(b);
  const res = await Booking.updateOne(
    {
      _id: b._id,
      status: { $in: ['confirmed', 'pending'] },
      adults: b.adults,
      children: b.children,
      'companions.user': { $ne: user._id },
      [`companions.${seats - 1}`]: { $exists: false }, // seat cap, enforced atomically
    },
    { $push: { companions: { user: user._id, joinedAt: new Date() } } }
  );
  if (!res.modifiedCount) {
    const fresh = await Booking.findById(b._id).select('companions').lean();
    if (fresh && isCompanion(fresh, user._id)) return { bookingId: b._id, joined: false };
    throw new HttpError(409, 'Everyone on this booking has already joined');
  }
  notifications.record({
    user: b.user._id,
    actor: user._id,
    type: 'pass_joined',
    booking: b._id,
    text: b.trip?.title || b.trip?.name || 'trip',
  }); // fire-and-forget
  return { bookingId: b._id, joined: true };
}

/** The booker removes someone, or a co-traveller leaves. */
async function removeCompanion(bookingId, targetId, me) {
  if (!mongoose.isValidObjectId(bookingId) || !mongoose.isValidObjectId(targetId)) {
    throw new HttpError(404, 'Not found');
  }
  const b = await Booking.findById(bookingId).select('user companions').lean();
  const allowed = b && (isOwner(b, me) || String(targetId) === String(me));
  if (!allowed || !isCompanion(b, targetId)) throw new HttpError(404, 'Not found');
  await Booking.updateOne({ _id: b._id }, { $pull: { companions: { user: targetId } } });
  return { removed: true };
}

/** Passes shared with me, newest first, paged by _id. Price-free. */
async function shared(userId, { limit, before } = {}) {
  const n = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);
  const filter = { 'companions.user': userId };
  if (before) {
    if (!mongoose.isValidObjectId(before)) throw new HttpError(400, 'Bad cursor');
    filter._id = { $lt: new mongoose.Types.ObjectId(before) };
  }
  const rows = await Booking.find(filter)
    .sort({ _id: -1 })
    .limit(n + 1)
    .populate({
      path: 'trip',
      select: 'title name photos duration region',
      populate: { path: 'region', select: 'name' },
    })
    .populate('agency', 'name isVerified')
    .populate('user', 'name avatar')
    .populate('companions.user', 'name avatar');
  const items = rows.slice(0, n).map((b) => {
    const t = ticketFields(b, userId);
    return {
      _id: b._id,
      role: 'companion',
      status: b.status,
      checkIn: b.checkIn,
      trip: b.trip ? { _id: b.trip._id, title: b.trip.title || b.trip.name, photos: b.trip.photos?.slice(0, 1) } : null,
      ...t,
      paymentStatus: b.status === 'cancelled' ? 'cancelled' : 'paid', // payment is the booker's business
      refundStatus: null,
      owner: person(b.user),
      companions: companionsOf(b),
    };
  });
  return { items, nextCursor: rows.length > n ? String(items[items.length - 1]._id) : null };
}

module.exports = { createInvite, preview, join, removeCompanion, shared, companionsOf, seatsFor, hash };
