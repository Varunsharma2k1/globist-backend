// Booking creation rules + the demo -> tagged tape chain. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
// Payments off, whatever your local .env says: these tests expect bookings to
// confirm without paying (payments.test.js covers paying).
process.env.TRIPS_PAY_ONLINE = 'false';
process.env.STAYS_PAY_ONLINE = 'false';
process.env.RAZORPAY_KEY_ID = '';
process.env.RAZORPAY_KEY_SECRET = '';
process.env.RAZORPAY_WEBHOOK_SECRET = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const Agency = require('../src/modules/trips/agency.model');
const Trip = require('../src/modules/trips/trip.model');
const User = require('../src/modules/users/user.model');

let server;
let base;
let trip;
let agency;
before(async () => {
  await connectDB();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  agency = new Agency({ name: 'Test Treks', location: 'Manali', isVerified: true });
  await agency.save({ validateBeforeSave: false });
  trip = new Trip({ title: 'Hampta Pass', agency: agency._id, pricePerPerson: 10000, duration: 5 });
  await trip.save({ validateBeforeSave: false });
});
after(async () => {
  server.close();
  await disconnectDB();
});

const call = async (method, path, body, token) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
};
let n = 0;
const newUser = async () =>
  (await call('POST', '/auth/signup', { name: 'B', email: `b${Date.now()}${n++}@t.dev`, password: 'booking-test-1' }))
    .data;
const book = (token, extra = {}) =>
  call('POST', '/bookings', { tripId: String(trip._id), checkIn: '2027-01-10', adults: 2, ...extra }, token);

test('booking a real trip: confirmed, return date from trip length', async () => {
  const me = await newUser();
  const { status, data } = await book(me.token);
  assert.equal(status, 201);
  assert.equal(data.status, 'confirmed'); // completes only after the trip ends
  assert.equal(new Date(data.checkOut).toISOString().slice(0, 10), '2027-01-15');
  // Stamped with the partner ID (an older agency without one gets it now, once).
  assert.match(data.agencyCode, /^TT-[2-9A-HJKMNP-Z]{6}$/);
  assert.equal((await Agency.findById(agency._id).lean()).code, data.agencyCode);
  const second = await book(me.token, { checkIn: '2027-02-10' });
  assert.equal(second.data.agencyCode, data.agencyCode);
});

test('bad trip ids and dates are refused clearly', async () => {
  const me = await newUser();
  assert.equal((await book(me.token, { tripId: 'local-manali-snow-escape' })).status, 404);
  assert.equal((await book(me.token, { tripId: String(new mongoose.Types.ObjectId()) })).status, 404);
  assert.equal((await book(me.token, { checkIn: 'not-a-date' })).status, 400);
});

test('negative referral points cannot mint points; self/unknown referrers ignored', async () => {
  const me = await newUser();
  await book(me.token, { referralPointsUsed: -100000, referredBy: me.user._id });
  const updated = await User.findById(me.user._id).lean();
  assert.equal(updated.referralPoints, 0);
  const res = await book(me.token, { referredBy: 'REEL-local-id' });
  assert.equal(res.status, 201);
  assert.equal(res.data.referredBy, undefined);
});

test('full chain: book -> trip ends -> tagged tape -> visible on the agency profile', async () => {
  const Booking = require('../src/modules/booking/booking.model');
  const { completeFinishedTrips } = require('../src/modules/booking/booking.service');
  const finish = async (id) => {
    await Booking.updateOne(
      { _id: id },
      { $set: { checkIn: new Date(Date.now() - 5 * 864e5), checkOut: new Date(Date.now() - 864e5) } }
    );
  };
  const me = await newUser();
  const booking = (await book(me.token)).data;
  // Before the trip ends: no tape, but it can still be cancelled.
  const early = await call(
    'POST',
    '/reels',
    { caption: 'x', location: 'Manali', mediaUrl: 'https://x/t.mp4', bookingId: booking._id },
    me.token
  );
  assert.equal(early.status, 409);
  await finish(booking._id);
  assert.ok((await completeFinishedTrips()) >= 1); // maintenance job marks it completed
  // After the trip: cancelling is refused, tagging works.
  assert.equal((await call('PATCH', `/bookings/${booking._id}/cancel`, null, me.token)).status, 409);
  const tape = await call(
    'POST',
    '/reels',
    { caption: 'Hampta!', location: 'Manali', mediaUrl: 'https://x/t.mp4', bookingId: booking._id },
    me.token
  );
  assert.equal(tape.status, 201);
  assert.equal(tape.data.isAffiliate, true);
  const other = await newUser();
  const b2 = (await book(other.token)).data;
  await finish(b2._id);
  await call(
    'POST',
    '/reels',
    { caption: 'Loved it', location: 'Manali', mediaUrl: 'https://x/u.mp4', bookingId: b2._id },
    other.token
  );
  const list = (await call('GET', `/reels/agency/${agency._id}`)).data;
  assert.equal(list.length, 2); // tapes from two different travellers
});

test('an upcoming trip can be cancelled; a started one cannot', async () => {
  const me = await newUser();
  const upcoming = (await book(me.token, { checkIn: '2099-01-10' })).data;
  assert.equal((await call('PATCH', `/bookings/${upcoming._id}/cancel`, null, me.token)).status, 200);
  const started = (await book(me.token, { checkIn: new Date(Date.now() - 864e5).toISOString().slice(0, 10) })).data;
  const res = await call('PATCH', `/bookings/${started._id}/cancel`, null, me.token);
  assert.equal(res.status, 409);
  assert.equal(res.data.code, 'TRIP_STARTED');
});

test('demo tool: "mark as completed" ends my trip so a tape can be tagged (dev only)', async () => {
  const me = await newUser();
  const other = await newUser();
  const booking = (await book(me.token)).data;
  assert.equal((await call('POST', `/bookings/${booking._id}/demo-complete`, null, other.token)).status, 404);
  const done = await call('POST', `/bookings/${booking._id}/demo-complete`, null, me.token);
  assert.equal(done.status, 200);
  assert.equal(done.data.booking.status, 'completed');
  const tape = await call(
    'POST',
    '/reels',
    { caption: 'demo', location: 'Manali', mediaUrl: 'https://x/d.mp4', bookingId: booking._id },
    me.token
  );
  assert.equal(tape.status, 201);
});

test('My Trips list: own bookings only, paged, with ticket fields', async () => {
  const me = await newUser();
  const other = await newUser();
  for (let i = 0; i < 3; i += 1) assert.equal((await book(me.token)).status, 201);
  await book(other.token);

  const p1 = await call('GET', '/bookings?limit=2', null, me.token);
  assert.equal(p1.status, 200);
  assert.equal(p1.data.items.length, 2);
  assert.ok(p1.data.nextCursor);
  const p2 = await call('GET', `/bookings?limit=2&before=${p1.data.nextCursor}`, null, me.token);
  assert.equal(p2.data.items.length, 1);
  assert.equal(p2.data.nextCursor, null);
  const ids = [...p1.data.items, ...p2.data.items].map((b) => b._id);
  assert.equal(new Set(ids).size, 3); // no repeats across pages, none of the other user's

  const t = p1.data.items[0];
  assert.equal(t.travellers, 2);
  assert.equal(t.paymentStatus, 'paid');
  assert.equal(t.refundStatus, null);
  assert.match(t.durationLabel, /^\dD \/ \dN$/);
  assert.ok(t.operator && typeof t.operator.verified === 'boolean');
  assert.ok(t.endDate);
  assert.equal(t.rewards?.referral, undefined);

  // Unpaged call still returns the plain list; bad cursors are refused.
  const all = await call('GET', '/bookings', null, me.token);
  assert.ok(Array.isArray(all.data) && all.data.length === 3);
  assert.equal((await call('GET', '/bookings?limit=2&before=nope', null, me.token)).status, 400);
  assert.equal((await call('GET', '/bookings?limit=2')).status, 401);
});

test('room sharing: charged the picked option’s rate; trips without options charge the listed price', async () => {
  const me = await newUser();
  const shared = new Trip({
    title: 'Manali Stay',
    agency: agency._id,
    pricePerPerson: 25000,
    duration: 4,
    gstPercent: 5,
    occupancyPricing: [
      { occupancy: 'quad', pricePerPerson: 25000 },
      { occupancy: 'single', pricePerPerson: 35000 },
    ],
  });
  await shared.save({ validateBeforeSave: false });
  const go = (extra) =>
    call('POST', '/bookings', { tripId: String(shared._id), checkIn: '2027-02-10', adults: 1, ...extra }, me.token);

  const single = await go({ occupancy: 'single' });
  assert.equal(single.status, 201);
  assert.equal(single.data.occupancy, 'single');
  assert.equal(single.data.totalAmount, 36750); // 35,000 + 5% GST
  assert.equal((await go({})).status, 400, 'must pick an offered option');
  assert.equal((await go({ occupancy: 'double' })).status, 400, 'not offered');

  // No room options set by the agency: the listed price, whatever the app sends.
  const flat = await book(me.token, { adults: 1, occupancy: 'single' });
  assert.equal(flat.status, 201);
  assert.equal(flat.data.totalAmount, 10000);
});
