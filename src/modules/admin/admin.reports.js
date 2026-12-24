/** The admin area's numbers and lists. Read-only. */
const { HttpError } = require('../../shared/http');
const User = require('../users/user.model');
const Session = require('../auth/session.model');
const Agency = require('../trips/agency.model');
const Trip = require('../trips/trip.model');
const Booking = require('../booking/booking.model');
const { Stay, StayBooking } = require('../stays/stay.models');
const Reel = require('../reels/reel.model');
const Report = require('../support/report.model');
const PartnerEnquiry = require('../partners/partnerEnquiry.model');
const { AdminAction } = require('./admin.models');
const { ApiStat } = require('./apiStats');
const { FILTERS } = require('./admin.businesses');

const DAY_MS = 24 * 3600 * 1000;
const PEOPLE = { starterAuthor: { $ne: true } }; // not the made-up authors of starter posts
const ago = (days) => new Date(Date.now() - days * DAY_MS);
const byDay = (field, unit = 'day') => ({
  $dateToString: { date: field, format: unit === 'hour' ? '%Y-%m-%d %H:00' : '%Y-%m-%d', timezone: 'Asia/Kolkata' },
});

/** { live: 3, draft: 1 }: how many have each status. */
async function byStatus(Model, field = '$status', match = {}) {
  const rows = await Model.aggregate([{ $match: match }, { $group: { _id: field, n: { $sum: 1 } } }]);
  return Object.fromEntries(rows.map((r) => [r._id || 'live', r.n]));
}

async function bookingTotals(Model) {
  const rows = await Model.aggregate([{ $group: { _id: '$status', n: { $sum: 1 }, value: { $sum: '$totalAmount' } } }]);
  const pick = (status) => rows.find((r) => r._id === status) || { n: 0, value: 0 };
  return {
    pending: pick('pending').n,
    confirmed: pick('confirmed').n,
    completed: pick('completed').n,
    cancelled: pick('cancelled').n,
    value: pick('confirmed').value + pick('completed').value,
  };
}

const activeSince = async (days) =>
  (
    await Session.aggregate([
      { $match: { lastUsedAt: { $gte: ago(days) } } },
      { $group: { _id: '$user' } },
      { $count: 'n' },
    ])
  )[0]?.n || 0;

const perDay = (Model, match = {}) =>
  Model.aggregate([
    { $match: { ...match, createdAt: { $gte: ago(30) } } },
    { $group: { _id: byDay('$createdAt'), n: { $sum: 1 } } },
    { $sort: { _id: 1 } },
    { $project: { _id: 0, at: '$_id', n: 1 } },
  ]);

async function overview() {
  const [users, new7, roles, active1, active30, signups] = await Promise.all([
    User.countDocuments(PEOPLE),
    User.countDocuments({ ...PEOPLE, createdAt: { $gte: ago(7) } }),
    byStatus(User, '$role', PEOPLE),
    activeSince(1),
    activeSince(30),
    perDay(User, PEOPLE),
  ]);
  const [businesses, approved, waiting, trips, stays, tapes] = await Promise.all([
    Agency.countDocuments(),
    Agency.countDocuments(FILTERS.approved),
    Agency.countDocuments(FILTERS.waiting),
    byStatus(Trip),
    byStatus(Stay),
    byStatus(Reel),
  ]);
  const [tripBookings, stayBookings, openReports, enquiries, requests] = await Promise.all([
    bookingTotals(Booking),
    bookingTotals(StayBooking),
    Report.countDocuments({ status: 'open' }),
    PartnerEnquiry.countDocuments(),
    ApiStat.aggregate([{ $match: { hour: { $gte: ago(1) } } }, { $group: { _id: null, n: { $sum: '$count' } } }]),
  ]);
  return {
    users: { total: users, new7, roles, active1, active30, signups },
    businesses: { total: businesses, approved, waiting },
    trips,
    stays,
    tapes,
    tripBookings,
    stayBookings,
    openReports,
    enquiries,
    requests24h: requests[0]?.n || 0,
  };
}

const RANGES = { '24h': [1, 'hour'], '7d': [7, 'day'], '30d': [30, 'day'] };

async function usage(range) {
  const [days, unit] = (Object.hasOwn(RANGES, range) && RANGES[range]) || RANGES['24h'];
  const match = { $match: { hour: { $gte: ago(days) } } };
  const sums = {
    count: { $sum: '$count' },
    clientErrors: { $sum: '$clientErrors' },
    serverErrors: { $sum: '$serverErrors' },
    ms: { $sum: '$ms' },
  };
  const [series, routes, first] = await Promise.all([
    ApiStat.aggregate([match, { $group: { _id: byDay('$hour', unit), ...sums } }, { $sort: { _id: 1 } }]),
    ApiStat.aggregate([
      match,
      { $group: { _id: '$route', ...sums } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: 100 },
    ]),
    ApiStat.findOne().sort({ hour: 1 }).lean(),
  ]);
  const total = (field) => series.reduce((sum, r) => sum + r[field], 0);
  return {
    since: first?.hour || null,
    total: total('count'),
    clientErrors: total('clientErrors'),
    serverErrors: total('serverErrors'),
    avgMs: total('count') ? Math.round(total('ms') / total('count')) : 0,
    series: series.map((r) => ({ at: r._id, n: r.count })),
    routes: routes.map(({ _id, ms, ...r }) => ({ route: _id, ...r, avgMs: Math.round(ms / r.count) })),
  };
}

const page = async (Model, query, { skip, limit }, shape = (q) => q) => {
  const [rows, total] = await Promise.all([
    shape(Model.find(query).sort({ _id: -1 }).skip(skip).limit(limit)).lean(),
    Model.countDocuments(query),
  ]);
  return { rows, total };
};

const users = (paging) =>
  page(
    User,
    { ...PEOPLE, ...(paging.search && { $or: ['name', 'email', 'username'].map((f) => ({ [f]: paging.search })) }) },
    paging,
    (q) => q.select('name email username phone role authProvider createdAt')
  );

const tripBookings = (paging) =>
  page(Booking, {}, paging, (q) =>
    q
      .select('user trip agency checkIn checkOut adults children totalAmount status payment.status createdAt')
      .populate('user', 'name email')
      .populate('trip', 'name')
      .populate('agency', 'name')
  );

const stayBookings = (paging) =>
  page(StayBooking, {}, paging, (q) =>
    q
      .select('user stay agency roomName checkIn checkOut guests totalAmount status payment.status createdAt')
      .populate('user', 'name email')
      .populate('stay', 'name')
      .populate('agency', 'name')
  );

const problems = (paging) => page(Report, {}, paging, (q) => q.populate('user', 'name email'));
const enquiries = (paging) => page(PartnerEnquiry, {}, paging);
const activity = (paging) => page(AdminAction, {}, paging);

async function setProblemStatus(id, status) {
  if (!['open', 'in_progress', 'resolved'].includes(status)) throw new HttpError(400, 'Unknown status');
  const report = await Report.findByIdAndUpdate(id, { $set: { status } }, { new: true });
  if (!report) throw new HttpError(404, 'Report not found');
  return report;
}

module.exports = {
  overview,
  usage,
  users,
  tripBookings,
  stayBookings,
  problems,
  enquiries,
  activity,
  setProblemStatus,
};
