// Trip ratings: only the traveller, only after the trip, one per booking; agency score is real. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const Agency = require('../src/modules/trips/agency.model');
const Trip = require('../src/modules/trips/trip.model');
const Booking = require('../src/modules/booking/booking.model');

let server;
let base;
let agency;
let trip;
before(async () => {
  await connectDB();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  agency = await Agency.create({ name: 'Star Treks', location: 'Leh', rating: 4.9, reviewCount: 300 }); // fake seed numbers
  trip = await Trip.create({ name: 'Markha Valley', agency: agency._id, pricePerPerson: 9000, duration: 4 });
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
  (
    await call('POST', '/auth/signup', {
      name: `R ${n}`,
      email: `rt${Date.now()}${n++}@t.dev`,
      password: 'rating-test-1',
    })
  ).data;
const book = (user, status, checkOut) =>
  Booking.create({
    user: user.user._id,
    trip: trip._id,
    agency: agency._id,
    checkIn: new Date(checkOut.getTime() - 4 * 864e5),
    checkOut,
    totalAmount: 9000,
    status,
  });

test('rating rules and real agency score', async () => {
  const a = await newUser();
  const b = await newUser();
  const past = new Date(Date.now() - 864e5);
  const future = new Date(Date.now() + 10 * 864e5);
  const done = await book(a, 'completed', past);
  const upcoming = await book(a, 'confirmed', future);
  const bDone = await book(b, 'completed', past);

  assert.equal((await call('PUT', `/reviews/booking/${done._id}`, { stars: 5 })).status, 401);
  assert.equal((await call('PUT', `/reviews/booking/${upcoming._id}`, { stars: 5 }, a.token)).status, 409);
  assert.equal((await call('PUT', `/reviews/booking/${bDone._id}`, { stars: 1 }, a.token)).status, 404); // not yours
  assert.equal((await call('PUT', `/reviews/booking/${done._id}`, { stars: 6 }, a.token)).status, 400);

  assert.equal((await call('GET', '/reviews/pending', null, a.token)).data.length, 1);
  const r1 = await call('PUT', `/reviews/booking/${done._id}`, { stars: 4, text: 'Great guides' }, a.token);
  assert.equal(r1.status, 200);
  assert.deepEqual(r1.data.agency, { rating: 4, reviewCount: 1 }); // fake 4.9 (300) replaced
  assert.equal((await call('GET', '/reviews/pending', null, a.token)).data.length, 0);

  // Editing doesn't add a second rating.
  await call('PUT', `/reviews/booking/${done._id}`, { stars: 5, text: 'Even better on reflection' }, a.token);
  await call('PUT', `/reviews/booking/${bDone._id}`, { stars: 2 }, b.token);
  const page = (await call('GET', `/reviews/agency/${agency._id}/ratings`)).data;
  assert.equal(page.count, 2);
  assert.equal(page.average, 3.5);
  assert.deepEqual(page.breakdown, { 1: 0, 2: 1, 3: 0, 4: 0, 5: 1 });
  assert.equal(page.ratings[0].user.email, undefined);
  assert.deepEqual((await call('GET', '/reviews/mine', null, a.token)).data, {
    [String(done._id)]: { stars: 5, text: 'Even better on reflection' },
  });
});

test('trip-end nudge: sent once, skips rated and old trips', async () => {
  const { nudgeFinishedTrips } = require('../src/modules/reviews/ratings.service');
  const Notification = require('../src/modules/notifications/notification.model');
  const c = await newUser();
  const justDone = await book(c, 'completed', new Date(Date.now() - 864e5));
  const ratedDone = await book(c, 'completed', new Date(Date.now() - 864e5));
  const ancient = await book(c, 'completed', new Date(Date.now() - 60 * 864e5));
  const upcoming = await book(c, 'confirmed', new Date(Date.now() + 5 * 864e5));
  assert.equal((await call('PUT', `/reviews/booking/${ratedDone._id}`, { stars: 5 }, c.token)).status, 200);

  await nudgeFinishedTrips();
  await nudgeFinishedTrips(); // second run must not repeat it
  const notes = await Notification.find({ user: c.user._id, type: 'rate_trip' }).lean();
  assert.equal(notes.length, 1);
  assert.equal(String(notes[0].booking), String(justDone._id));
  assert.equal(notes[0].text, 'Markha Valley with Star Treks');
  for (const b of [ancient, upcoming]) assert.ok(!(await Booking.findById(b._id)).rateNudgedAt);

  // The Inbox gets the trip and agency names to open the rating sheet.
  const inbox = await call('GET', '/notifications', null, c.token);
  const row = (inbox.data.notifications || inbox.data).find((x) => x.type === 'rate_trip');
  assert.equal(row.booking.trip.name, 'Markha Valley');
  assert.equal(row.booking.agency.name, 'Star Treks');
});

test('after tagging a tape, the trip must be rated (required list)', async () => {
  const Reel = require('../src/modules/reels/reel.model');
  const d = await newUser();
  const done = await book(d, 'completed', new Date(Date.now() - 864e5));
  assert.deepEqual((await call('GET', '/reviews/required', null, d.token)).data, []);
  await Reel.create({ user: d.user._id, booking: done._id, agency: agency._id, caption: 'x', status: 'ready' });
  const need = (await call('GET', '/reviews/required', null, d.token)).data;
  assert.equal(need.length, 1);
  assert.equal(need[0].tripName, 'Markha Valley');
  await call('PUT', `/reviews/booking/${done._id}`, { stars: 5, text: 'Loved every day of it' }, d.token);
  assert.deepEqual((await call('GET', '/reviews/required', null, d.token)).data, []);
});
