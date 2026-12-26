/**
 * Input checks for the agency portal. Everything an agency sends is trimmed,
 * length-capped and type-checked here; unknown fields are dropped, so a
 * client can never set rating, isVerified, isFeatured, owner and so on.
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const storage = require('../../infra/storage');

// Mountains only for now.
const IMAGE_TYPES = ['mountain', 'snow', 'valley'];
const CATEGORIES = ['Treks', 'Adventure', 'Luxury', 'City Tours', 'Camping', 'Road Trips', 'Spiritual', 'Wildlife'];
const DIFFICULTIES = ['easy', 'moderate', 'hard'];
const TRIP_STATUSES = ['draft', 'live', 'paused'];

const bad = (message) => new HttpError(400, message, 'INVALID_INPUT');

function str(value, field, { min = 0, max, required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw bad(`${field} is required`);
    return undefined;
  }
  if (typeof value !== 'string') throw bad(`${field} must be text`);
  const v = value.trim();
  if (required && !v) throw bad(`${field} is required`);
  if (v && v.length < min) throw bad(`${field} is too short`);
  if (v.length > max) throw bad(`${field} is too long (max ${max} characters)`);
  return v;
}

function int(value, field, { min, max, required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw bad(`${field} is required`);
    return undefined;
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${field} must be a whole number from ${min} to ${max}`);
  return n;
}

function list(value, field, { maxItems, maxLen }) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw bad(`${field} must be a list`);
  return value
    .filter((x) => typeof x === 'string')
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, maxItems)
    .map((x) => x.slice(0, maxLen));
}

function oneOf(value, field, allowed) {
  if (value === undefined || value === null) return undefined;
  if (!allowed.includes(value)) throw bad(`${field} is not valid`);
  return value;
}

/** imageTypes (list) or legacy imageType -> { imageTypes, imageType } with the first as the cover. */
function coverStyles(body) {
  let styles;
  if (body.imageTypes !== undefined) {
    if (!Array.isArray(body.imageTypes)) throw bad('Cover styles must be a list');
    styles = body.imageTypes;
  } else if (body.imageType !== undefined) styles = [body.imageType];
  else return {};
  const picked = [...new Set(styles)];
  if (!picked.length) throw bad('Pick at least one cover style');
  picked.forEach((t) => oneOf(t, 'Cover style', IMAGE_TYPES));
  return { imageTypes: picked, imageType: picked[0] };
}

const clean = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

// What a business partner runs: trips (a travel agency), stays (hostels etc.) or both.
const BUSINESS_KINDS = ['trips', 'stays'];
function businessKinds(value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw bad('Business type must be a list');
  const picked = [...new Set(value)].filter((k) => BUSINESS_KINDS.includes(k));
  if (!picked.length) throw bad('Pick what you run: trips, stays or both');
  return picked;
}

/** Agency business profile (create = all required fields present). */
// GSTIN: 2-digit state, 10-char PAN, entity no., 'Z', checksum (mod-36).
const GSTIN_RE = /^(0[1-9]|[1-3][0-9]|9[79])[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const GST_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
function validGstin(g) {
  if (!GSTIN_RE.test(g)) return false;
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const v = GST_CHARS.indexOf(g[i]) * (i % 2 ? 2 : 1);
    sum += Math.floor(v / 36) + (v % 36);
  }
  return GST_CHARS[(36 - (sum % 36)) % 36] === g[14];
}

/** Agency business profile (create = all required fields present). Phone is checked by OTP in the route. */
function agencyProfile(body = {}, { creating = false } = {}) {
  const phone = str(body.phone, 'Phone', { max: 20, required: creating });
  // GSTIN is optional: many small partners are under the GST threshold.
  // Identity and payouts are checked by PAN + bank KYC instead.
  const kinds = businessKinds(body.kinds);
  let gstin = str(body.gstin, 'GSTIN', { max: 15 });
  if (gstin) {
    gstin = gstin.toUpperCase();
    if (!validGstin(gstin)) throw bad('Enter a valid 15-character GSTIN (check for typos)');
  }
  return clean({
    name: str(body.name, 'Business name', { min: 2, max: 80, required: creating }),
    description: str(body.description, 'About', { max: 1000 }),
    location: str(body.location, 'City', { min: 2, max: 120, required: creating }),
    phone,
    gstin,
    categories: list(body.categories, 'Categories', { maxItems: 6, maxLen: 30 })?.filter((c) => CATEGORIES.includes(c)),
    kinds,
    ...coverStyles(body),
  });
}

const MEALS = ['breakfast', 'lunch', 'dinner'];
// "What's included" icons on the trip page (like Trekking / Camping / Stay).
const TRIP_TAGS = [
  'Trekking',
  'Camping',
  'Hotel stay',
  'Meals',
  'Transfers',
  'Sightseeing',
  'Snow',
  'Bonfire',
  'Paragliding',
  'Rafting',
];
const OCCUPANCIES = ['quad', 'triple', 'double', 'single'];
const DEPARTURE_STATUSES = ['open', 'filling_fast', 'sold_out'];
const GST_RATES = [0, 5, 12, 18];
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PHOTOS = 10;

/** Trip photos: only ones this account uploaded through /media/trip-photo-upload-url. */
function photos(value, ownerId, what = 'trip') {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw bad('Photos must be a list');
  if (value.length > MAX_PHOTOS) throw bad(`Up to ${MAX_PHOTOS} photos per ${what}`);
  const prefix = storage.publicUrl(`trips/${ownerId}/`);
  const ok = /^[a-f0-9]{24}\.(jpg|png|webp)$/;
  const out = [...new Set(value)];
  out.forEach((url) => {
    if (typeof url !== 'string' || !url.startsWith(prefix) || !ok.test(url.slice(prefix.length)))
      throw bad('Upload photos from the app');
  });
  return out;
}

function bool(value, field) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw bad(`${field} must be true or false`);
  return value;
}

function date(value, field) {
  const d = new Date(value);
  if (value === undefined || value === null || value === '' || Number.isNaN(d.getTime()))
    throw bad(`${field} must be a valid date`);
  return d;
}

function itinerary(value, { dayZero = false } = {}) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw bad('Itinerary must be a list of days');
  const first = dayZero ? 0 : 1;
  return value.slice(0, 60).map((d, i) => {
    const n = i + first;
    if (!d || typeof d !== 'object') throw bad(`Day ${n} is not valid`);
    return clean({
      day: n, // always numbered in order
      title: str(d.title, `Day ${n} title`, { max: 100, required: true }),
      description: str(d.description, `Day ${n} details`, { max: 1000 }) || '',
      stay: str(d.stay, `Day ${n} stay`, { max: 100 }) || '',
      meals: [...new Set(list(d.meals, 'Meals', { maxItems: 3, maxLen: 30 }) || [])].filter((m) => MEALS.includes(m)),
      activities: list(d.activities, 'Activities', { maxItems: 10, maxLen: 80 }) || [],
    });
  });
}

/** [{ occupancy, pricePerPerson }] -> unique, valid, cheapest first. */
function occupancyPricing(value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw bad('Room-sharing prices must be a list');
  const seen = new Set();
  return value
    .slice(0, OCCUPANCIES.length)
    .map((o) => {
      const occupancy = oneOf(o?.occupancy, 'Room sharing', OCCUPANCIES);
      if (!occupancy || seen.has(occupancy)) throw bad('Each room-sharing option can be listed once');
      seen.add(occupancy);
      const label = `${occupancy[0].toUpperCase()}${occupancy.slice(1)} sharing price`;
      return { occupancy, pricePerPerson: int(o.pricePerPerson, label, { min: 100, max: 1000000, required: true }) };
    })
    .sort((a, b) => a.pricePerPerson - b.pricePerPerson);
}

/**
 * Departure batches. Finished ones are dropped, the rest sorted by start
 * date (one batch per start date). Each ends on/after it starts.
 */
function departures(value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw bad('Departures must be a list');
  const today = new Date(Date.now() - DAY_MS); // a day of slack for time zones
  const byStart = new Map();
  value.slice(0, 100).forEach((b, i) => {
    if (!b || typeof b !== 'object') throw bad(`Departure ${i + 1} is not valid`);
    const start = date(b.start, `Departure ${i + 1} start`);
    const end = date(b.end, `Departure ${i + 1} end`);
    if (end < start) throw bad(`Departure ${i + 1} ends before it starts`);
    if (end - start > 60 * DAY_MS) throw bad(`Departure ${i + 1} is longer than 60 days`);
    if (end < today) return; // already over
    byStart.set(
      start.getTime(),
      clean({
        start,
        end,
        seatsLeft: int(b.seatsLeft, `Departure ${i + 1} seats`, { min: 0, max: 500 }),
        status: oneOf(b.status, `Departure ${i + 1} status`, DEPARTURE_STATUSES) || 'open',
      })
    );
  });
  if (byStart.size > 60) throw bad('Up to 60 upcoming departures');
  return [...byStart.values()].sort((a, b) => a.start - b.start);
}

/** Earliest departure still taking bookings (what listings show as "next departure"). */
function nextOpen(batches) {
  const today = new Date(Date.now() - DAY_MS);
  return batches.find((b) => b.start >= today && b.status !== 'sold_out' && b.seatsLeft !== 0)?.start || null;
}

/** [{ minDays, <percentKey> }] sorted by minDays, most days first; null when empty. */
function dayRules(value, field, percentKey, { needsZero = false } = {}) {
  if (value === undefined) return undefined;
  if (value === null || (Array.isArray(value) && !value.length)) return null;
  if (!Array.isArray(value) || value.length > 8) throw bad(`${field} must be a list of up to 8 rules`);
  const rules = value.map((r) => ({
    minDays: int(r?.minDays, `${field}: days before departure`, { min: 0, max: 365, required: true }),
    [percentKey]: int(r?.[percentKey], `${field}: percent`, { min: 0, max: 100, required: true }),
  }));
  rules.sort((a, b) => b.minDays - a.minDays);
  if (new Set(rules.map((r) => r.minDays)).size !== rules.length) throw bad(`${field}: each rule needs different days`);
  if (needsZero && rules[rules.length - 1].minDays !== 0) throw bad(`${field}: the last rule must start at 0 days`);
  return rules;
}

/**
 * The trip's payment settings (see booking/tripPaymentPolicy.js). Anything
 * left out uses the platform's defaults; null clears them all. Departure rules
 * can only make the upfront amount stricter than the platform's.
 */
function paymentPolicy(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw bad('Payment settings are not valid');
  const overdue = value.overdue;
  if (overdue !== undefined && overdue !== null && typeof overdue !== 'object')
    throw bad('Overdue settings are not valid');
  const out = clean({
    partialEnabled: bool(value.partialEnabled, 'Allow part payment'),
    fullPaymentRequired: bool(value.fullPaymentRequired, 'Full payment required'),
    minUpfrontPercent: int(value.minUpfrontPercent, 'Minimum upfront percent', { min: 0, max: 100 }),
    supplierAdvancePerSeat: int(value.supplierAdvancePerSeat, 'Advance per seat', { min: 0, max: 1000000 }),
    departureRules: dayRules(value.departureRules, 'Departure rules', 'percent'),
    balanceDueDays: int(value.balanceDueDays, 'Balance due (days before departure)', { min: 0, max: 90 }),
    cancellationTiers: dayRules(value.cancellationTiers, 'Cancellation refunds', 'refundPercent', { needsZero: true }),
    overdue: overdue
      ? clean({
          graceHours: int(overdue.graceHours, 'Grace period (hours)', { min: 0, max: 168 }),
          action: oneOf(overdue.action, 'When the balance is overdue', ['cancel', 'notify']),
        })
      : undefined,
  });
  for (const key of ['departureRules', 'cancellationTiers']) if (out[key] === null) out[key] = [];
  return out;
}

/** A trip the agency creates or edits. Status is checked separately (needs verification to go live). */
function trip(body = {}, { creating = false, ownerId } = {}) {
  let region;
  if (body.region !== undefined && body.region !== null && body.region !== '') {
    if (!mongoose.isValidObjectId(body.region)) throw bad('Region is not valid');
    region = body.region;
  }

  const sharing = occupancyPricing(body.occupancyPricing);
  // With room-sharing prices, the "starting from" price is the cheapest one.
  const price = sharing?.length
    ? sharing[0].pricePerPerson
    : int(body.pricePerPerson, 'Price per person', { min: 100, max: 1000000, required: creating });
  const originalPrice = int(body.originalPrice, 'Original price', { min: 100, max: 1000000 });
  if (originalPrice !== undefined && price !== undefined && originalPrice <= price)
    throw bad('The original (strike-through) price must be higher than the selling price');

  const duration = int(body.duration, 'Duration (days)', { min: 1, max: 60, required: creating });
  const nights = int(body.nights, 'Nights', { min: 0, max: 60 });
  if (nights !== undefined && duration !== undefined && nights > duration) throw bad('Nights can’t be more than days');

  const gst = body.gstPercent === undefined || body.gstPercent === null ? undefined : Number(body.gstPercent);
  if (gst !== undefined && !GST_RATES.includes(gst)) throw bad('GST must be 0, 5, 12 or 18%');

  const dayZero = bool(body.dayZero, 'Day 0');
  const batches = departures(body.departures);

  const out = clean({
    name: str(body.name, 'Trip name', { min: 3, max: 100, required: creating }),
    description: str(body.description, 'Description', { max: 2000 }),
    pricePerPerson: price,
    originalPrice,
    occupancyPricing: sharing,
    gstPercent: gst,
    duration,
    nights,
    difficulty: oneOf(body.difficulty, 'Difficulty', DIFFICULTIES),
    startPoint: str(body.startPoint, 'Start point', { max: 100 }),
    endPoint: str(body.endPoint, 'End point', { max: 100 }),
    pickupPoint: str(body.pickupPoint, 'Pickup point', { max: 150 }),
    highlights: list(body.highlights, 'Highlights', { maxItems: 20, maxLen: 200 }),
    inclusions: list(body.inclusions, 'Inclusions', { maxItems: 30, maxLen: 300 }),
    exclusions: list(body.exclusions, 'Exclusions', { maxItems: 30, maxLen: 300 }),
    packingList: list(body.packingList, 'Things to carry', { maxItems: 30, maxLen: 200 }),
    tags: [...new Set(list(body.tags, 'Tags', { maxItems: TRIP_TAGS.length, maxLen: 30 }) || [])].filter((t) =>
      TRIP_TAGS.includes(t)
    ),
    notes: str(body.notes, 'Important notes', { max: 2000 }),
    cancellationPolicy: str(body.cancellationPolicy, 'Cancellation policy', { max: 2000 }),
    paymentPolicy: paymentPolicy(body.paymentPolicy),
    places: list(body.places, 'Places', { maxItems: 20, maxLen: 60 }),
    photos: photos(body.photos, ownerId),
    ...coverStyles(body),
    dayZero,
    itinerary: itinerary(body.itinerary, { dayZero: dayZero === true }),
    region,
  });
  if (body.tags === undefined) delete out.tags;
  // Blank optional numbers clear the saved value.
  if (body.originalPrice === null) out.originalPrice = null;
  if (body.nights === null) out.nights = null;
  if (body.paymentPolicy === null) out.paymentPolicy = null;

  if (batches !== undefined) {
    out.departures = batches;
    out.nextSlot = nextOpen(batches);
  } else if (body.nextSlot === null || body.nextSlot === '') {
    out.nextSlot = null;
  } else if (body.nextSlot !== undefined) {
    // Older clients: a single next departure date.
    const d = date(body.nextSlot, 'Next departure');
    if (d < new Date(Date.now() - DAY_MS)) throw bad('Next departure can’t be in the past');
    out.nextSlot = d;
  }

  if (body.groupSize !== undefined) {
    const max = int(body.groupSize?.max, 'Group size', { min: 1, max: 100, required: true });
    const min = int(body.groupSize?.min, 'Minimum group size', { min: 1, max }) ?? 1;
    out.groupSize = { min, max };
  }
  return out;
}

const tripStatus = (value) => oneOf(value, 'Status', TRIP_STATUSES);

module.exports = {
  validGstin,
  agencyProfile,
  trip,
  tripStatus,
  paymentPolicy,
  IMAGE_TYPES,
  CATEGORIES,
  TRIP_TAGS,
  MAX_PHOTOS,
  nextOpen,
  BUSINESS_KINDS,
  // Shared field checks (the stays module uses the same rules).
  helpers: { bad, str, int, list, oneOf, clean, photos },
};
