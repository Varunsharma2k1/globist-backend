/**
 * Trips and stays shared into a chat, drawn as small cards (like tapes).
 *
 * A message stores only the id, never a copy: if the trip is paused or the
 * stay taken down later, the card turns into "no longer available" instead
 * of showing a stale price. Only what anyone could already see on the
 * public page goes in a card: a draft, a paused listing or one from an
 * unapproved business is never shown, so a share can't leak it.
 */
const mongoose = require('mongoose');
const Trip = require('../trips/trip.model');
const { Stay } = require('../stays/stay.models');
const { PUBLIC_TRIP, isPublicAgency } = require('../trips/trips.service');

const isId = (v) => mongoose.isValidObjectId(v);
const AGENCY_FIELDS = 'name isVerified owner';

function tripCard(trip) {
  if (!trip || !isPublicAgency(trip.agency)) return null;
  return {
    _id: trip._id,
    title: trip.name,
    photo: trip.photos?.[0] || '',
    location: trip.places?.[0] || trip.region?.name || '',
    days: trip.duration || 0,
    nights: trip.nights ?? Math.max(0, (trip.duration || 1) - 1),
    price: trip.pricePerPerson || 0,
    agency: { _id: trip.agency._id, name: trip.agency.name, isVerified: Boolean(trip.agency.isVerified) },
  };
}

function stayCard(stay) {
  if (!stay || stay.agency?.isVerified !== true) return null;
  return {
    _id: stay._id,
    name: stay.name,
    kind: stay.kind || 'hostel',
    photo: stay.photos?.[0] || '',
    location: stay.location || '',
    price: stay.startingPrice || 0,
    host: { _id: stay.agency._id, name: stay.agency.name, isVerified: true },
  };
}

/** Many trips at once (one query) → Map(id → card or null). */
async function loadTripCards(ids) {
  const valid = ids.filter(isId);
  if (!valid.length) return new Map();
  const trips = await Trip.find({ _id: { $in: valid }, ...PUBLIC_TRIP })
    .select('name photos places region duration nights pricePerPerson agency')
    .populate('agency', AGENCY_FIELDS)
    .populate('region', 'name')
    .lean();
  return new Map(trips.map((t) => [String(t._id), tripCard(t)]));
}

/** Many stays at once (one query) → Map(id → card or null). */
async function loadStayCards(ids) {
  const valid = ids.filter(isId);
  if (!valid.length) return new Map();
  const stays = await Stay.find({ _id: { $in: valid }, status: 'live' })
    .select('name kind photos location startingPrice agency')
    .populate('agency', AGENCY_FIELDS)
    .lean();
  return new Map(stays.map((s) => [String(s._id), stayCard(s)]));
}

module.exports = { loadTripCards, loadStayCards };
