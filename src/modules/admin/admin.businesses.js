/**
 * Reviewing business partners from the admin area. Same rules as
 * scripts/verify-agency.js, plus: approving can put finished drafts live.
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const Agency = require('../trips/agency.model');
const Trip = require('../trips/trip.model');
const catalog = require('../trips/catalogCache');
const { Stay } = require('../stays/stay.models');
const { refreshStartingPrice } = require('../agencyPortal/agencyPortal.service');
const { assertPublishable } = require('../agencyPortal/payout.service');
const { log } = require('./admin.auth');

const FIELDS = [
  '+phone +gstin +revokedAt name code description location categories kinds isVerified owner phoneVerified submittedAt revokedAt payout.status createdAt',
  ...Agency.PAYOUT_FIELDS,
].join(' ');
const SIGNED_UP = { owner: { $type: 'objectId' } };
const FILTERS = {
  // Never decided on, or approved but the new bank account needs a look.
  waiting: {
    ...SIGNED_UP,
    $or: [
      { isVerified: { $ne: true }, revokedAt: null },
      { isVerified: true, 'payout.status': 'review' },
    ],
  },
  approved: { isVerified: true },
  all: {},
};
const MODELS = { trip: Trip, stay: Stay };

const objectId = (id, what) => {
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, `${what} not found`);
  return id;
};

/** What stops it from going live (the partner app's own rules), and what a traveller would miss. */
function check(kind, item) {
  const problems = [];
  const warnings = [];
  if (kind === 'trip') {
    if (!item.itinerary?.length) problems.push('No day-by-day plan');
    if (!item.photos?.length) warnings.push('No photos');
    const open = (item.departures || []).some((d) => d.start > new Date() && d.status !== 'sold_out');
    if (!open) warnings.push('No upcoming dates');
  } else {
    if (!item.rooms?.length) problems.push('No rooms or beds');
    if (!item.photos?.length) problems.push('No photos');
  }
  return { problems, warnings };
}

const card = (kind, item) => ({
  id: item._id,
  kind,
  name: item.name,
  status: item.status || 'live',
  description: item.description,
  location: kind === 'stay' ? [item.address, item.location].filter(Boolean).join(', ') : item.startPoint,
  price: kind === 'stay' ? item.startingPrice : item.pricePerPerson,
  days: item.duration,
  rooms: item.rooms?.map((r) => ({ name: r.name, units: r.units, price: r.pricePerNight })),
  plan: item.itinerary?.map((d) => ({ day: d.day, title: d.title })),
  dates: item.departures?.filter((d) => d.start > new Date()).map((d) => d.start),
  photos: (item.photos || []).filter((p) => /^https:\/\//.test(p)),
  ...check(kind, item),
});

const summary = (a) => ({
  id: a._id,
  name: a.name,
  code: a.code,
  location: a.location,
  kinds: a.kinds?.length ? a.kinds : ['trips'],
  approved: a.isVerified === true,
  revokedAt: a.revokedAt,
  submittedAt: a.submittedAt || a.createdAt,
  owner: a.owner && { name: a.owner.name, email: a.owner.email },
  payoutStatus: a.payout?.status || null,
});

async function list(filter, { skip, limit, search }) {
  const query = { ...(FILTERS[filter] || FILTERS.waiting), ...(search && { name: search }) };
  const [rows, total] = await Promise.all([
    Agency.find(query)
      .select(FIELDS)
      .populate('owner', 'name email')
      .sort(filter === 'waiting' ? { submittedAt: 1, _id: 1 } : { _id: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Agency.countDocuments(query),
  ]);
  return { rows: rows.map(summary), total };
}

async function get(id) {
  const agency = await Agency.findById(objectId(id, 'Business')).select(FIELDS).populate('owner', 'name email').lean();
  if (!agency) throw new HttpError(404, 'Business not found');
  const [trips, stays] = await Promise.all([
    Trip.find({ agency: agency._id }).sort({ updatedAt: -1 }).lean(),
    Stay.find({ agency: agency._id }).sort({ updatedAt: -1 }).lean(),
  ]);
  const p = agency.payout;
  return {
    ...summary(agency),
    description: agency.description,
    phone: agency.phone,
    phoneVerified: agency.phoneVerified,
    gstin: agency.gstin,
    payout: p?.status
      ? {
          status: p.status,
          provider: p.provider,
          pan: p.panMasked,
          panName: p.panName,
          nameAtBank: p.nameAtBank,
          nameMatch: p.nameMatch,
          account: p.accountLast4,
          ifsc: p.ifsc,
          bankName: p.bankName,
        }
      : null,
    listings: [...stays.map((s) => card('stay', s)), ...trips.map((t) => card('trip', t))],
  };
}

async function refresh(agencyId) {
  await refreshStartingPrice(agencyId);
  await catalog.clear();
}

/** The drafts picked for publishing: they must be this business's own, and finished. */
async function draftsToPublish(agencyId, picked) {
  if (picked === undefined) return [];
  if (!Array.isArray(picked) || picked.length > 100) throw new HttpError(400, 'Pick the listings to publish');
  return Promise.all(
    picked.map(async (pick) => {
      const Model = Object.hasOwn(MODELS, String(pick?.kind)) ? MODELS[pick.kind] : null;
      if (!Model) throw new HttpError(400, 'Pick the listings to publish');
      const item = await Model.findOne({ _id: objectId(String(pick.id), 'Listing'), agency: agencyId });
      if (!item) throw new HttpError(404, 'Listing not found');
      const { problems } = check(pick.kind, item);
      if (problems.length) throw new HttpError(400, `“${item.name}” can’t go live yet: ${problems.join(', ')}`);
      return { Model, item };
    })
  );
}

/**
 * Approve a business and put the picked drafts live.
 * body: { payoutChecked, account, publish: [{ kind: 'trip' | 'stay', id }] }
 */
async function approve(admin, id, body = {}) {
  const agency = await Agency.findById(objectId(id, 'Business')).select('+payout.accountLast4');
  if (!agency) throw new HttpError(404, 'Business not found');
  const status = agency.payout?.status;
  if (!status) throw new HttpError(409, 'This business hasn’t added its bank details yet', 'PAYOUT_REQUIRED');
  if (status === 'review') {
    if (body.payoutChecked !== true) throw new HttpError(409, 'Check the bank details first', 'PAYOUT_REVIEW');
    // The OK is for the account that was on screen, not one swapped in since.
    if (body.account !== agency.payout.accountLast4) {
      throw new HttpError(409, 'The bank details changed. Reload and check them again', 'PAYOUT_CHANGED');
    }
  }
  const drafts = await draftsToPublish(agency._id, body.publish);

  const updated = await Agency.updateOne(
    { _id: agency._id, 'payout.status': status, 'payout.accountLast4': agency.payout.accountLast4 },
    {
      $set: {
        isVerified: true,
        ...(status === 'review' && { 'payout.status': 'verified', 'payout.verifiedAt': new Date() }),
      },
      $unset: { revokedAt: 1 },
    }
  );
  if (!updated.matchedCount) {
    throw new HttpError(409, 'The bank details changed. Reload and check them again', 'PAYOUT_CHANGED');
  }
  for (const { Model, item } of drafts) await Model.updateOne({ _id: item._id }, { $set: { status: 'live' } });
  await refresh(agency._id);
  await log(admin, 'Approved a business', {
    target: agency.name,
    targetId: agency._id,
    details: [
      status === 'review' && `bank account ••${agency.payout.accountLast4} checked by hand`,
      drafts.length && `put live: ${drafts.map((d) => d.item.name).join(', ')}`,
    ]
      .filter(Boolean)
      .join('; '),
  });
  return get(id);
}

/** Take the approval back: the business and everything it lists is hidden from travellers. */
async function revoke(admin, id) {
  const agency = await Agency.findByIdAndUpdate(objectId(id, 'Business'), {
    $set: { isVerified: false, revokedAt: new Date() },
  });
  if (!agency) throw new HttpError(404, 'Business not found');
  const live = { agency: agency._id, status: 'live' };
  await Trip.updateMany(live, { $set: { status: 'paused' } });
  await Stay.updateMany(live, { $set: { status: 'paused' } });
  await refresh(agency._id);
  await log(admin, 'Removed a business’s approval', { target: agency.name, targetId: agency._id });
  return get(id);
}

/** Put one trip or stay live, or pause it. */
async function setListing(admin, kind, id, status) {
  const Model = Object.hasOwn(MODELS, kind) ? MODELS[kind] : null;
  if (!Model) throw new HttpError(404, 'Listing not found');
  if (!['live', 'paused'].includes(status)) throw new HttpError(400, 'Status must be live or paused');
  const item = await Model.findById(objectId(id, 'Listing'));
  if (!item) throw new HttpError(404, 'Listing not found');
  if (status === 'live') {
    const agency = await Agency.findById(item.agency);
    if (!agency) throw new HttpError(409, 'Its business no longer exists');
    if (!agency.isVerified) throw new HttpError(409, 'Approve the business first');
    assertPublishable(agency);
    const { problems } = check(kind, item);
    if (problems.length) throw new HttpError(400, `Can’t go live yet: ${problems.join(', ')}`);
  }
  await Model.updateOne({ _id: item._id }, { $set: { status } });
  await refresh(item.agency);
  await log(admin, `${status === 'live' ? 'Put live' : 'Paused'} a ${kind}`, { target: item.name, targetId: item._id });
  return get(String(item.agency));
}

module.exports = { list, get, approve, revoke, setListing, FILTERS };
