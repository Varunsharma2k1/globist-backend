/**
 * Stays for travellers: a state's live stays (Region Hub), one property with
 * what's free for chosen dates, and instant booking against nightly stock.
 * Only live stays of verified businesses are ever shown or bookable.
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const { remember } = require('../../infra/redis');
const Region = require('../trips/region.model');
const notifications = require('../notifications/notifications.service');
const { isPublicAgency } = require('../trips/trips.service');
const Agency = require('../trips/agency.model');
const { Stay, StayBooking, LIMITS } = require('./stay.models');
const Reel = require('../reels/reel.model');
const { tapeReward } = require('../booking/rewards');
const refunds = require('./stays.refunds');
const payments = require('./stays.payments');
const stock = require('./stays.stock');
const stayRequests = require('./stays.requests');
const env = require('../../config/env');
const User = require('../users/user.model');

const CARD = 'name kind location photos startingPrice rooms.kind amenities agency region';
const AGENCY = 'name isVerified owner rating reviewCount code phoneVerified';

const card = (s) => ({
  id: String(s._id),
  name: s.name,
  kind: s.kind,
  location: s.location,
  photo: s.photos?.[0] || null,
  rating: s.agency?.rating || 0,
  startingPrice: s.startingPrice,
  hasDorms: (s.rooms || []).some((r) => r.kind === 'dorm'),
  amenities: (s.amenities || []).slice(0, 3),
  host: s.agency?.name || '',
});

const MAX_HEADER_PHOTOS = 10;

/**
 * A business's property for its public page: the card, its photos (up to
 * 10, for the page's header carousel) and status. Travellers get it only
 * while live; the owner (`mine`) also sees a draft or paused one.
 */
async function forAgency(agencyId, { mine: isMine = false } = {}) {
  const stays = await Stay.find({ agency: agencyId, ...(isMine ? {} : { status: 'live' }) })
    .select(`${CARD} status`)
    .sort({ updatedAt: -1 })
    .lean();
  return stays.map((s) => ({
    ...card(s),
    photos: (s.photos || []).slice(0, MAX_HEADER_PHOTOS),
    status: s.status,
  }));
}

/** A state's live stays, cheapest first (cached 2 min per state). */
async function forRegion(regionKey, { limit = 20 } = {}) {
  const key = String(regionKey || '').toLowerCase();
  if (!/^[a-z0-9-]{2,60}$/.test(key)) throw new HttpError(404, 'Region not found');
  const n = Math.min(Math.max(Number(limit) || 20, 1), 50);
  return remember(`stays:region:v1:${key}:${n}`, 120, async () => {
    const region = await Region.findOne({ key }).select('_id').lean();
    if (!region) return [];
    const stays = await Stay.find({ region: region._id, status: 'live' })
      .sort({ startingPrice: 1 })
      .limit(n * 2) // room for dropping unverified businesses
      .select(CARD)
      .populate('agency', AGENCY)
      .lean();
    return stays
      .filter((s) => isPublicAgency(s.agency))
      .slice(0, n)
      .map(card);
  });
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const KINDS = new Set(['dorm', 'private']);

/**
 * Live stays across India, cheapest first, for the "Hostels & stays" screen.
 * `q` matches the name or place; `room` = dorm | private keeps stays that
 * have that kind of room. Keyset pages (`cursor` = "<price>_<id>") so deep
 * pages stay cheap; each page is cached 60 s.
 */
async function search({ q, room, cursor, limit } = {}) {
  const text = typeof q === 'string' ? q.trim().slice(0, 60) : '';
  const kind = KINDS.has(room) ? room : '';
  const n = Math.min(Math.max(Number(limit) || 20, 1), 40);
  const [price, id] = typeof cursor === 'string' ? cursor.split('_') : [];
  const after = Number.isFinite(Number(price)) && mongoose.isValidObjectId(id) ? { price: Number(price), id } : null;
  const key = `stays:search:v2:${text.toLowerCase()}:${kind}:${after ? `${after.price}_${after.id}` : ''}:${n}`;
  return remember(key, 60, async () => {
    const filter = { status: 'live' };
    if (text) {
      const re = new RegExp(escapeRe(text), 'i');
      // The state too (like trip search): "Himachal Pradesh" finds a stay
      // whose location only says "Manali".
      const regions = await Region.find({ name: re }).select('_id').limit(20).lean();
      filter.$or = [{ name: re }, { location: re }];
      if (regions.length) filter.$or.push({ region: { $in: regions.map((r) => r._id) } });
    }
    if (kind) filter['rooms.kind'] = kind;
    if (after) {
      filter.$and = [
        {
          $or: [
            { startingPrice: { $gt: after.price } },
            { startingPrice: after.price, _id: { $gt: new mongoose.Types.ObjectId(after.id) } },
          ],
        },
      ];
    }
    const rows = await Stay.find(filter)
      .sort({ startingPrice: 1, _id: 1 })
      .limit(n + 1)
      .select(CARD)
      .populate('agency', AGENCY)
      .lean();
    const page = rows.slice(0, n);
    const last = page[page.length - 1];
    return {
      // Unverified businesses' stays are never shown (a page may come back a little short).
      items: page.filter((s) => isPublicAgency(s.agency)).map(card),
      nextCursor: rows.length > n && last ? `${last.startingPrice}_${last._id}` : null,
    };
  });
}

/** Places that have live stays, most stays first: chips for the stays search (cached 5 min). */
async function places({ limit = 12 } = {}) {
  const n = Math.min(Math.max(Number(limit) || 12, 1), 30);
  return remember(`stays:places:v1:${n}`, 300, async () => {
    const stays = await Stay.find({ status: 'live' })
      .select('location agency')
      .populate('agency', AGENCY)
      .limit(2000)
      .lean();
    const count = new Map();
    for (const s of stays) {
      if (!isPublicAgency(s.agency)) continue;
      const place = String(s.location || '')
        .split(',')[0]
        .trim();
      if (place) count.set(place, (count.get(place) || 0) + 1);
    }
    return [...count]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, n)
      .map(([name, c]) => ({ name, count: c }));
  });
}

async function publicStay(stayId) {
  if (!mongoose.isValidObjectId(stayId)) throw new HttpError(404, 'Stay not found');
  const stay = await Stay.findOne({ _id: stayId, status: 'live' })
    .populate('agency', AGENCY)
    .populate('region', 'name key')
    .lean();
  if (!stay || !isPublicAgency(stay.agency)) throw new HttpError(404, 'Stay not found');
  return stay;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The property page; with dates, each room type also says how many are free. */
async function detail(stayId, { checkIn, checkOut } = {}) {
  const stay = await publicStay(stayId);
  const left = checkIn && checkOut ? await stock.availability(stay, stock.nightsBetween(checkIn, checkOut)) : null;
  return {
    id: String(stay._id),
    name: stay.name,
    kind: stay.kind,
    description: stay.description,
    location: stay.location,
    address: stay.address,
    region: stay.region ? { name: stay.region.name, key: stay.region.key } : null,
    photos: stay.photos,
    amenities: stay.amenities,
    houseRules: stay.houseRules,
    checkInTime: stay.checkInTime,
    checkOutTime: stay.checkOutTime,
    gstPercent: stay.gstPercent,
    startingPrice: stay.startingPrice,
    // With dates: the policy as dated steps ("full refund until Fri 2 Jan").
    cancellation: {
      ...refunds.describe(stay.cancellationPolicy),
      schedule: ISO_DAY.test(checkIn || '') ? refunds.schedule(stay.cancellationPolicy, checkIn, stock.todayIST()) : [],
    },
    // WhatsApp mode: Book works once the host's phone is verified (the number never leaves the server).
    bookingMode: env.booking.mode,
    bookingsOpen: env.booking.mode !== 'whatsapp' || Boolean(stay.agency.isVerified && stay.agency.phoneVerified),
    host: {
      id: String(stay.agency._id),
      name: stay.agency.name,
      rating: stay.agency.rating,
      reviewCount: stay.agency.reviewCount,
    },
    rooms: stay.rooms.map((r) => ({
      id: String(r._id),
      name: r.name,
      kind: r.kind,
      sleeps: r.sleeps,
      gender: r.gender,
      pricePerNight: r.pricePerNight,
      left: left ? left[String(r._id)] : null,
    })),
  };
}

/** Which nights are free or sold out, for the date picker (live stays only). */
async function calendar(stayId, query = {}) {
  const stay = await publicStay(stayId);
  return stock.calendar(stay, {
    from: typeof query.from === 'string' ? query.from : undefined,
    days: query.days,
  });
}

function quote(stay, room, nights, units) {
  const baseAmount = room.pricePerNight * units * nights;
  const taxAmount = Math.round((baseAmount * (stay.gstPercent || 0)) / 100);
  return {
    pricePerNight: room.pricePerNight,
    baseAmount,
    gstPercent: stay.gstPercent || 0,
    taxAmount,
    totalAmount: baseAmount + taxAmount,
  };
}

/** Instant booking: all nights reserved atomically, or nothing. Retries with the same clientKey return the same booking. */
async function book(user, stayId, body = {}) {
  const clientKey = typeof body.clientKey === 'string' && body.clientKey ? body.clientKey.slice(0, 64) : undefined;
  if (clientKey) {
    const existing = await StayBooking.findOne({ user: user._id, clientKey }).lean();
    if (existing) return withCheckout(existing, user);
  }
  const stay = await publicStay(stayId);
  if (stay.agency.owner && String(stay.agency.owner) === String(user._id)) {
    throw new HttpError(400, 'You can’t book your own property');
  }
  const room = stay.rooms.find((r) => String(r._id) === String(body.roomId));
  if (!room) throw new HttpError(400, 'Pick a room type');
  const dates = stock.nightsBetween(body.checkIn, body.checkOut);
  if (body.checkIn < stock.todayIST()) throw new HttpError(400, 'Check-in can’t be in the past');
  const units = Number(body.units);
  const maxUnits = Math.min(LIMITS.maxUnitsPerBooking, room.units);
  if (!Number.isInteger(units) || units < 1 || units > maxUnits) {
    throw new HttpError(400, `Book 1 to ${maxUnits} ${room.kind === 'dorm' ? 'beds' : 'rooms'}`);
  }
  const maxGuests = room.kind === 'dorm' ? units : units * room.sleeps;
  const guests = body.guests === undefined ? maxGuests : Number(body.guests);
  if (!Number.isInteger(guests) || guests < 1 || guests > maxGuests) {
    throw new HttpError(400, `Up to ${maxGuests} guests for this booking`);
  }
  const phone = typeof body.phone === 'string' ? body.phone.replace(/[^\d+]/g, '').slice(0, 15) : '';
  // WhatsApp mode: the same open request comes back (no second hold); host must be reachable.
  const open = await StayBooking.findOne({
    user: user._id,
    stay: stay._id,
    checkIn: body.checkIn,
    status: 'requested',
  }).lean();
  if (open) return { ...(await stayRequests.finish(open, stay)), existing: true };
  await stayRequests.prepare(user, stay);
  const referrer = await referrerOf(user, body);

  const price = quote(stay, room, dates.length, units);
  await stock.reserve(stay._id, room, dates, units);
  let booking;
  try {
    booking = await StayBooking.create({
      user: user._id,
      stay: stay._id,
      agency: stay.agency._id,
      agencyCode: await Agency.codeFor(stay.agency),
      room: room._id,
      roomName: room.name,
      roomKind: room.kind,
      units,
      guests,
      checkIn: body.checkIn,
      checkOut: body.checkOut,
      nights: dates.length,
      phone,
      clientKey,
      ...price,
      rewards: { tape: tapeReward(price.baseAmount) }, // same rule as a trip's tape reward
      ...referrer,
      cancellationPolicy: stay.cancellationPolicy || refunds.DEFAULT_POLICY,
      ...payments.initialState(), // confirmed now, or held until paid online
    });
  } catch (err) {
    await stock.release(stay._id, room._id, dates, units);
    if (err.code === 11000 && clientKey && err.keyPattern?.clientKey) {
      return withCheckout(await StayBooking.findOne({ user: user._id, clientKey }).lean(), user);
    }
    if (err.code === 11000 && err.keyPattern?.checkIn) {
      // Two taps at once: the other one made the request.
      const other = await StayBooking.findOne({
        user: user._id,
        stay: stay._id,
        checkIn: body.checkIn,
        status: 'requested',
      }).lean();
      if (other) return { ...(await stayRequests.finish(other, stay)), existing: true };
    }
    throw err;
  }
  // Paid online: the host hears about it once it's paid (stays.payments.confirmByOrder).
  if (booking.status === 'confirmed' && stay.agency.owner) {
    notifications.record({ user: stay.agency.owner, actor: user._id, type: 'new_booking', text: stay.name });
  }
  if (booking.status === 'requested') return stayRequests.finish(booking.toObject(), stay);
  return withCheckout(booking.toObject(), user);
}

/** Booked from someone's tape (or a named user): that person, if real and not you. */
async function referrerOf(user, { sourceReel, referredBy } = {}) {
  let id = null;
  let reelId;
  if (mongoose.isValidObjectId(sourceReel)) {
    const reel = await Reel.findById(sourceReel).select('user').lean();
    id = reel?.user || null;
    reelId = reel?._id;
  }
  if (!id && mongoose.isValidObjectId(referredBy)) id = referredBy;
  if (!id || String(id) === String(user._id) || !(await User.exists({ _id: id }))) return {};
  return { referredBy: id, referralStatus: 'pending', sourceReel: reelId };
}

/** A booking awaiting payment carries `checkout`: what the app's payment sheet needs (amounts in paise). */
async function withCheckout(b, user) {
  if (!b || b.status !== 'pending') return b;
  return { ...b, checkout: await payments.checkout(b, user) };
}

/** "Pay now" again for a booking still awaiting payment (same gateway order while the hold lasts). */
async function resumeCheckout(user, bookingId) {
  if (!mongoose.isValidObjectId(bookingId)) throw new HttpError(404, 'Booking not found');
  const b = await StayBooking.findOne({ _id: bookingId, user: user._id }).select('-clientKey').lean();
  if (!b) throw new HttpError(404, 'Booking not found');
  if (b.status !== 'pending' || (b.holdExpiresAt && b.holdExpiresAt < new Date())) {
    throw new HttpError(409, 'This booking is no longer waiting for payment', 'NOT_AWAITING_PAYMENT');
  }
  return withCheckout(b, user);
}

/** True once checkout day has come and it wasn't cancelled: the only time a tape can be tagged. */
const stayFinished = (b, today = stock.todayIST()) =>
  Boolean(b) && (b.status === 'completed' || (b.status === 'confirmed' && b.checkOut <= today));

/** Older bookings were made before rewards were stamped: work theirs out the same way. */
const tapeRewardOf = (b) => (b.rewards?.tape > 0 ? b.rewards.tape : tapeReward(b.baseAmount || 0));

/** What the app needs for "Post tape & earn": the reward, whether it's open yet, whether it's done. */
async function withTape(userId, list) {
  const ids = list.map((b) => b._id);
  const posted = ids.length
    ? new Set(
        (
          await Reel.find({ user: userId, stayBooking: { $in: ids } })
            .select('stayBooking')
            .lean()
        ).map((r) => String(r.stayBooking))
      )
    : new Set();
  const today = stock.todayIST();
  return list.map(({ rewards, ...b }) => ({
    ...stayRequests.publicView(b),
    myCheckin: (b.checkins || []).find((c) => String(c.user) === String(userId))
      ? { passed: (b.checkins || []).some((c) => String(c.user) === String(userId) && c.passed) }
      : null,
    tape: {
      reward: tapeRewardOf({ rewards, ...b }),
      open: stayFinished(b, today),
      posted: posted.has(String(b._id)),
      used: Boolean(b.tapeUsedAt), // its tagged tape was deleted: can't be tagged again
    },
  }));
}

/** My stays (My Trips), newest first. */
async function mine(userId) {
  const list = await StayBooking.find({ user: userId })
    .select('-clientKey')
    .sort({ _id: -1 })
    .limit(100)
    .populate('stay', 'name location photos checkInTime checkOutTime')
    .populate('agency', 'name')
    .lean();
  // Only the host's name goes out (as on the booking screen), not the business record.
  const rows = list.map(({ agency, ...b }) => ({ ...b, host: agency ? { name: agency.name } : null }));
  return withTape(userId, rows);
}

/** Maintenance job (every minute): stays whose checkout day has come become 'completed'. */
async function completeFinished() {
  const { modifiedCount } = await StayBooking.updateMany(
    { status: 'confirmed', checkOut: { $lte: stock.todayIST() } },
    { $set: { status: 'completed' } }
  );
  return modifiedCount;
}

/** Stable, human-readable invoice number for a stay booking (from its id). */
const invoiceNo = (b) => `ST-${String(b._id).slice(-8).toUpperCase()}`;

/** One of my bookings with what I need at the door and the invoice: only the booker can read it. */
async function mineOne(userId, bookingId) {
  if (!mongoose.isValidObjectId(bookingId)) throw new HttpError(404, 'Booking not found');
  const b = await StayBooking.findOne({ _id: bookingId, user: userId })
    .select('-clientKey')
    .populate('stay', 'name kind location address photos checkInTime checkOutTime houseRules')
    .populate('agency', 'name')
    .lean();
  if (!b) throw new HttpError(404, 'Booking not found');
  const [withTapeInfo] = await withTape(userId, [b]);
  return {
    ...withTapeInfo,
    cancellation: cancellationInfo(b),
    invoiceNo: invoiceNo(b),
    host: b.agency ? { name: b.agency.name } : null,
    agency: undefined,
  };
}

/** Cancelling is open until the day before check-in, for confirmed bookings only. */
const cancellable = (b, today) => b.status === 'confirmed' && b.checkIn > today;

/** For the booking screen: the policy, its dated steps, and what cancelling today would refund. */
function cancellationInfo(b) {
  const today = stock.todayIST();
  const open = cancellable(b, today);
  return {
    ...refunds.describe(b.cancellationPolicy),
    canCancel: open,
    schedule: open ? refunds.schedule(b.cancellationPolicy, b.checkIn, today) : [],
    refundDays: refunds.REFUND_DAYS,
  };
}

async function myBooking(userId, bookingId) {
  if (!mongoose.isValidObjectId(bookingId)) throw new HttpError(404, 'Booking not found');
  const b = await StayBooking.findOne({ _id: bookingId, user: userId }).populate('stay', 'name').lean();
  if (!b) throw new HttpError(404, 'Booking not found');
  return b;
}

/** Before confirming: exactly what comes back if cancelled now, and the reasons to pick from. */
async function cancelQuote(userId, bookingId) {
  const b = await myBooking(userId, bookingId);
  const today = stock.todayIST();
  if (!cancellable(b, today)) throw new HttpError(409, 'Only stays that haven’t started can be cancelled');
  return {
    ...refunds.quote(b, { today }),
    policy: refunds.describe(b.cancellationPolicy),
    reasons: refunds.REASONS,
  };
}

/**
 * Traveller cancels before the check-in day: the refund is worked out here
 * (never sent by the app), the beds go back on sale and the host is told.
 * The guarded update means a double tap or a host cancelling at the same
 * moment can't cancel (or refund) twice.
 */
async function cancel(userId, bookingId, body = {}) {
  const b = await myBooking(userId, bookingId);
  if (b.status === 'pending') {
    // Not paid yet: nothing to refund, the held beds go back on sale now.
    const gone = await payments.abandon(userId, b._id);
    if (!gone) throw new HttpError(409, 'This booking changed. Pull to refresh.');
    return gone;
  }
  const today = stock.todayIST();
  if (b.status === 'expired') throw new HttpError(409, 'This request already expired', 'REQUEST_EXPIRED');
  if (b.status === 'requested' || (b.payment?.provider === 'none' && env.booking.mode === 'whatsapp')) {
    return cancelDirect(userId, b, today, body);
  }
  if (!cancellable(b, today)) throw new HttpError(409, 'Only stays that haven’t started can be cancelled');
  const q = refunds.quote(b, { today });
  // The app may show an older quote (left open past midnight): refuse if the refund has changed since.
  if (body.expectRefund !== undefined && Number(body.expectRefund) !== q.amount) {
    throw new HttpError(409, 'The refund for this stay has changed. Check the new amount.', 'REFUND_CHANGED');
  }
  const reason = refunds.REASONS.includes(body.reason) ? body.reason : undefined;
  const updated = await StayBooking.findOneAndUpdate(
    { _id: b._id, user: userId, status: 'confirmed', checkIn: { $gt: today } },
    {
      $set: {
        status: 'cancelled',
        cancelledBy: 'traveller',
        cancelledAt: new Date(),
        cancelReason: reason,
        refund: refunds.refundRecord(q),
      },
    },
    { new: true }
  )
    .select('-clientKey')
    .lean();
  if (!updated) throw new HttpError(409, 'Only stays that haven’t started can be cancelled');
  await stock.release(b.stay._id || b.stay, b.room, stock.nightsBetween(b.checkIn, b.checkOut), b.units);
  const owner = (await Agency.findById(b.agency).select('owner').lean())?.owner;
  if (owner) {
    notifications.record({ user: owner, actor: userId, type: 'traveller_cancelled', text: b.stay?.name || 'a stay' });
  }
  return updated;
}

/**
 * WhatsApp bookings: the money (if any) is between guest and host, so there's
 * no refund to work out here. Beds go back on sale; the host is told.
 */
async function cancelDirect(userId, b, today, body) {
  if (!['requested', 'confirmed'].includes(b.status) || b.checkIn <= today) {
    throw new HttpError(409, 'Only stays that haven’t started can be cancelled');
  }
  const reason = refunds.REASONS.includes(body.reason) ? body.reason : undefined;
  const updated = await StayBooking.findOneAndUpdate(
    { _id: b._id, user: userId, status: b.status },
    {
      $set: {
        status: 'cancelled',
        cancelledBy: 'traveller',
        cancelledAt: new Date(),
        cancelReason: reason,
        refund: { status: 'none' },
      },
    },
    { returnDocument: 'after' }
  )
    .select('-clientKey')
    .lean();
  if (!updated) throw new HttpError(409, 'This booking changed. Pull to refresh.');
  await stock.release(b.stay._id || b.stay, b.room, stock.nightsBetween(b.checkIn, b.checkOut), b.units);
  const owner = (await Agency.findById(b.agency).select('owner').lean())?.owner;
  if (owner && b.status === 'confirmed') {
    notifications.record({ user: owner, actor: userId, type: 'traveller_cancelled', text: b.stay?.name || 'a stay' });
  }
  return {
    ...stayRequests.publicView(updated),
    message: 'Booking cancelled. Any refund is handled directly by the host.',
  };
}

module.exports = {
  forAgency,
  forRegion,
  search,
  places,
  detail,
  calendar,
  book,
  mine,
  mineOne,
  cancel,
  cancelQuote,
  resumeCheckout,
  completeFinished,
  stayFinished,
};
