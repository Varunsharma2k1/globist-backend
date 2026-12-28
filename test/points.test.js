// Tape slots (one verified tape per person) + server-side points. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';
process.env.BOOKING_MODE = 'whatsapp';
process.env.POINTS_UNLOCK_DAYS = '7';
process.env.POINTS_MONTHLY_CAP = '2000';
process.env.POINTS_REDEEM_ENABLED = 'false';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const Agency = require('../src/modules/trips/agency.model');
const Trip = require('../src/modules/trips/trip.model');
const Booking = require('../src/modules/booking/booking.model');
const PointsEntry = require('../src/modules/points/points.model');
const points = require('../src/modules/points/points.service');
const { settleReferrals } = require('../src/modules/points/referrals');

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
      name: `P${n}`,
      email: `pt${Date.now()}${n++}@t.dev`,
      password: 'points-test-1',
    })
  ).data;
/** A finished trip (ended 2 days ago) with these people on it. */
const finishedBooking = (
  bookerId,
  { companions = [], checkedIn = [], referredBy, status = 'completed', total = 20000 } = {}
) => {
  const checkOut = new Date(Date.now() - 2 * DAY);
  return Booking.create({
    user: bookerId,
    trip: trip._id,
    agency: agency._id,
    checkIn: new Date(checkOut.getTime() - 4 * DAY),
    checkOut,
    adults: 2,
    totalAmount: total,
    status,
    referredBy,
    referralStatus: referredBy ? 'pending' : undefined,
    companions: companions.map((u) => ({ user: u, joinedAt: new Date() })),
    checkins: checkedIn.map((u) => ({ user: u, at: new Date(), passed: true })),
  });
};
const tag = (token, bookingId) =>
  call('POST', '/reels', { caption: 'trip', mediaUrl: 'https://x.test/v.mp4', bookingId: String(bookingId) }, token);
const later = (days) => new Date(Date.now() + days * DAY);

before(async () => {
  await connectDB();
  await PointsEntry.syncIndexes();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  agency = await new Agency({ name: 'Valley Co', location: 'Manali', isVerified: true }).save({
    validateBeforeSave: false,
  });
  trip = await new Trip({ name: 'Valley trek', agency: agency._id, pricePerPerson: 10000, duration: 4 }).save({
    validateBeforeSave: false,
  });
});
after(async () => {
  server.close();
  await disconnectDB();
});

test('one tape per person: booker once, companion once, strangers never', async () => {
  const me = await newUser();
  const friend = await newUser();
  const stranger = await newUser();
  const b = await finishedBooking(me.user._id, { companions: [friend.user._id], checkedIn: [me.user._id] });

  assert.equal((await tag(me.token, b._id)).status, 201);
  const again = await tag(me.token, b._id);
  assert.equal(again.status, 409);
  assert.equal(again.data.code, 'BOOKING_ALREADY_TAGGED'); // the booker can't use the companion's slot
  assert.equal((await tag(friend.token, b._id)).status, 201);
  assert.equal((await tag(friend.token, b._id)).status, 409);
  assert.equal((await tag(stranger.token, b._id)).status, 403);

  const slots = (await Booking.findById(b._id).lean()).tapeSlots;
  assert.equal(slots.length, 2);
  assert.ok(slots.every((s) => s.reel));
  // Untagged tapes are always fine.
  assert.equal(
    (await call('POST', '/reels', { caption: 'x', mediaUrl: 'https://x.test/a.mp4' }, me.token)).status,
    201
  );
});

test('two uploads at once claim a slot only once', async () => {
  const me = await newUser();
  const b = await finishedBooking(me.user._id);
  const results = await Promise.all([tag(me.token, b._id), tag(me.token, b._id), tag(me.token, b._id)]);
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(await PointsEntry.countDocuments({ booking: b._id, type: 'tape' }), 1);
});

test('tape points: pending, then available 7 days after the trip ended', async () => {
  const me = await newUser();
  const b = await finishedBooking(me.user._id, { checkedIn: [me.user._id] });
  await tag(me.token, b._id);
  const entry = await PointsEntry.findOne({ booking: b._id, user: me.user._id }).lean();
  assert.equal(entry.status, 'pending');
  assert.equal(entry.needsApproval, false);
  assert.ok(entry.points > 0);
  // Due = trip end + 7 days (trip ended 2 days ago).
  assert.ok(Math.abs(new Date(entry.unlocksAt) - later(5)) < DAY);

  await points.unlockDue(later(4));
  assert.equal((await PointsEntry.findById(entry._id).lean()).status, 'pending');
  await points.unlockDue(later(6));
  assert.equal((await PointsEntry.findById(entry._id).lean()).status, 'available');

  const me2 = await call('GET', '/points', null, me.token);
  assert.equal(me2.data.available, entry.points);
  assert.equal(me2.data.items[0].type, 'tape');
  assert.equal(me2.data.redeemEnabled, false);
});

test('no check-in: waits for an admin; disputed: nothing moves', async () => {
  const me = await newUser();
  const b = await finishedBooking(me.user._id); // nobody checked in
  await tag(me.token, b._id);
  const entry = await PointsEntry.findOne({ booking: b._id }).lean();
  assert.equal(entry.needsApproval, true);
  await points.unlockDue(later(30));
  assert.equal((await PointsEntry.findById(entry._id).lean()).status, 'pending');

  const other = await newUser();
  const d = await finishedBooking(other.user._id, { checkedIn: [other.user._id] });
  await tag(other.token, d._id);
  await Booking.updateOne({ _id: d._id }, { status: 'disputed' });
  await points.unlockDue(later(30));
  assert.equal((await PointsEntry.findOne({ booking: d._id }).lean()).status, 'pending');
  // The dispute ends in a cancel: those points never count.
  await Booking.updateOne({ _id: d._id }, { status: 'cancelled' });
  await points.unlockDue(later(30));
  assert.equal((await PointsEntry.findOne({ booking: d._id }).lean()).status, 'void');
});

test('referrals: awarded once the trip completes; never to yourself or someone on the booking', async () => {
  const creator = await newUser();
  const booker = await newUser();
  const b = await finishedBooking(booker.user._id, { referredBy: creator.user._id, checkedIn: [booker.user._id] });
  await settleReferrals();
  await settleReferrals(); // safe to repeat
  const refs = await PointsEntry.find({ booking: b._id, type: 'referral' }).lean();
  assert.equal(refs.length, 1);
  assert.equal(String(refs[0].user), String(creator.user._id));
  assert.equal(refs[0].needsApproval, false);
  assert.equal((await Booking.findById(b._id).lean()).referralStatus, 'awarded');

  // The "referrer" is a companion on the same booking: blocked.
  const friend = await newUser();
  const c = await finishedBooking(booker.user._id, { companions: [friend.user._id], referredBy: friend.user._id });
  await settleReferrals();
  assert.equal(await PointsEntry.countDocuments({ booking: c._id, type: 'referral' }), 0);
  assert.equal((await Booking.findById(c._id).lean()).referralStatus, 'blocked');

  // Not completed yet (still requested/confirmed): nothing.
  const d = await finishedBooking(booker.user._id, { referredBy: creator.user._id, status: 'confirmed' });
  await settleReferrals();
  assert.equal(await PointsEntry.countDocuments({ booking: d._id, type: 'referral' }), 0);
  // Booker didn't check in: the referral waits for approval.
  const e = await finishedBooking(booker.user._id, { referredBy: creator.user._id });
  await settleReferrals();
  assert.equal((await PointsEntry.findOne({ booking: e._id, type: 'referral' }).lean()).needsApproval, true);
});

test('monthly cap: points beyond it are recorded as void', async () => {
  const me = await newUser();
  await PointsEntry.create({ user: me.user._id, type: 'tape', points: 1990, status: 'available' });
  const b = await finishedBooking(me.user._id, { checkedIn: [me.user._id] });
  await tag(me.token, b._id);
  const entry = await PointsEntry.findOne({ booking: b._id }).lean();
  assert.equal(entry.status, 'void');
  assert.equal(entry.reason, 'cap');
});

test('deleting a tape before it unlocks voids its points; redeeming is off for launch', async () => {
  const me = await newUser();
  const b = await finishedBooking(me.user._id, { checkedIn: [me.user._id] });
  const reel = (await tag(me.token, b._id)).data;
  assert.equal((await call('DELETE', `/reels/${reel._id}`, null, me.token)).status, 200);
  assert.equal((await PointsEntry.findOne({ booking: b._id }).lean()).status, 'void');
  // And the slot stays used: delete + post again can't earn twice.
  assert.equal((await tag(me.token, b._id)).status, 409);

  const r = await call('POST', '/points/redeem', { points: 10, bookingId: String(b._id) }, me.token);
  assert.equal(r.status, 403);
  assert.equal(r.data.code, 'REDEEM_OFF');
  assert.equal((await call('GET', '/points')).status, 401);
});
