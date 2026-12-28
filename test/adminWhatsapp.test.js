// Admin: disputed WhatsApp bookings and points waiting for a check. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.BCRYPT_ROUNDS = '4';
process.env.BOOKING_MODE = 'whatsapp';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const User = require('../src/modules/users/user.model');
const Agency = require('../src/modules/trips/agency.model');
const Trip = require('../src/modules/trips/trip.model');
const Booking = require('../src/modules/booking/booking.model');
const PointsEntry = require('../src/modules/points/points.model');
const adminAuth = require('../src/modules/admin/admin.auth');
const { AdminUser, AdminSession, AdminAction } = require('../src/modules/admin/admin.models');

const PASSWORD = 'correct horse battery';
const DAY = 86400000;
let server;
let url;
let token;
let trip;
let agency;
let n = 0;

const call = async (method, path, body, auth = token) => {
  const res = await fetch(`${url}/api/admin${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(auth && { authorization: `Bearer ${auth}` }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
const traveller = () => User.create({ name: `T${n}`, email: `aw${Date.now()}${n++}@t.dev`, password: 'password1' });
const disputed = async (userId, { past = true } = {}) => {
  const checkOut = new Date(Date.now() + (past ? -2 : 20) * DAY);
  return Booking.create({
    user: userId,
    trip: trip._id,
    agency: agency._id,
    code: `TT-AW${String(n++).padStart(4, '0')}`,
    checkIn: new Date(checkOut.getTime() - 3 * DAY),
    checkOut,
    adults: 2,
    totalAmount: 9000,
    status: 'disputed',
    confirmedAt: new Date(),
    dispute: { reason: 'not_paid', at: new Date() },
  });
};

before(async () => {
  await connectDB();
  await Promise.all([AdminUser.init(), AdminSession.init(), PointsEntry.syncIndexes()]);
  await adminAuth.setPassword('ops', PASSWORD);
  server = app.listen(0);
  url = `http://localhost:${server.address().port}`;
  token = (await call('POST', '/login', { username: 'ops', password: PASSWORD }, null)).body.token;
  agency = await new Agency({ name: 'Snow Co', location: 'Manali', isVerified: true }).save({
    validateBeforeSave: false,
  });
  trip = await new Trip({ name: 'Snow trek', agency: agency._id, pricePerPerson: 4500, duration: 3 }).save({
    validateBeforeSave: false,
  });
});
after(async () => {
  server.close();
  await disconnectDB();
});

test('admin only', async () => {
  for (const path of ['/disputes', '/points/approvals']) {
    assert.equal((await call('GET', path, undefined, null)).status, 401);
  }
});

test('disputes: listed, confirmed (points move again) or cancelled (points void), logged', async () => {
  const u = await traveller();
  const a = await disputed(u._id);
  const b = await disputed(u._id, { past: false });
  const pts = await PointsEntry.create({
    user: u._id,
    type: 'tape',
    points: 100,
    booking: b._id,
    unlocksAt: new Date(),
  });

  const list = await call('GET', '/disputes');
  assert.equal(list.status, 200);
  assert.ok(list.body.items.some((x) => x._id === String(a._id)));
  assert.equal(list.body.items[0].paymentProof, undefined); // never the storage key

  assert.equal((await call('POST', `/disputes/${a._id}/resolve`, { decision: 'maybe' })).status, 400);
  const ok = await call('POST', `/disputes/${a._id}/resolve`, { decision: 'confirm', note: 'agency agreed' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.status, 'completed'); // the trip had ended
  assert.equal(ok.body.confirmedBy, 'admin');
  assert.equal((await call('POST', `/disputes/${a._id}/resolve`, { decision: 'cancel' })).status, 404); // already decided

  const cancel = await call('POST', `/disputes/${b._id}/resolve`, { decision: 'cancel' });
  assert.equal(cancel.body.status, 'cancelled');
  assert.equal((await PointsEntry.findById(pts._id).lean()).status, 'void');

  const actions = await AdminAction.find({ targetId: { $in: [a._id, b._id] } }).lean();
  assert.equal(actions.length, 2);
  assert.equal((await call('GET', `/disputes/${a._id}/proof`)).status, 404); // no screenshot attached
});

test('points without a check-in: approve or void (with a reason), manual adjust', async () => {
  const u = await traveller();
  const wait1 = await PointsEntry.create({
    user: u._id,
    type: 'tape',
    points: 50,
    needsApproval: true,
    unlocksAt: new Date(),
  });
  const wait2 = await PointsEntry.create({
    user: u._id,
    type: 'tape',
    points: 60,
    needsApproval: true,
    unlocksAt: new Date(),
  });

  const list = await call('GET', '/points/approvals');
  assert.ok(list.body.items.some((x) => x._id === String(wait1._id)));

  const approved = await call('POST', `/points/${wait1._id}/approve`, { note: 'photos look right' });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.needsApproval, false);
  assert.equal((await call('POST', `/points/${wait2._id}/void`, {})).status, 400); // reason required
  const voided = await call('POST', `/points/${wait2._id}/void`, { reason: 'not on the trip' });
  assert.equal(voided.body.status, 'void');

  const adj = await call('POST', '/points/adjust', { userId: String(u._id), points: 25, reason: 'support goodwill' });
  assert.equal(adj.status, 200);
  assert.equal(adj.body.status, 'available');
  assert.equal((await call('POST', '/points/adjust', { userId: String(u._id), points: 2.5, reason: 'x' })).status, 400);
  assert.ok(
    (await AdminAction.countDocuments({ action: { $in: ['Approved points', 'Voided points', 'Adjusted points'] } })) >=
      3
  );
});
