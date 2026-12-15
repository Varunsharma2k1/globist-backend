/**
 * Agency earnings: the sum of every booking's amount, minus cancelled ones
 * (only confirmed + completed count; pending isn't paid yet). Totals, this
 * month (India time) and a per-trip breakdown, in one aggregation.
 */
const Booking = require('../booking/booking.model');
const { myAgency } = require('./agencyPortal.service');

const EARNING = ['confirmed', 'completed'];
const IST_MS = 330 * 60000;

/** Start of the current calendar month in India, as a UTC Date. */
function monthStartIST(now = new Date()) {
  const ist = new Date(now.getTime() + IST_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - IST_MS);
}

async function earnings(user, now = new Date()) {
  const agency = await myAgency(user);
  if (!agency) return { total: 0, thisMonth: 0, bookings: 0, cancelled: 0, byTrip: [] };
  const since = monthStartIST(now);
  const [result] = await Booking.aggregate([
    { $match: { agency: agency._id } },
    {
      $facet: {
        totals: [
          { $match: { status: { $in: EARNING } } },
          {
            $group: {
              _id: null,
              total: { $sum: '$totalAmount' },
              bookings: { $sum: 1 },
              thisMonth: { $sum: { $cond: [{ $gte: ['$createdAt', since] }, '$totalAmount', 0] } },
            },
          },
        ],
        cancelled: [{ $match: { status: 'cancelled' } }, { $count: 'n' }],
        byTrip: [
          { $match: { status: { $in: EARNING } } },
          { $group: { _id: '$trip', amount: { $sum: '$totalAmount' }, bookings: { $sum: 1 } } },
          { $sort: { amount: -1 } },
          { $limit: 50 },
          { $lookup: { from: 'trips', localField: '_id', foreignField: '_id', as: 't' } },
          { $project: { _id: 0, tripId: '$_id', amount: 1, bookings: 1, name: { $first: '$t.name' } } },
        ],
      },
    },
  ]);
  const t = result.totals[0] || {};
  return {
    total: t.total || 0,
    thisMonth: t.thisMonth || 0,
    bookings: t.bookings || 0,
    cancelled: result.cancelled[0]?.n || 0,
    byTrip: result.byTrip.map((r) => ({ ...r, name: r.name || 'Deleted trip' })),
  };
}

module.exports = { earnings, monthStartIST };
