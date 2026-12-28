/**
 * The host side of stays (business partner accounts with "stays" turned on):
 * list, add and edit properties, see who's staying, call off a booking.
 * The business is always found from the signed-in account, never from an id
 * in the request, so one host can never touch another's property.
 */
const mongoose = require('mongoose');
const env = require('../../config/env');
const { HttpError } = require('../../shared/http');
const Agency = require('../trips/agency.model');
const notifications = require('../notifications/notifications.service');
const { regionFromLocation } = require('../agencyPortal/regionFromLocation');
const { Stay, StayBooking, LIMITS } = require('./stay.models');
const refunds = require('./stays.refunds');
const stock = require('./stays.stock');
const { assertPublishable } = require('../agencyPortal/payout.service');

async function myBusiness(user) {
  const agency = await Agency.findOne({ owner: user._id });
  if (!agency) throw new HttpError(404, 'Set up your business profile first', 'AGENCY_PROFILE_MISSING');
  if (!(agency.kinds || []).includes('stays')) {
    throw new HttpError(403, 'Turn on “Hostels & stays” in your business profile first', 'STAYS_OFF');
  }
  return agency;
}

const cheapest = (rooms) => (rooms.length ? Math.min(...rooms.map((r) => r.pricePerNight)) : 0);

function assertCanGoLive(agency, stay) {
  if (stay.status !== 'live') return;
  assertPublishable(agency, 'stays');
  if (!stay.rooms.length) throw new HttpError(400, 'Add at least one room type before publishing');
  if (!stay.photos.length) throw new HttpError(400, 'Add at least one photo before publishing');
}

async function list(user) {
  const agency = await myBusiness(user);
  const stays = await Stay.find({ agency: agency._id }).sort({ updatedAt: -1 }).populate('region', 'name key').lean();
  const upcoming = await StayBooking.aggregate([
    { $match: { agency: agency._id, status: 'confirmed', checkOut: { $gt: stock.todayIST() } } },
    { $group: { _id: '$stay', n: { $sum: 1 } } },
  ]);
  const n = new Map(upcoming.map((u) => [String(u._id), u.n]));
  return stays.map((s) => ({ ...s, upcomingBookings: n.get(String(s._id)) || 0 }));
}

async function get(user, stayId) {
  if (!mongoose.isValidObjectId(stayId)) throw new HttpError(404, 'Property not found');
  const agency = await myBusiness(user);
  const stay = await Stay.findOne({ _id: stayId, agency: agency._id });
  if (!stay) throw new HttpError(404, 'Property not found');
  return { agency, stay };
}

async function create(user, fields, status = 'draft') {
  const agency = await myBusiness(user);
  if ((await Stay.countDocuments({ agency: agency._id })) >= LIMITS.staysPerBusiness) {
    throw new HttpError(409, 'Your business already has its property. Edit it from My property instead.', 'STAY_LIMIT');
  }
  const stay = new Stay({ ...fields, agency: agency._id, status });
  stay.region = await regionFromLocation(stay.location);
  stay.startingPrice = cheapest(stay.rooms);
  assertCanGoLive(agency, stay);
  await stay.save();
  return stay;
}

async function update(user, stayId, fields, status) {
  const { agency, stay } = await get(user, stayId);
  if (fields.rooms) {
    // A room type with upcoming bookings can't be deleted (its guests would lose their room).
    const kept = new Set(fields.rooms.map((r) => r._id).filter(Boolean));
    const removed = stay.rooms.filter((r) => !kept.has(String(r._id))).map((r) => r._id);
    if (removed.length) {
      const busy = await StayBooking.exists({
        stay: stay._id,
        room: { $in: removed },
        status: 'confirmed',
        checkOut: { $gt: stock.todayIST() },
      });
      if (busy)
        throw new HttpError(
          409,
          'A room type you removed has upcoming bookings. Keep it, or set it to fewer beds/rooms.'
        );
    }
  }
  const locationChanged = fields.location !== undefined && fields.location !== stay.location;
  stay.set(fields);
  if (status) stay.status = status;
  if (locationChanged) stay.region = await regionFromLocation(stay.location);
  stay.startingPrice = cheapest(stay.rooms);
  assertCanGoLive(agency, stay);
  await stay.save();
  return stay;
}

const SCOPES = {
  // WhatsApp requests and disputes count as upcoming; expired ones sit with cancelled.
  upcoming: () => ({ status: { $in: ['requested', 'confirmed', 'disputed'] }, checkOut: { $gt: stock.todayIST() } }),
  past: () => ({ status: { $nin: ['cancelled', 'expired', 'requested'] }, checkOut: { $lte: stock.todayIST() } }),
  cancelled: () => ({ status: { $in: ['cancelled', 'expired'] } }),
};

async function bookings(user, { scope = 'upcoming', stayId } = {}) {
  const agency = await myBusiness(user);
  const filter = { agency: agency._id, ...(SCOPES[scope] || SCOPES.upcoming)() };
  if (stayId && mongoose.isValidObjectId(stayId)) filter.stay = stayId;
  // Guest's name and photo only; contact details stay private.
  const rows = await StayBooking.find(filter)
    .select('-clientKey -phone')
    .populate('user', 'name avatar username')
    .populate('stay', 'name')
    .sort({ checkIn: scope === 'upcoming' ? 1 : -1 })
    .limit(200)
    .lean();
  return rows.map(require('./stays.requests').publicView); // never the screenshot key
}

/** Host calls off an upcoming booking: the guest always gets everything back, the beds go back on sale. */
async function cancel(user, bookingId) {
  if (!mongoose.isValidObjectId(bookingId)) throw new HttpError(404, 'Booking not found');
  const agency = await myBusiness(user);
  const today = stock.todayIST();
  const found = await StayBooking.findOne({ _id: bookingId, agency: agency._id })
    .select('totalAmount checkIn status payment')
    .lean();
  if (!found) throw new HttpError(404, 'Booking not found');
  // WhatsApp bookings: the host paid nothing through us, so they refund the guest directly.
  const direct = env.booking.mode === 'whatsapp' && found.payment?.provider === 'none' && found.status !== 'pending';
  const q = direct ? { amount: 0 } : refunds.quote(found, { today, by: 'host' });
  const b = await StayBooking.findOneAndUpdate(
    {
      _id: bookingId,
      agency: agency._id,
      status: { $in: direct ? ['requested', 'confirmed'] : ['confirmed'] },
      checkIn: { $gt: today },
    },
    {
      $set: {
        status: 'cancelled',
        cancelledBy: 'host',
        cancelledAt: new Date(),
        refund: direct ? { status: 'none' } : refunds.refundRecord(q),
      },
    },
    { new: true }
  ).populate('stay', 'name');
  if (!b) throw new HttpError(409, 'Only upcoming bookings can be cancelled');
  await stock.release(b.stay._id, b.room, stock.nightsBetween(b.checkIn, b.checkOut), b.units);
  const money = q.amount ? ` Your full refund of ₹${q.amount.toLocaleString('en-IN')} is on its way.` : '';
  notifications.record({
    user: b.user,
    actor: user._id,
    type: 'stay_cancelled',
    text: `cancelled your stay at ${b.stay?.name || 'their property'}.${money}`,
  });
  return b;
}

module.exports = { list, get, create, update, bookings, cancel };
