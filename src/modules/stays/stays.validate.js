/**
 * Input checks for a host's property. Same rules as the agency portal
 * (trimmed, capped, unknown fields dropped), so a host can never set
 * status, startingPrice, agency and so on through the body.
 */
const { helpers } = require('../agencyPortal/agencyPortal.validate');
const { LIMITS } = require('./stay.models');

const { bad, str, int, list, oneOf, clean, photos } = helpers;

const KINDS = ['hostel', 'homestay', 'guesthouse', 'hotel', 'camp'];
const ROOM_KINDS = ['dorm', 'private'];
const GENDERS = ['mixed', 'female', 'male'];
const GST_RATES = [0, 5, 12, 18];
const STATUSES = ['draft', 'live', 'paused'];
const POLICIES = ['flexible', 'moderate', 'strict'];
const AMENITIES = [
  'Wi-Fi',
  'Hot water',
  'Lockers',
  'Kitchen',
  'Cafe',
  'Common room',
  'Laundry',
  'Parking',
  'Power backup',
  'Mountain view',
  'Workspace',
  'Bonfire',
];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function time(value, field) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !TIME.test(value)) throw bad(`${field} must be a time like 11:00`);
  return value;
}

/** Room types: kept by _id when sent (so bookings keep pointing at them). */
function rooms(value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw bad('Room types must be a list');
  if (value.length > LIMITS.roomTypes) throw bad(`Up to ${LIMITS.roomTypes} room types`);
  return value.map((r, i) => {
    const n = `Room type ${i + 1}`;
    if (!r || typeof r !== 'object') throw bad(`${n} is not valid`);
    const kind = oneOf(r.kind, `${n} type`, ROOM_KINDS);
    if (!kind) throw bad(`${n}: pick dorm or private room`);
    const out = clean({
      name: str(r.name, `${n} name`, { min: 2, max: 60, required: true }),
      kind,
      sleeps: kind === 'dorm' ? 1 : int(r.sleeps, `${n}: guests per room`, { min: 1, max: 20, required: true }),
      units: int(r.units, kind === 'dorm' ? `${n}: number of beds` : `${n}: number of rooms`, {
        min: 1,
        max: LIMITS.units,
        required: true,
      }),
      pricePerNight: int(r.pricePerNight, `${n}: price per night`, { min: 100, max: 500000, required: true }),
      gender: kind === 'dorm' ? oneOf(r.gender, `${n}: dorm type`, GENDERS) || 'mixed' : 'mixed',
    });
    if (typeof r._id === 'string' && /^[a-f0-9]{24}$/.test(r._id)) out._id = r._id;
    return out;
  });
}

/** How guests pay (stays.paymentPolicy.js): { mode, depositPercent? }. */
function paymentPolicy(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object') throw bad('Payment settings are not valid');
  const { MODES, DEPOSIT } = require('./stays.paymentPolicy');
  const mode = oneOf(value.mode, 'Payment mode', MODES);
  if (!mode) throw bad('Pick how guests pay');
  if (mode !== 'deposit') return { mode };
  const depositPercent =
    int(value.depositPercent, 'Deposit', { min: DEPOSIT.min, max: DEPOSIT.max }) ?? DEPOSIT.default;
  return { mode, depositPercent };
}

/** A property, create = name/location/rooms required. */
function stay(body = {}, { creating = false, ownerId } = {}) {
  return clean({
    name: str(body.name, 'Property name', { min: 2, max: 80, required: creating }),
    kind: oneOf(body.kind, 'Property type', KINDS),
    description: str(body.description, 'About', { max: 1500 }),
    location: str(body.location, 'Area and state', { min: 3, max: 120, required: creating }),
    address: str(body.address, 'Address', { max: 240 }),
    photos: photos(body.photos, ownerId),
    amenities: list(body.amenities, 'Amenities', { maxItems: 12, maxLen: 30 })?.filter((a) => AMENITIES.includes(a)),
    houseRules: str(body.houseRules, 'House rules', { max: 1000 }),
    checkInTime: time(body.checkInTime, 'Check-in time'),
    checkOutTime: time(body.checkOutTime, 'Check-out time'),
    gstPercent: body.gstPercent === undefined ? undefined : oneOf(Number(body.gstPercent), 'GST', GST_RATES),
    cancellationPolicy: oneOf(body.cancellationPolicy, 'Cancellation policy', POLICIES),
    paymentPolicy: paymentPolicy(body.paymentPolicy),
    rooms: rooms(body.rooms),
  });
}

const status = (value) => oneOf(value, 'Status', STATUSES);

module.exports = { stay, status, AMENITIES, KINDS };
