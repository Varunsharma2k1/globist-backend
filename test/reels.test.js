// Agency tagging can only come from the poster's own booking. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const Booking = require('../src/modules/booking/booking.model');
const Reel = require('../src/modules/reels/reel.model');

let server;
let base;
before(async () => {
  await connectDB();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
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
async function newUser() {
  const { data } = await call('POST', '/auth/signup', {
    name: 'R',
    email: `r${Date.now()}${n++}@t.dev`,
    password: 'reel-tester-1',
  });
  return data;
}
const oid = () => new mongoose.Types.ObjectId();
// Trips are taggable only after they end, so test bookings default to a past trip.
async function bookingFor(userId, agency, status = 'confirmed', checkOut = new Date(Date.now() - 86400000)) {
  const doc = new Booking({
    user: userId,
    trip: oid(),
    agency,
    status,
    checkIn: new Date(Date.now() - 5 * 86400000),
    checkOut,
    startDate: new Date(),
    travelersCount: 1,
    totalPrice: 1000,
  });
  await doc.save({ validateBeforeSave: false });
  return doc;
}
const post = (token, extra = {}) =>
  call('POST', '/reels', { caption: 'hi', location: 'Goa', mediaUrl: 'https://x/y.mp4', ...extra }, token);

test('plain posts can never claim an agency', async () => {
  const me = await newUser();
  const { status, data } = await post(me.token, { agencyId: String(oid()), isAffiliate: true });
  assert.equal(status, 201);
  assert.equal(data.agency, undefined);
  assert.equal(data.isAffiliate, false);
});

test('tagging uses the agency from your own booking, not from the request', async () => {
  const me = await newUser();
  const realAgency = oid();
  const booking = await bookingFor(me.user._id, realAgency);
  const { status, data } = await post(me.token, { bookingId: String(booking._id), agencyId: String(oid()) });
  assert.equal(status, 201);
  const saved = await Reel.findById(data._id).lean();
  assert.equal(String(saved.agency), String(realAgency));
  assert.equal(data.isAffiliate, true);
  // One tagged tape per trip.
  const again = await post(me.token, { bookingId: String(booking._id) });
  assert.equal(again.status, 409);
});

test("someone else's or cancelled booking cannot be used", async () => {
  const me = await newUser();
  const other = await newUser();
  const theirs = await bookingFor(other.user._id, oid());
  assert.equal((await post(me.token, { bookingId: String(theirs._id) })).status, 403);
  const cancelled = await bookingFor(me.user._id, oid(), 'cancelled');
  assert.equal((await post(me.token, { bookingId: String(cancelled._id) })).status, 409);
  assert.equal((await post(me.token, { bookingId: { $ne: null } })).status, 400); // injection attempt rejected
});

test("agency profile lists only that agency's tagged tapes", async () => {
  const me = await newUser();
  const agency = oid();
  await post(me.token, { bookingId: String((await bookingFor(me.user._id, agency))._id) });
  await post(me.token, { agencyId: String(agency) }); // fake tag, ignored
  const { data } = await call('GET', `/reels/agency/${agency}`);
  assert.equal(data.length, 1);
  assert.equal(data[0].isAffiliate, true);
});

test('live map stats: playable tapes and distinct locations', async () => {
  const { cache } = require('../src/infra/redis');
  await cache.del('reels:stats:v1');
  const statsBefore = (await call('GET', '/reels/stats')).data;
  const me = await newUser();
  await post(me.token, { location: 'Manali' });
  await post(me.token, { location: '  manali ' }); // same spot
  await post(me.token, { location: 'Zanskar Valley' });
  await cache.del('reels:stats:v1');
  const statsAfter = (await call('GET', '/reels/stats')).data;
  assert.equal(statsAfter.tapes - statsBefore.tapes, 3);
  assert.ok(statsAfter.spots - statsBefore.spots <= 2);
  assert.ok(statsAfter.spots >= 2);
});

test('a trip that has not ended yet cannot be tagged (protects against cancel-after-posting)', async () => {
  const me = await newUser();
  const upcoming = await bookingFor(me.user._id, oid(), 'confirmed', new Date(Date.now() + 7 * 86400000));
  const res = await post(me.token, { bookingId: String(upcoming._id) });
  assert.equal(res.status, 409);
  assert.equal(res.data.code, 'TRIP_NOT_FINISHED');
});

test('"Sound off" tapes: saved as muted, and the transcoder drops the audio', async () => {
  const me = await newUser();
  const silent = await post(me.token, { muted: true });
  assert.equal(silent.status, 201);
  assert.equal(silent.data.muted, true);
  assert.equal((await post(me.token)).data.muted, false); // default: with sound
  assert.equal((await post(me.token, { muted: 'yes' })).data.muted, false); // only a real true counts

  const { audioArgs } = require('../src/modules/media/transcode.job')._internal;
  assert.deepEqual(audioArgs(true), ['-an']); // no audio track at all
  assert.ok(audioArgs(false).includes('aac'));
});

// Hostels & stays: a tape is tagged from a stay booking with the same rules as a trip.
const { StayBooking } = require('../src/modules/stays/stay.models');
const istDay = (offset) => new Date(Date.now() + 5.5 * 3600000 + offset * 86400000).toISOString().slice(0, 10);
async function stayBookingFor(userId, agency, { status = 'confirmed', checkOut = istDay(-1), stay = oid() } = {}) {
  const doc = new StayBooking({
    user: userId,
    stay,
    agency,
    room: oid(),
    units: 1,
    guests: 1,
    checkIn: istDay(-3),
    checkOut,
    nights: 2,
    baseAmount: 1600,
    status,
  });
  await doc.save({ validateBeforeSave: false });
  return doc;
}

test('stay tapes: tagged from your own finished stay, once; agency and stay come from the booking', async () => {
  const me = await newUser();
  const agency = oid();
  const stay = oid();
  const booking = await stayBookingFor(me.user._id, agency, { stay });
  const { status, data } = await post(me.token, { stayBookingId: String(booking._id), agencyId: String(oid()) });
  assert.equal(status, 201);
  assert.equal(data.isAffiliate, true);
  const saved = await Reel.findById(data._id).lean();
  assert.equal(String(saved.agency), String(agency));
  assert.equal(String(saved.stay), String(stay));
  assert.equal(String(saved.stayBooking), String(booking._id));
  assert.equal((await post(me.token, { stayBookingId: String(booking._id) })).status, 409); // one per stay

  // Shows on the stay's page and on the host's page.
  const onStay = (await call('GET', `/reels/stay/${stay}`)).data;
  assert.equal(onStay.length, 1);
  assert.equal(onStay[0].stayBooking, undefined); // whose booking it was is never public
  assert.equal((await call('GET', `/reels/agency/${agency}`)).data.length, 1);
  // My stays knows it's done and what it earned.
  const mine = await call('GET', `/stays/bookings/${booking._id}`, null, me.token);
  assert.equal(mine.status, 200);
  assert.equal(mine.data.tape.posted, true);
  assert.equal(mine.data.tape.open, true);
  assert.ok(mine.data.tape.reward >= 0);
  assert.equal(mine.data.rewards, undefined);
});

test("stay tapes: not someone else's, not cancelled, not before checkout, not with a trip too", async () => {
  const me = await newUser();
  const other = await newUser();
  const theirs = await stayBookingFor(other.user._id, oid());
  assert.equal((await post(me.token, { stayBookingId: String(theirs._id) })).status, 403);
  const cancelled = await stayBookingFor(me.user._id, oid(), { status: 'cancelled' });
  assert.equal((await post(me.token, { stayBookingId: String(cancelled._id) })).status, 409);
  const upcoming = await stayBookingFor(me.user._id, oid(), { checkOut: istDay(3) });
  const early = await post(me.token, { stayBookingId: String(upcoming._id) });
  assert.equal(early.status, 409);
  assert.equal(early.data.code, 'TRIP_NOT_FINISHED');
  const today = await stayBookingFor(me.user._id, oid(), { checkOut: istDay(0) }); // checkout day: allowed
  assert.equal((await post(me.token, { stayBookingId: String(today._id) })).status, 201);
  const trip = await bookingFor(me.user._id, oid());
  const finished = await stayBookingFor(me.user._id, oid());
  const both = await post(me.token, { bookingId: String(trip._id), stayBookingId: String(finished._id) });
  assert.equal(both.status, 400);
  assert.equal((await post(me.token, { stayBookingId: { $ne: null } })).status, 400); // injection attempt rejected
});

test('stays whose checkout day has come are marked completed by the maintenance job', async () => {
  const me = await newUser();
  const past = await stayBookingFor(me.user._id, oid());
  const future = await stayBookingFor(me.user._id, oid(), { checkOut: istDay(4) });
  await require('../src/modules/stays/stays.public').completeFinished();
  assert.equal((await StayBooking.findById(past._id).lean()).status, 'completed');
  assert.equal((await StayBooking.findById(future._id).lean()).status, 'confirmed');
});

test('delete my tape: owner only; gone from DB, likes, comments, feed and storage; the booking stays used', async () => {
  const storage = require('../src/infra/storage');
  const Like = require('../src/modules/reels/like.model');
  const Comment = require('../src/modules/reels/comment.model');
  const me = await newUser();
  const other = await newUser();
  const booking = await bookingFor(me.user._id, oid());
  const { data: reel } = await post(me.token, { bookingId: String(booking._id) });
  // Files as the upload pipeline leaves them: processed copies + the original upload.
  const rawKey = `reels/${me.user._id}/orig-${reel._id}.mp4`;
  await Reel.updateOne({ _id: reel._id }, { rawKey });
  await storage.putObject({ key: `reels/${reel._id}/abc/1080p.mp4`, body: 'v', bucket: 'media' });
  await storage.putObject({ key: `reels/${reel._id}/abc/thumb.jpg`, body: 't', bucket: 'media' });
  await storage.putObject({ key: rawKey, body: 'r', bucket: 'raw' });
  await call('PUT', `/reels/${reel._id}/like`, null, other.token);
  await call('POST', `/reels/${reel._id}/comments`, { text: 'Lovely!' }, other.token);
  assert.ok(await Like.exists({ reel: reel._id }));
  assert.ok(await Comment.exists({ reel: reel._id }));

  // Not yours: same answer as a missing tape, and nothing is touched.
  assert.equal((await call('DELETE', `/reels/${reel._id}`, null, other.token)).status, 404);
  assert.equal((await call('DELETE', `/reels/${reel._id}`)).status, 401);
  assert.ok(await Reel.exists({ _id: reel._id }));

  const res = await call('DELETE', `/reels/${reel._id}`, null, me.token);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(await Reel.exists({ _id: reel._id }), null);
  assert.equal(await Like.exists({ reel: reel._id }), null);
  assert.equal(await Comment.exists({ reel: reel._id }), null);
  assert.deepEqual(await storage.listKeys({ prefix: `reels/${reel._id}/`, bucket: 'media' }), []);
  assert.equal(await storage.exists({ key: rawKey, bucket: 'raw' }), false);
  assert.equal((await call('GET', `/reels/${reel._id}`)).status, 404);
  assert.equal((await call('DELETE', `/reels/${reel._id}`, null, me.token)).status, 404, 'already gone');

  // The trip's tag (and its reward) was used once: a new tape can't be tagged to it again.
  const again = await post(me.token, { bookingId: String(booking._id) });
  assert.equal(again.status, 409);
  assert.equal(again.data.code, 'BOOKING_ALREADY_TAGGED');
  assert.equal((await post(me.token)).status, 201, 'plain posts still fine');
});
