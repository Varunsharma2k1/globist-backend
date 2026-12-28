// Stays booked through WhatsApp: request, "I've paid", expiry, host disputes,
// check-in, one tagged tape, points. Run: npm test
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
for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_ENDPOINT', 'CDN_BASE_URL']) {
  process.env[k] = ' ';
}

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const storage = require('../src/infra/storage');
const places = require('../src/modules/places/places.service');
const Agency = require('../src/modules/trips/agency.model');
const { Stay, StayBooking, StayNight } = require('../src/modules/stays/stay.models');
const PointsEntry = require('../src/modules/points/points.model');
const stayRequests = require('../src/modules/stays/stays.requests');

const MANALI = { lat: 32.24, lng: 77.19 };
let server;
let base;
let owner;
let host;
let stay;
let n = 0;

const call = async (method, p, body, token) => {
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
};
const newUser = async (role) => {
  const u = (
    await call('POST', '/auth/signup', {
      name: `S${n}`,
      email: `sr${Date.now()}${n++}@t.dev`,
      password: 'stay-req-test-1',
    })
  ).data;
  if (role) await call('PATCH', '/auth/account-type', { role }, u.token);
  return u;
};
const day = (offset) => new Date(Date.now() + 5.5 * 3600000 + offset * 86400000).toISOString().slice(0, 10);
let d = 10;
const book = (token, extra = {}) => {
  d += 3;
  return call(
    'POST',
    `/stays/${stay._id}/book`,
    { roomId: String(stay.rooms[0]._id), checkIn: day(d), checkOut: day(d + 2), units: 1, ...extra },
    token
  );
};
const freeBeds = async (date) => {
  const night = await StayNight.findOne({ stay: stay._id, room: stay.rooms[0]._id, date }).lean();
  return stay.rooms[0].units - (night?.booked || 0);
};
const putProof = (userId) => {
  const key = `payproof/${userId}/${crypto.randomBytes(12).toString('hex')}.jpg`;
  const file = storage.localPath('raw', key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'jpeg');
  return key;
};

before(async () => {
  places.coordsOf = async (name) => (/manali/i.test(name) ? MANALI : null);
  await connectDB();
  await Promise.all([StayBooking.syncIndexes(), PointsEntry.syncIndexes()]);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  owner = await newUser('agency');
  host = await new Agency({
    name: 'Old Manali Hostel',
    location: 'Manali',
    isVerified: true,
    phone: '+919811100001',
    phoneVerified: true,
    owner: owner.user._id,
    kinds: ['stays'],
  }).save({ validateBeforeSave: false });
  stay = await Stay.create({
    agency: host._id,
    name: 'Old Manali Hostel',
    location: 'Old Manali, Himachal Pradesh',
    photos: ['https://x.dev/a.jpg'],
    rooms: [{ name: 'Dorm', kind: 'dorm', sleeps: 1, units: 4, pricePerNight: 600 }],
    startingPrice: 600,
    status: 'live',
  });
});
after(async () => {
  server.close();
  await disconnectDB();
});

test('a stay request: code, WhatsApp link, beds held, never confirmed straight away', async () => {
  const me = await newUser();
  const res = await book(me.token);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  assert.equal(res.data.status, 'requested');
  assert.match(res.data.code, /^TT-[2-9A-HJ-NP-Z]{6}$/);
  assert.ok(res.data.whatsappUrl.startsWith('https://wa.me/919811100001?text='));
  assert.match(decodeURIComponent(res.data.whatsappUrl), /Old Manali Hostel · .* · 1 guest · Dorm · Ref TT-/);
  assert.equal(res.data.checkout, undefined); // no payment step
  assert.equal(await freeBeds(res.data.checkIn), 3);
  // Same stay + day again: the same request back, no second hold.
  const again = await call(
    'POST',
    `/stays/${stay._id}/book`,
    { roomId: String(stay.rooms[0]._id), checkIn: res.data.checkIn, checkOut: res.data.checkOut, units: 1 },
    me.token
  );
  assert.equal(again.data._id, res.data._id);
  assert.equal(again.data.existing, true);
  assert.equal(await freeBeds(res.data.checkIn), 3);
  // The host's phone never shows on the public stay page.
  const page = await call('GET', `/stays/${stay._id}`);
  assert.ok(!JSON.stringify(page.data).includes('9811100001'));
});

test('"I\'ve paid" (booker only, screenshot theirs), host sees it; expiry and cancel free beds', async () => {
  const me = await newUser();
  const other = await newUser();
  const r = (await book(me.token)).data;
  assert.equal((await call('POST', `/stays/bookings/${r._id}/mark-paid`, {}, other.token)).status, 404);
  assert.equal(
    (await call('POST', `/stays/bookings/${r._id}/mark-paid`, { proofKey: putProof(other.user._id) }, me.token)).status,
    400
  );
  const paid = await call('POST', `/stays/bookings/${r._id}/mark-paid`, { proofKey: putProof(me.user._id) }, me.token);
  assert.equal(paid.data.booking.status, 'confirmed');
  assert.deepEqual(paid.data.booking.paymentProof, { attached: true });
  assert.equal((await call('GET', `/agency/stays/bookings/${r._id}/payment-proof`, null, owner.token)).status, 200);
  assert.equal((await call('GET', `/stays/bookings/${r._id}/payment-proof`, null, other.token)).status, 404);
  const listed = await call('GET', '/agency/stays/bookings/list?scope=upcoming', null, owner.token);
  assert.deepEqual(listed.data.find((x) => x._id === r._id).paymentProof, { attached: true });

  // Unpaid: expires, beds back.
  const late = (await book(me.token)).data;
  assert.equal(await freeBeds(late.checkIn), 3);
  await StayBooking.updateOne({ _id: late._id }, { holdExpiresAt: new Date(Date.now() - 1000) });
  await stayRequests.expireRequests();
  assert.equal((await StayBooking.findById(late._id).lean()).status, 'expired');
  assert.equal(await freeBeds(late.checkIn), 4);
  assert.equal((await call('POST', `/stays/bookings/${late._id}/mark-paid`, {}, me.token)).status, 409);

  // Cancel a request: beds back, no refund maths.
  const c = (await book(me.token)).data;
  const cancel = await call('POST', `/stays/bookings/${c._id}/cancel`, {}, me.token);
  assert.equal(cancel.status, 200, JSON.stringify(cancel.data));
  assert.equal(cancel.data.status, 'cancelled');
  assert.match(cancel.data.message, /handled directly by the host/);
  assert.equal(await freeBeds(c.checkIn), 4);
});

test('host dispute: cancel before the stay, otherwise under review; closes 7 days after checkout', async () => {
  const me = await newUser();
  const a = (await book(me.token)).data;
  const cancelled = await call('POST', `/agency/stays/bookings/${a._id}/dispute`, { reason: 'cancelled' }, owner.token);
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
  assert.equal(cancelled.data.cancelled, true);

  const b = (await book(me.token)).data;
  await call('POST', `/stays/bookings/${b._id}/mark-paid`, {}, me.token);
  const disputed = await call('POST', `/agency/stays/bookings/${b._id}/dispute`, { reason: 'not_paid' }, owner.token);
  assert.equal(disputed.data.booking.status, 'disputed');

  const c = (await book(me.token)).data;
  await StayBooking.updateOne({ _id: c._id }, { status: 'completed', checkIn: day(-14), checkOut: day(-10) });
  const closed = await call('POST', `/agency/stays/bookings/${c._id}/dispute`, { reason: 'not_paid' }, owner.token);
  assert.equal(closed.data.code, 'DISPUTE_CLOSED');
  const rival = await newUser('agency');
  assert.equal(
    (await call('POST', `/agency/stays/bookings/${b._id}/dispute`, { reason: 'not_paid' }, rival.token)).status,
    404
  );
});

test('check-in on arrival, then one tagged tape with pending points (no check-in = approval)', async () => {
  const me = await newUser();
  const r = (await book(me.token)).data;
  await call('POST', `/stays/bookings/${r._id}/mark-paid`, {}, me.token);
  assert.equal((await call('POST', `/stays/bookings/${r._id}/check-in`, MANALI, me.token)).data.code, 'TOO_EARLY');
  await StayBooking.updateOne({ _id: r._id }, { checkIn: day(0), checkOut: day(1) });
  const ci = await call('POST', `/stays/bookings/${r._id}/check-in`, { lat: 32.245, lng: 77.188 }, me.token);
  assert.equal(ci.data.checkin.passed, true);

  // The stay ends; tag it (twice at once: only one wins).
  await StayBooking.updateOne({ _id: r._id }, { status: 'completed', checkIn: day(-3), checkOut: day(-1) });
  const post = () =>
    call(
      'POST',
      '/reels',
      { caption: 'stay', mediaUrl: 'https://x.test/v.mp4', stayBookingId: String(r._id) },
      me.token
    );
  const results = await Promise.all([post(), post()]);
  assert.equal(results.filter((x) => x.status === 201).length, 1);
  const pts = await PointsEntry.find({ stayBooking: r._id }).lean();
  assert.equal(pts.length, 1);
  assert.equal(pts[0].needsApproval, false);
  assert.equal(pts[0].status, 'pending');

  // A stay nobody checked in to: points wait for an admin.
  const r2 = (await book(me.token)).data;
  await call('POST', `/stays/bookings/${r2._id}/mark-paid`, {}, me.token);
  await StayBooking.updateOne({ _id: r2._id }, { status: 'completed', checkIn: day(-5), checkOut: day(-4) });
  const tag2 = await call(
    'POST',
    '/reels',
    { caption: 's', mediaUrl: 'https://x.test/w.mp4', stayBookingId: String(r2._id) },
    me.token
  );
  assert.equal(tag2.status, 201);
  assert.equal((await PointsEntry.findOne({ stayBooking: r2._id }).lean()).needsApproval, true);
});

test("requests can't be tagged; open-request cap counts trips and stays", async () => {
  const me = await newUser();
  const r = (await book(me.token)).data;
  await StayBooking.updateOne({ _id: r._id }, { checkIn: day(-3), checkOut: day(-1) }); // dates passed, still unpaid
  const tag = await call(
    'POST',
    '/reels',
    { caption: 'x', mediaUrl: 'https://x.test/y.mp4', stayBookingId: String(r._id) },
    me.token
  );
  assert.equal(tag.status, 409);
  await book(me.token);
  await book(me.token);
  const fourth = await book(me.token);
  assert.equal(fourth.status, 409);
  assert.equal(fourth.data.code, 'TOO_MANY_OPEN_REQUESTS');
});
