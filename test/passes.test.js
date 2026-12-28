// Shared passes: invite link, join (seat cap), privacy, leave/remove. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.BOOKING_MODE = 'razorpay'; // the in-app flow; WhatsApp mode: bookingRequests.test.js
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const Agency = require('../src/modules/trips/agency.model');
const Trip = require('../src/modules/trips/trip.model');
const Booking = require('../src/modules/booking/booking.model');

let server;
let base;
let trip;
before(async () => {
  await connectDB();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
  const agency = new Agency({ name: 'Pass Treks', location: 'Manali', isVerified: true });
  await agency.save({ validateBeforeSave: false });
  trip = new Trip({ name: 'Kheerganga', agency: agency._id, pricePerPerson: 5000, duration: 3 });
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
const newUser = async (name = 'Riya Sharma') =>
  (
    await call('POST', '/api/auth/signup', {
      name,
      email: `pass${Date.now()}${n++}@t.dev`,
      password: 'passes-test-pass-1',
    })
  ).data;
const book = (token, adults) =>
  call('POST', '/api/bookings', { tripId: String(trip._id), checkIn: '2027-03-10', adults }, token);

test('share a pass: link, preview, join up to the seat cap, privacy', async () => {
  const owner = await newUser('Riya Sharma');
  const a = await newUser('Kabir Mehta');
  const b = await newUser('Zoya Khan');
  const stranger = await newUser();
  const booking = (await book(owner.token, 2)).data; // 2 seats: owner + 1

  // Only the booker can make a link.
  assert.equal((await call('POST', `/api/passes/${booking._id}/invite`, null, stranger.token)).status, 404);
  const inv = await call('POST', `/api/passes/${booking._id}/invite`, null, owner.token);
  assert.equal(inv.status, 200);
  assert.match(inv.data.appUrl, /^triptape:\/\/passes\/join\/[A-Za-z0-9_-]{32}$/);
  assert.equal(inv.data.seatsLeft, 1);
  const stored = await Booking.findById(booking._id).lean();
  assert.notEqual(stored.passInvite.tokenHash, inv.data.token, 'only the hash is stored');

  const prev = await call('GET', `/api/passes/invites/${inv.data.token}`);
  assert.equal(prev.data.tripTitle, 'Kheerganga');
  assert.equal(prev.data.owner.name, 'Riya', 'first name only');
  assert.equal(prev.data.totalAmount, undefined, 'no price in the preview');
  assert.equal((await call('GET', '/api/passes/invites/nope')).status, 404);

  assert.equal((await call('POST', '/api/passes/join', { token: inv.data.token }, owner.token)).status, 400);
  const j = await call('POST', '/api/passes/join', { token: inv.data.token }, a.token);
  assert.equal(j.status, 200);
  assert.equal(j.data.joined, true);
  const again = await call('POST', '/api/passes/join', { token: inv.data.token }, a.token);
  assert.equal(again.data.joined, false, 'joining twice is a no-op');
  assert.equal((await call('POST', '/api/passes/join', { token: inv.data.token }, b.token)).status, 409, 'full');

  // Co-traveller sees it, price-free; owner's list shows who joined.
  const mine = await call('GET', '/api/passes/shared', null, a.token);
  assert.equal(mine.data.items.length, 1);
  const pass = mine.data.items[0];
  assert.equal(pass.role, 'companion');
  assert.equal(pass.owner.name, 'Riya');
  assert.equal(pass.totalAmount, undefined);
  assert.equal(pass.payment, undefined);
  const own = await call('GET', '/api/bookings?limit=5', null, owner.token);
  const row = own.data.items.find((x) => x._id === booking._id);
  assert.deepEqual(
    row.companions.map((c) => c.name),
    ['Kabir']
  );
  assert.equal(row.passInvite, undefined, 'token hash never leaves the server');

  // Strangers can't remove; the co-traveller can leave.
  const del = `/api/passes/${booking._id}/companions/${a.user._id}`;
  assert.equal((await call('DELETE', del, null, stranger.token)).status, 404);
  assert.equal((await call('DELETE', del, null, a.token)).status, 200);
  assert.equal((await call('GET', '/api/passes/shared', null, a.token)).data.items.length, 0);
});

test('solo, cancelled and old links are refused', async () => {
  const owner = await newUser();
  const solo = (await book(owner.token, 1)).data;
  assert.equal((await call('POST', `/api/passes/${solo._id}/invite`, null, owner.token)).status, 409);

  const group = (await book(owner.token, 3)).data;
  const first = (await call('POST', `/api/passes/${group._id}/invite`, null, owner.token)).data;
  const second = (await call('POST', `/api/passes/${group._id}/invite`, null, owner.token)).data;
  assert.equal((await call('GET', `/api/passes/invites/${first.token}`)).status, 404, 'new link replaces old');
  assert.equal((await call('GET', `/api/passes/invites/${second.token}`)).status, 200);

  await Booking.updateOne({ _id: group._id }, { $set: { status: 'cancelled' } });
  assert.equal((await call('GET', `/api/passes/invites/${second.token}`)).status, 410);

  const page = await fetch(`${base}/p/${second.token}`);
  assert.equal(page.status, 410);
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
});
