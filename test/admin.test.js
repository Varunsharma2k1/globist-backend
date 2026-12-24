// The website's admin area. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.BCRYPT_ROUNDS = '4';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const User = require('../src/modules/users/user.model');
const Agency = require('../src/modules/trips/agency.model');
const Trip = require('../src/modules/trips/trip.model');
const { Stay, StayBooking } = require('../src/modules/stays/stay.models');
const Report = require('../src/modules/support/report.model');
const Booking = require('../src/modules/booking/booking.model');
const Reel = require('../src/modules/reels/reel.model');
const sessions = require('../src/modules/auth/session.service');
const adminAuth = require('../src/modules/admin/admin.auth');
const apiStats = require('../src/modules/admin/apiStats');
const { AdminUser, AdminSession, AdminAction } = require('../src/modules/admin/admin.models');

const PASSWORD = 'correct horse battery';
let server;
let url;
let token;

const call = async (method, path, body, auth = token, headers = {}) => {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(auth && { authorization: `Bearer ${auth}` }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json(), headers: res.headers };
};
const admin = (method, path, body) => call(method, `/api/admin${path}`, body);

let n = 0;
async function business({ payout = { status: 'verified', accountLast4: '1234' }, ...fields } = {}) {
  n += 1;
  const owner = await User.create({ name: `Owner ${n}`, email: `o${n}@t.dev`, password: 'password1', role: 'agency' });
  return Agency.create({
    name: `Business ${n}`,
    owner: owner._id,
    phone: '9876543210',
    submittedAt: new Date(),
    kinds: ['trips', 'stays'],
    ...(payout && { payout }),
    ...fields,
  });
}
const trip = (agency, fields = {}) =>
  Trip.create({
    agency: agency._id,
    name: 'Kedarkantha',
    pricePerPerson: 6000,
    duration: 5,
    itinerary: [{ day: 1, title: 'Drive' }],
    status: 'draft',
    ...fields,
  });
const stay = (agency, fields = {}) =>
  Stay.create({
    agency: agency._id,
    name: 'Peak Hostel',
    photos: ['https://x.dev/a.jpg'],
    rooms: [{ name: 'Dorm', kind: 'dorm', sleeps: 1, units: 6, pricePerNight: 600 }],
    startingPrice: 600,
    ...fields,
  });

before(async () => {
  await connectDB();
  await Promise.all([AdminUser.init(), AdminSession.init(), apiStats.ApiStat.init()]);
  await adminAuth.setPassword('Varun', PASSWORD);
  server = app.listen(0);
  url = `http://localhost:${server.address().port}`;
  token = (await call('POST', '/api/admin/login', { username: 'varun', password: PASSWORD }, null)).body.token;
});
after(async () => {
  server.close();
  await disconnectDB();
});

test('sign-in: right details only, and neither the password nor the token is stored', async () => {
  assert.ok(token);
  for (const body of [
    { username: 'varun', password: 'wrong wrong wrong' },
    { username: 'nobody', password: PASSWORD },
    { username: { $ne: null }, password: { $ne: null } },
    {},
  ]) {
    const res = await call('POST', '/api/admin/login', body, null);
    assert.equal(res.status, 401);
    assert.equal(res.body.message, 'Incorrect username or password');
  }
  const stored = JSON.stringify([
    await AdminUser.find().select('+passwordHash').lean(),
    await AdminSession.find().lean(),
  ]);
  assert.ok(!stored.includes(PASSWORD) && !stored.includes(token));
});

test('every page needs an admin: no token, a wrong one and an app user’s are all refused', async () => {
  const user = await User.create({ name: 'App user', email: 'app@t.dev', password: 'password1' });
  const appToken = (await sessions.createSession(user, { get: () => '', ip: '1.1.1.1' })).token;
  const paths = [
    ['GET', '/me'],
    ['GET', '/overview'],
    ['GET', '/usage'],
    ['GET', '/businesses'],
    ['GET', '/users'],
    ['GET', '/trip-bookings'],
    ['GET', '/stay-bookings'],
    ['GET', '/problems'],
    ['GET', '/enquiries'],
    ['GET', '/activity'],
    ['POST', '/businesses/000000000000000000000000/approve'],
    ['POST', '/businesses/000000000000000000000000/revoke'],
    ['POST', '/businesses/000000000000000000000000/reject'],
    ['POST', '/businesses/000000000000000000000000/delete'],
    ['POST', '/bookings/trip/000000000000000000000000/refunded'],
    ['PATCH', '/listings/trip/000000000000000000000000'],
    ['PATCH', '/problems/000000000000000000000000'],
  ];
  for (const [method, path] of paths) {
    for (const bad of [null, 'nope', appToken]) {
      const res = await call(method, `/api/admin${path}`, method === 'GET' ? undefined : {}, bad);
      assert.equal(res.status, 401, `${method} ${path}`);
    }
  }
});

test('signing out, an expired session and a new password all end access', async () => {
  const signIn = async () =>
    (await call('POST', '/api/admin/login', { username: 'second', password: PASSWORD }, null)).body.token;
  const works = async (t) => (await call('GET', '/api/admin/me', undefined, t)).status === 200;
  const second = await adminAuth.setPassword('second', PASSWORD);

  let t = await signIn();
  assert.ok(await works(t));
  await call('POST', '/api/admin/logout', {}, t);
  assert.ok(!(await works(t)));

  t = await signIn();
  await AdminSession.updateMany({ admin: second._id }, { expiresAt: new Date(Date.now() - 1000) });
  assert.ok(!(await works(t)));

  t = await signIn();
  await adminAuth.setPassword('second', `${PASSWORD} new`);
  assert.ok(!(await works(t)));
  await assert.rejects(adminAuth.setPassword('second', 'short'), /at least 12/);
});

test('approving puts the picked, finished drafts live; travellers then see them', async () => {
  const a = await business();
  const ready = await trip(a);
  const other = await trip(a, { name: 'Not picked' });
  const property = await stay(a);
  assert.equal((await call('GET', `/api/trips/${ready._id}`, undefined, null)).status, 404);

  const waiting = await admin('GET', '/businesses?filter=waiting');
  assert.ok(waiting.body.rows.some((r) => r.id === String(a._id)));
  assert.equal(waiting.headers.get('cache-control'), 'no-store');

  const res = await admin('POST', `/businesses/${a._id}/approve`, {
    publish: [
      { kind: 'trip', id: ready._id },
      { kind: 'stay', id: property._id },
    ],
  });
  assert.equal(res.status, 200, res.body.message);
  assert.equal(res.body.approved, true);
  assert.equal((await Trip.findById(ready._id)).status, 'live');
  assert.equal((await Trip.findById(other._id)).status, 'draft');
  assert.equal((await Stay.findById(property._id)).status, 'live');
  assert.equal((await Agency.findById(a._id)).startingPrice, 6000);
  assert.equal((await call('GET', `/api/trips/${ready._id}`, undefined, null)).status, 200);
  const [last] = await AdminAction.find().sort({ _id: -1 }).limit(1).lean();
  assert.equal(last.admin, 'varun');
  assert.match(last.details, /Kedarkantha, Peak Hostel/);
});

test('nothing changes when a picked listing is unfinished or belongs to someone else', async () => {
  const a = await business();
  const empty = await trip(a, { itinerary: [] });
  const bare = await stay(a, { photos: [] });
  const foreign = await trip(await business());
  for (const [pick, status] of [
    [{ kind: 'trip', id: empty._id }, 400],
    [{ kind: 'stay', id: bare._id }, 400],
    [{ kind: 'trip', id: foreign._id }, 404],
    [{ kind: 'constructor', id: foreign._id }, 400],
    ['nope', 400],
  ]) {
    assert.equal((await admin('POST', `/businesses/${a._id}/approve`, { publish: [pick] })).status, status);
  }
  assert.equal((await Agency.findById(a._id)).isVerified, false);
  assert.equal((await Trip.findById(foreign._id)).status, 'draft');
});

test('bank details: needed, and an unchecked account needs an OK for that exact account', async () => {
  const none = await business({ payout: null });
  assert.equal((await admin('POST', `/businesses/${none._id}/approve`, {})).body.code, 'PAYOUT_REQUIRED');

  const a = await business({ payout: { status: 'review', accountLast4: '9999' } });
  const approve = (body) => admin('POST', `/businesses/${a._id}/approve`, body);
  assert.equal((await approve({})).body.code, 'PAYOUT_REVIEW');
  assert.equal((await approve({ payoutChecked: true, account: '1111' })).body.code, 'PAYOUT_CHANGED');
  assert.equal((await Agency.findById(a._id)).isVerified, false);
  assert.equal((await approve({ payoutChecked: true, account: '9999' })).status, 200);
  const saved = await Agency.findById(a._id);
  assert.equal(saved.isVerified, true);
  assert.equal(saved.payout.status, 'verified');
});

test('removing approval hides the business and pauses what was live', async () => {
  const a = await business({ isVerified: true });
  const t = await trip(a, { status: 'live' });
  const draft = await trip(a, { name: 'Draft' });
  const res = await admin('POST', `/businesses/${a._id}/revoke`, {});
  assert.equal(res.body.approved, false);
  assert.ok(res.body.revokedAt);
  const waiting = (await admin('GET', `/businesses?filter=waiting&search=${encodeURIComponent(a.name)}`)).body;
  assert.ok(!waiting.rows.some((r) => r.id === String(a._id))); // decided: no longer waiting
  assert.equal((await Trip.findById(t._id)).status, 'paused');
  assert.equal((await Trip.findById(draft._id)).status, 'draft');
  assert.equal((await call('GET', `/api/agencies/${a._id}`, undefined, null)).status, 404);
  assert.equal((await admin('PATCH', `/listings/trip/${t._id}`, { status: 'live' })).status, 409);
});

test('one listing can be paused and put back', async () => {
  const a = await business({ isVerified: true });
  const t = await trip(a);
  assert.equal((await admin('PATCH', `/listings/trip/${t._id}`, { status: 'live' })).status, 200);
  assert.equal((await admin('PATCH', `/listings/trip/${t._id}`, { status: 'paused' })).status, 200);
  assert.equal((await Trip.findById(t._id)).status, 'paused');
  assert.equal((await admin('PATCH', `/listings/trip/${t._id}`, { status: 'draft' })).status, 400);
  assert.equal((await admin('PATCH', `/listings/user/${t._id}`, { status: 'live' })).status, 404);
  assert.equal((await admin('GET', '/businesses/not-an-id')).status, 404);
});

test('numbers and lists load, and never include secrets', async () => {
  await Report.create({ category: 'bug', message: 'It crashed when I tapped book' });
  const o = (await admin('GET', '/overview')).body;
  assert.equal(o.users.total, await User.countDocuments());
  assert.equal(o.businesses.waiting, await Agency.countDocuments({ isVerified: false, revokedAt: null }));
  assert.equal(o.openReports, 1);
  assert.equal(o.users.signups.at(-1).n, o.users.total);

  const found = (await admin('GET', '/users?search=o1%40t.dev')).body;
  assert.deepEqual(
    found.rows.map((u) => u.email),
    ['o1@t.dev']
  );
  assert.equal((await admin('GET', '/users?search=.*')).body.total, 0); // searched as plain text
  for (const path of [
    '/users',
    '/trip-bookings',
    '/stay-bookings',
    '/enquiries',
    '/activity',
    '/businesses?filter=all',
  ]) {
    const res = await admin('GET', path);
    assert.equal(res.status, 200, path);
    assert.ok(Array.isArray(res.body.rows), path);
    assert.doesNotMatch(JSON.stringify(res.body), /password|Hash|\$2[aby]\$/i, path);
  }
  const [problem] = (await admin('GET', '/problems')).body.rows;
  assert.equal((await admin('PATCH', `/problems/${problem._id}`, { status: 'resolved' })).status, 200);
  assert.equal((await admin('PATCH', `/problems/${problem._id}`, { status: 'gone' })).status, 400);
  assert.equal((await admin('GET', '/overview')).body.openReports, 0);
});

test('requests are counted per route, without ids or made-up addresses', async () => {
  await apiStats.flush();
  await apiStats.ApiStat.deleteMany();
  const id = '000000000000000000000000';
  await call('GET', `/api/trips/${id}`, undefined, null);
  await call('GET', `/api/trips/${id}?secret=1`, undefined, null);
  await call('GET', '/api/made/up/address', undefined, null);
  await call('GET', '/api/health', undefined, null);
  await admin('GET', '/me');
  await apiStats.flush();
  const rows = await apiStats.ApiStat.find().sort({ route: 1 }).lean();
  assert.deepEqual(
    rows.map((r) => [r.route, r.count, r.clientErrors]),
    [
      ['GET /api/trips/:id', 2, 2],
      ['Other (blocked or not found)', 1, 1],
    ]
  );
  const usage = (await admin('GET', '/usage?range=24h')).body;
  assert.equal(usage.total, 3);
  assert.equal(usage.routes[0].route, 'GET /api/trips/:id');
  assert.equal((await admin('GET', '/usage?range=constructor')).status, 200);
});

test('too many wrong passwords for one username are blocked', async () => {
  let res;
  for (let i = 0; i < 9; i++) {
    res = await call('POST', '/api/admin/login', { username: 'guess', password: 'x' }, null, {
      'x-forwarded-for': `10.1.1.${i}`,
    });
  }
  assert.equal(res.status, 429);
});

test('bank details reach the admin and the owner, never the public pages', async () => {
  const secret = { panMasked: '••••••777Z', panName: 'SECRET NAME', accountLast4: '7771', ifsc: 'SECR0000001' };
  const a = await business({ isVerified: true, payout: { status: 'verified', ...secret } });
  await trip(a, { status: 'live' });
  const shows = (body) => Object.values(secret).filter((value) => JSON.stringify(body).includes(value)).length;
  assert.equal(shows((await admin('GET', `/businesses/${a._id}`)).body), 4);
  const owner = await User.findById(a.owner);
  const ownerToken = (await sessions.createSession(owner, { get: () => '', ip: '1.1.1.1' })).token;
  assert.equal(shows((await call('GET', '/api/agency/payout', undefined, ownerToken)).body), 4);
  for (const path of [
    '/agencies',
    '/agencies/featured',
    `/agencies/${a._id}`,
    `/explore/search?q=${encodeURIComponent(a.name)}`,
  ]) {
    const res = await call('GET', `/api${path}`, undefined, null);
    assert.equal(res.status, 200, path);
    assert.ok(JSON.stringify(res.body).includes(a.name), path);
    assert.equal(shows(res.body), 0, path);
  }
});

test('a stay booking shows who booked what, and counts towards the totals', async () => {
  const a = await business({ isVerified: true });
  const property = await stay(a, { status: 'live' });
  const guest = await User.create({ name: 'Guest', email: 'guest@t.dev', password: 'password1' });
  await StayBooking.create({
    user: guest._id,
    stay: property._id,
    agency: a._id,
    room: property.rooms[0]._id,
    roomName: 'Dorm',
    units: 1,
    guests: 2,
    checkIn: '2027-01-10',
    checkOut: '2027-01-12',
    nights: 2,
    totalAmount: 1200,
  });
  const [row] = (await admin('GET', '/stay-bookings')).body.rows;
  assert.deepEqual([row.user.email, row.stay.name, row.agency.name], ['guest@t.dev', 'Peak Hostel', a.name]);
  const { stayBookings } = (await admin('GET', '/overview')).body;
  assert.deepEqual([stayBookings.confirmed, stayBookings.value], [1, 1200]);
});

test('not approving needs a reason, and the business comes back once its owner changes something', async () => {
  const a = await business();
  const listed = async (filter) =>
    (await admin('GET', `/businesses?filter=${filter}&search=${encodeURIComponent(a.name)}`)).body.rows.some(
      (r) => r.id === String(a._id)
    );
  assert.equal((await admin('POST', `/businesses/${a._id}/reject`, {})).status, 400);
  const res = await admin('POST', `/businesses/${a._id}/reject`, { reason: 'Photos are not theirs' });
  assert.equal(res.body.rejectReason, 'Photos are not theirs');
  assert.deepEqual([await listed('waiting'), await listed('declined')], [false, true]);

  await Agency.reviewAgain(a._id);
  assert.deepEqual([await listed('waiting'), await listed('declined')], [true, false]);
  await admin('POST', `/businesses/${a._id}/reject`, { reason: 'No' });
  assert.equal((await admin('POST', `/businesses/${a._id}/approve`, {})).body.rejectedAt, undefined);
  assert.equal((await admin('POST', `/businesses/${a._id}/reject`, { reason: 'No' })).status, 409); // approved now
});

test('deleting: exact name only, takes its listings, keeps the owner and other businesses', async () => {
  const a = await business({ isVerified: true });
  const t = await trip(a, { status: 'live' });
  const s = await stay(a);
  const other = await trip(await business());
  await User.updateOne({ _id: a.owner }, { wishlist: [t._id, other._id] });
  const reel = await Reel.create({ user: a.owner, agency: a._id, trip: t._id, videoUrl: 'https://x.dev/v.mp4' });
  assert.equal((await admin('POST', `/businesses/${a._id}/delete`, { name: 'wrong' })).status, 400);
  assert.ok(await Agency.exists({ _id: a._id }));

  const res = await admin('POST', `/businesses/${a._id}/delete`, { name: a.name });
  assert.equal(res.status, 200, res.body.message);
  for (const [Model, id] of [
    [Agency, a._id],
    [Trip, t._id],
    [Stay, s._id],
  ]) {
    assert.equal(await Model.exists({ _id: id }), null);
  }
  assert.ok(await Trip.exists({ _id: other._id }));
  const owner = await User.findById(a.owner);
  assert.deepEqual(owner.wishlist.map(String), [String(other._id)]);
  assert.equal((await Reel.findById(reel._id)).agency, undefined);
});

const tripBooking = async (fields) => {
  const a = await business({ isVerified: true });
  const t = await trip(a, { status: 'live' });
  const u = await User.create({ name: 'Traveller', email: `tr${(n += 1)}@t.dev`, password: 'password1' });
  const dates = { checkIn: new Date(Date.now() + 9e8), checkOut: new Date(Date.now() + 1e9) };
  return Booking.create({ user: u._id, trip: t._id, agency: a._id, ...dates, totalAmount: 5000, ...fields });
};

test('a business with bookings can’t be deleted', async () => {
  const b = await tripBooking({ status: 'cancelled' });
  const a = await Agency.findById(b.agency);
  assert.equal((await admin('POST', `/businesses/${a._id}/delete`, { name: a.name })).body.code, 'HAS_BOOKINGS');
  assert.equal((await Agency.findById(a._id)).isVerified, true);
});

test('refunds: who cancelled, what is due, and recording one sent by hand', async () => {
  const paid = { provider: 'razorpay', status: 'paid', paymentId: 'pay_1' };
  const due = await tripBooking({ status: 'cancelled', cancelledBy: 'traveller', payment: paid });
  const offline = await tripBooking({ status: 'cancelled', cancelledBy: 'agency' });
  const unpaid = await tripBooking({ status: 'cancelled', payment: { provider: 'razorpay', status: 'failed' } });
  const going = await tripBooking({ payment: paid });
  const rows = (await admin('GET', '/trip-bookings')).body.rows;
  const row = (b) => rows.find((r) => r._id === String(b._id));
  assert.deepEqual([row(due).refund.status, row(due).refund.amount, row(due).cancelledBy], ['due', 5000, 'traveller']);
  assert.deepEqual([row(offline).refund.status, row(offline).refund.online], ['refunded', false]);
  assert.deepEqual([row(unpaid).refund.status, row(unpaid).refund.amount], ['none', 0]);
  assert.equal(row(going).refund, null);
  assert.equal((await admin('GET', '/overview')).body.refundsDue, 1);
  assert.equal((await admin('GET', '/trip-bookings?filter=refunds')).body.total, 1);

  const mark = (b, ref) => admin('POST', `/bookings/trip/${b._id}/refunded`, { ref });
  assert.equal((await mark(due, '')).status, 400);
  assert.equal((await mark(going, 'rfnd_12345')).status, 409);
  const done = await mark(due, 'rfnd_12345');
  assert.deepEqual([done.body.refund.status, done.body.refund.ref], ['refunded', 'rfnd_12345']);
  assert.ok(done.body.refund.doneAt);
  assert.equal((await mark(due, 'rfnd_12345')).status, 409); // only once
  assert.equal((await admin('GET', '/overview')).body.refundsDue, 0);
});
