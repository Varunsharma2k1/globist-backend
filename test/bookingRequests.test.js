// Booking through WhatsApp (BOOKING_MODE=whatsapp): request → "I've paid" →
// confirmed, holds, expiry, disputes, payment screenshots. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';
process.env.BOOKING_MODE = 'whatsapp';
process.env.BOOKING_MAX_OPEN_REQUESTS = '3';
// Local disk for uploads: tests must never write to the real R2 buckets.
for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_ENDPOINT', 'CDN_BASE_URL']) {
  process.env[k] = ' ';
}

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const storage = require('../src/infra/storage');
const Agency = require('../src/modules/trips/agency.model');
const Trip = require('../src/modules/trips/trip.model');
const Booking = require('../src/modules/booking/booking.model');
const requests = require('../src/modules/booking/requests.service');
const { tripFinished, completeFinishedTrips } = require('../src/modules/booking/booking.service');

const PHONE = '+919876500001';
const DAY = 24 * 3600 * 1000;
let server;
let base;
let owner;
let agency;
let trip; // open dates, no seat counts
let batchTrip; // one departure with 6 seats
const batchStart = new Date(Date.now() + 30 * DAY);

const call = async (method, p, body, token) => {
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
};
let n = 0;
const newUser = async (role) => {
  const u = (
    await call('POST', '/auth/signup', { name: `W${n}`, email: `wa${Date.now()}${n++}@t.dev`, password: 'whatsapp-test-1' })
  ).data;
  if (role) await call('PATCH', '/auth/account-type', { role }, u.token);
  return u;
};
let day = 0;
const nextDate = () => new Date(Date.now() + (40 + day++) * DAY).toISOString().slice(0, 10);
const request = (token, extra = {}) =>
  call('POST', '/bookings', { tripId: String(trip._id), checkIn: nextDate(), adults: 2, ...extra }, token);
const seatsLeft = async () => (await Trip.findById(batchTrip._id).lean()).departures[0].seatsLeft;
const putProof = (userId) => {
  const key = `payproof/${userId}/${crypto.randomBytes(12).toString('hex')}.jpg`;
  const file = storage.localPath('raw', key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'jpeg');
  return key;
};

before(async () => {
  await connectDB();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  owner = await newUser('agency');
  agency = new Agency({
    name: 'Snow Line Treks',
    location: 'Manali',
    isVerified: true,
    phone: PHONE,
    phoneVerified: true,
    owner: owner.user._id,
  });
  await agency.save({ validateBeforeSave: false });
  trip = new Trip({ name: 'Hampta Pass', agency: agency._id, pricePerPerson: 10000, duration: 5 });
  await trip.save({ validateBeforeSave: false });
  batchTrip = new Trip({
    name: 'Kheerganga',
    agency: agency._id,
    pricePerPerson: 5000,
    duration: 2,
    departures: [{ start: batchStart, end: new Date(batchStart.getTime() + 2 * DAY), seatsLeft: 6 }],
  });
  await batchTrip.save({ validateBeforeSave: false });
});
after(async () => {
  server.close();
  await disconnectDB();
});

test('a request: code, WhatsApp link to the agency, never instantly confirmed', async () => {
  const me = await newUser();
  const { status, data } = await request(me.token, { pay: true, paymentMethod: 'card' });
  assert.equal(status, 201);
  assert.equal(data.booking.status, 'requested');
  assert.match(data.booking.code, /^TT-[2-9A-HJ-NP-Z]{6}$/);
  assert.ok(new Date(data.booking.holdExpiresAt) > new Date());
  assert.ok(data.whatsappUrl.startsWith('https://wa.me/919876500001?text='));
  const text = decodeURIComponent(data.whatsappUrl.split('?text=')[1]);
  assert.match(text, /Hi Snow Line Treks, I found you on TripTape/);
  assert.match(text, new RegExp(`2 people · Ref ${data.booking.code}`));
  assert.equal(data.booking.platformFee || 0, 0); // no TripTape fee: money goes to the agency
  assert.equal(data.booking.paymentProof.attached, false);
  assert.equal(data.order, undefined); // no Razorpay order in WhatsApp mode

  const again = await call('GET', `/bookings/${data.booking._id}/whatsapp`, null, me.token);
  assert.equal(again.data.whatsappUrl, data.whatsappUrl);
  const stranger = await newUser();
  assert.equal((await call('GET', `/bookings/${data.booking._id}/whatsapp`, null, stranger.token)).status, 404);
});

test("the agency's phone never shows on public trip or agency pages", async () => {
  const t = await call('GET', `/trips/${trip._id}`);
  assert.equal(t.status, 200);
  assert.ok(!JSON.stringify(t.data).includes('9876500001'));
  const a = await call('GET', `/agencies/${agency._id}`);
  assert.ok(!JSON.stringify(a.data).includes('9876500001'));
});

test('one open request per departure; seats held; at most 3 open requests', async () => {
  const me = await newUser();
  const checkIn = batchStart.toISOString();
  const first = await call('POST', '/bookings', { tripId: String(batchTrip._id), checkIn, adults: 2 }, me.token);
  assert.equal(first.status, 201);
  assert.equal(await seatsLeft(), 4);
  const dup = await call('POST', '/bookings', { tripId: String(batchTrip._id), checkIn, adults: 2 }, me.token);
  assert.equal(dup.status, 200);
  assert.equal(dup.data.existing, true);
  assert.equal(dup.data.booking._id, first.data.booking._id);
  assert.equal(await seatsLeft(), 4); // no second hold

  assert.equal((await request(me.token)).status, 201);
  assert.equal((await request(me.token)).status, 201);
  const fourth = await request(me.token);
  assert.equal(fourth.status, 409);
  assert.equal(fourth.data.code, 'TOO_MANY_OPEN_REQUESTS');

  // Cancelling gives the seats back.
  const cancel = await call('PATCH', `/bookings/${first.data.booking._id}/cancel`, {}, me.token);
  assert.equal(cancel.status, 200);
  assert.match(cancel.data.message, /Refunds are handled directly by Snow Line Treks/);
  assert.equal(await seatsLeft(), 6);
});

test('agencies without a verified phone cannot take bookings', async () => {
  const other = new Agency({ name: 'No Phone Co', location: 'Leh', isVerified: true });
  await other.save({ validateBeforeSave: false });
  const t = new Trip({ name: 'Leh loop', agency: other._id, pricePerPerson: 9000, duration: 4 });
  await t.save({ validateBeforeSave: false });
  const me = await newUser();
  const res = await request(me.token, { tripId: String(t._id) });
  assert.equal(res.status, 409);
  assert.equal(res.data.code, 'BOOKINGS_NOT_OPEN');
});

test('unpaid requests expire: seats back, never completed, never taggable', async () => {
  const me = await newUser();
  const res = await call(
    'POST',
    '/bookings',
    { tripId: String(batchTrip._id), checkIn: batchStart.toISOString(), adults: 3 },
    me.token
  );
  assert.equal(await seatsLeft(), 3);
  await Booking.updateOne({ _id: res.data.booking._id }, { holdExpiresAt: new Date(Date.now() - 1000) });
  assert.ok((await requests.expireRequests()) >= 1);
  const b = await Booking.findById(res.data.booking._id).lean();
  assert.equal(b.status, 'expired');
  assert.equal(await seatsLeft(), 6);

  // Even with the dates in the past, only confirmed trips complete or tag.
  for (const status of ['requested', 'expired', 'disputed', 'pending', 'cancelled']) {
    assert.equal(tripFinished({ status, checkOut: new Date(Date.now() - DAY) }), false, status);
  }
  assert.equal(tripFinished({ status: 'confirmed', checkOut: new Date(Date.now() - DAY) }), true);
  await Booking.updateOne({ _id: b._id }, { checkIn: new Date(Date.now() - 5 * DAY), checkOut: new Date(Date.now() - DAY) });
  await completeFinishedTrips();
  assert.equal((await Booking.findById(b._id).lean()).status, 'expired');
  const tag = await call('POST', '/reels', { caption: 'x', bookingId: String(b._id) }, me.token);
  assert.notEqual(tag.status, 201);

  // Marking an expired request paid is refused; so is cancelling it.
  const late = await call('POST', `/bookings/${b._id}/mark-paid`, {}, me.token);
  assert.equal(late.status, 409);
  assert.equal((await call('PATCH', `/bookings/${b._id}/cancel`, {}, me.token)).status, 409);
});

test("\"I've paid\": only the booker, only once, screenshot must be theirs", async () => {
  const me = await newUser();
  const other = await newUser();
  const { data } = await request(me.token);
  const id = data.booking._id;

  assert.equal((await call('POST', `/bookings/${id}/mark-paid`, {}, other.token)).status, 404);
  // Someone else's screenshot key, or one that was never uploaded.
  const theirs = putProof(other.user._id);
  assert.equal((await call('POST', `/bookings/${id}/mark-paid`, { proofKey: theirs }, me.token)).status, 400);
  const ghost = `payproof/${me.user._id}/${'a'.repeat(24)}.jpg`;
  assert.equal((await call('POST', `/bookings/${id}/mark-paid`, { proofKey: ghost }, me.token)).status, 400);
  assert.equal((await call('POST', `/bookings/${id}/mark-paid`, { proofKey: '../../etc' }, me.token)).status, 400);

  const proofKey = putProof(me.user._id);
  const paid = await call('POST', `/bookings/${id}/mark-paid`, { proofKey }, me.token);
  assert.equal(paid.status, 200);
  assert.equal(paid.data.booking.status, 'confirmed');
  assert.equal(paid.data.booking.confirmedBy, 'traveller');
  assert.equal(paid.data.booking.paymentProof.attached, true);
  assert.ok(!JSON.stringify(paid.data).includes(proofKey)); // the key itself stays private
  // A double tap is safe: same booking back, the trip counted once.
  const twice = await call('POST', `/bookings/${id}/mark-paid`, {}, me.token);
  assert.equal(twice.status, 200);
  assert.equal(twice.data.booking.status, 'confirmed');
  const User = require('../src/modules/users/user.model');
  assert.equal((await User.findById(me.user._id).lean()).stats.trips, 1);

  // The screenshot: the booker and that agency get a signed link; nobody else.
  assert.equal((await call('GET', `/bookings/${id}/payment-proof`, null, me.token)).status, 200);
  const asAgency = await call('GET', `/agency/bookings/${id}/payment-proof`, null, owner.token);
  assert.equal(asAgency.status, 200);
  assert.match(asAgency.data.url, /sig=/);
  assert.equal((await call('GET', `/bookings/${id}/payment-proof`, null, other.token)).status, 404);
  const otherAgency = await newUser('agency');
  await new Agency({ name: 'Rival', location: 'Goa', owner: otherAgency.user._id }).save({ validateBeforeSave: false });
  assert.equal((await call('GET', `/agency/bookings/${id}/payment-proof`, null, otherAgency.token)).status, 404);

  // The agency sees it in its list with the code, never the storage key.
  const list = await call('GET', '/agency/bookings?scope=upcoming', null, owner.token);
  const row = list.data.find((r) => r._id === id);
  assert.equal(row.code, data.booking.code);
  assert.deepEqual(row.paymentProof, { attached: true });
});

test('agency disputes: reasons, cancel before the trip, disputed never tags, window closes', async () => {
  const me = await newUser();
  const a = (await request(me.token)).data.booking;
  assert.equal((await call('POST', `/agency/bookings/${a._id}/dispute`, { reason: 'meh' }, owner.token)).status, 400);
  const stranger = await newUser('agency');
  assert.equal(
    (await call('POST', `/agency/bookings/${a._id}/dispute`, { reason: 'not_paid' }, stranger.token)).status,
    404
  );
  const cancelled = await call('POST', `/agency/bookings/${a._id}/dispute`, { reason: 'cancelled' }, owner.token);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.cancelled, true);
  assert.equal((await Booking.findById(a._id).lean()).status, 'cancelled');

  // A finished, confirmed trip the agency says was never paid: under review.
  const b = (await request(me.token)).data.booking;
  await call('POST', `/bookings/${b._id}/mark-paid`, {}, me.token);
  await Booking.updateOne({ _id: b._id }, { checkIn: new Date(Date.now() - 5 * DAY), checkOut: new Date(Date.now() - DAY) });
  const d = await call('POST', `/agency/bookings/${b._id}/dispute`, { reason: 'not_my_customer' }, owner.token);
  assert.equal(d.status, 200);
  assert.equal(d.data.booking.status, 'disputed');
  const tag = await call('POST', '/reels', { caption: 'x', bookingId: String(b._id) }, me.token);
  assert.notEqual(tag.status, 201);

  // More than 7 days after the trip: too late.
  const c = (await request(me.token)).data.booking;
  await call('POST', `/bookings/${c._id}/mark-paid`, {}, me.token);
  await Booking.updateOne({ _id: c._id }, { checkIn: new Date(Date.now() - 15 * DAY), checkOut: new Date(Date.now() - 10 * DAY) });
  const late = await call('POST', `/agency/bookings/${c._id}/dispute`, { reason: 'not_paid' }, owner.token);
  assert.equal(late.status, 409);
  assert.equal(late.data.code, 'DISPUTE_CLOSED');
});

test('in-app payments are refused in WhatsApp mode', async () => {
  const me = await newUser();
  const verify = await call('POST', '/payments/verify', { orderId: 'o', paymentId: 'p', signature: 's' }, me.token);
  assert.equal(verify.status, 409);
  assert.equal((await call('POST', '/payments/mock/confirm', { bookingId: 'x' }, me.token)).status, 409);
  const cfg = await call('GET', '/payments/config');
  assert.equal(cfg.data.bookingMode, 'whatsapp');
  assert.equal(cfg.data.stays.online, false);
  assert.equal((await call('POST', `/stays/bookings/${'a'.repeat(24)}/checkout`, {}, me.token)).status, 409);
});

test('upload link for a payment screenshot: private bucket, under your own folder', async () => {
  const me = await newUser();
  const res = await call('POST', '/media/payment-proof-upload-url', { contentType: 'image/jpeg', size: 1000 }, me.token);
  assert.equal(res.status, 200);
  assert.ok(res.data.key.startsWith(`payproof/${me.user._id}/`));
  assert.equal(res.data.publicUrl, undefined);
  assert.equal((await call('POST', '/media/payment-proof-upload-url', { contentType: 'image/jpeg', size: 1000 })).status, 401);
  const big = await call('POST', '/media/payment-proof-upload-url', { contentType: 'image/jpeg', size: 9e6 }, me.token);
  assert.equal(big.status, 413);
});
