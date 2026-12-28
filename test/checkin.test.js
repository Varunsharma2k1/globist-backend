// Trip-day check-in: who, when, how close; never a location trail. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';
process.env.BOOKING_MODE = 'whatsapp';
process.env.CHECKIN_RADIUS_KM = '75';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const places = require('../src/modules/places/places.service');
const Agency = require('../src/modules/trips/agency.model');
const Trip = require('../src/modules/trips/trip.model');
const Booking = require('../src/modules/booking/booking.model');
const { distanceKm } = require('../src/modules/booking/checkin.service');

const MANALI = { lat: 32.24, lng: 77.19 };
const DELHI = { lat: 28.61, lng: 77.21 };
const DAY = 86400000;
let server;
let base;
let trip;
let agency;
let n = 0;

const call = async (method, p, body, token) => {
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
};
const newUser = async () =>
  (
    await call('POST', '/auth/signup', {
      name: `C${n}`,
      email: `ci${Date.now()}${n++}@t.dev`,
      password: 'checkin-test-1',
    })
  ).data;
const bookingFor = (userId, { status = 'confirmed', startIn = 0, days = 3, companions = [] } = {}) => {
  const checkIn = new Date(Date.now() + startIn * DAY);
  return Booking.create({
    user: userId,
    trip: trip._id,
    agency: agency._id,
    checkIn,
    checkOut: new Date(checkIn.getTime() + days * DAY),
    adults: 3,
    totalAmount: 1000,
    status,
    companions: companions.map((u) => ({ user: u, joinedAt: new Date() })),
  });
};
const checkIn = (token, id, at, extra = {}) => call('POST', `/bookings/${id}/check-in`, { ...at, ...extra }, token);

before(async () => {
  places.coordsOf = async (name) => (/manali/i.test(name) ? MANALI : null); // no geocoder in tests
  await connectDB();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  agency = await new Agency({ name: 'Peaks', location: 'Manali', isVerified: true }).save({
    validateBeforeSave: false,
  });
  trip = await new Trip({
    name: 'Hampta',
    agency: agency._id,
    pricePerPerson: 1,
    duration: 3,
    startPoint: 'Manali',
  }).save({
    validateBeforeSave: false,
  });
});
after(async () => {
  server.close();
  await disconnectDB();
});

test('distance maths', () => {
  assert.ok(Math.abs(distanceKm(MANALI, DELHI) - 404) < 10);
  assert.equal(Math.round(distanceKm(MANALI, MANALI)), 0);
});

test('near the trip on the day: passed; only a rounded position is stored, never sent back', async () => {
  const me = await newUser();
  const b = await bookingFor(me.user._id);
  const res = await checkIn(me.token, b._id, { lat: 32.2431, lng: 77.1892 });
  assert.equal(res.status, 200);
  assert.equal(res.data.checkin.passed, true);
  const saved = (await Booking.findById(b._id).lean()).checkins;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].latRounded, 32.24);
  assert.equal(saved[0].lngRounded, 77.19);
  // Again: same result, still one entry.
  assert.equal((await checkIn(me.token, b._id, DELHI)).data.already, true);
  assert.equal((await Booking.findById(b._id).lean()).checkins.length, 1);
  const list = await call('GET', '/bookings', null, me.token);
  const row = (list.data.items || list.data).find((x) => x._id === String(b._id));
  assert.equal(row.myCheckin.passed, true);
  assert.equal(row.checkins[0].latRounded, undefined);
});

test('far away: recorded as not passed, and can be retried', async () => {
  const me = await newUser();
  const b = await bookingFor(me.user._id);
  const far = await checkIn(me.token, b._id, DELHI);
  assert.equal(far.status, 200);
  assert.equal(far.data.checkin.passed, false);
  const near = await checkIn(me.token, b._id, MANALI);
  assert.equal(near.data.checkin.passed, true);
  const saved = (await Booking.findById(b._id).lean()).checkins;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].passed, true);
});

test('only on the trip days, only confirmed, only people on the booking, no mock locations', async () => {
  const me = await newUser();
  const early = await bookingFor(me.user._id, { startIn: 3 });
  assert.equal((await checkIn(me.token, early._id, MANALI)).data.code, 'TOO_EARLY');
  const ended = await bookingFor(me.user._id, { startIn: -10, days: 3 });
  assert.equal((await checkIn(me.token, ended._id, MANALI)).data.code, 'TOO_LATE');
  const unpaid = await bookingFor(me.user._id, { status: 'requested' });
  assert.equal((await checkIn(me.token, unpaid._id, MANALI)).data.code, 'NOT_CONFIRMED');
  const ok = await bookingFor(me.user._id);
  assert.equal((await checkIn(me.token, ok._id, MANALI, { mocked: true })).data.code, 'MOCK_LOCATION');
  assert.equal((await checkIn(me.token, ok._id, { lat: 'x', lng: 1 })).status, 400);
  const stranger = await newUser();
  assert.equal((await checkIn(stranger.token, ok._id, MANALI)).status, 404);
  assert.equal((await call('POST', `/bookings/${ok._id}/check-in`, MANALI)).status, 401);
});

test('booker and companion check in separately', async () => {
  const me = await newUser();
  const friend = await newUser();
  const b = await bookingFor(me.user._id, { companions: [friend.user._id] });
  assert.equal((await checkIn(friend.token, b._id, MANALI)).data.checkin.passed, true);
  assert.equal((await checkIn(me.token, b._id, MANALI)).data.checkin.passed, true);
  const saved = (await Booking.findById(b._id).lean()).checkins;
  assert.equal(saved.length, 2);
});
