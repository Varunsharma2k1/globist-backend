// Stays: host setup gates, region listing, instant booking with nightly stock, cancels. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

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
const Region = require('../src/modules/trips/region.model');
const storage = require('../src/infra/storage');
const sms = require('../src/integrations/sms');

const sent = {};
sms.sendOtpSms = async (phone, code) => {
  sent[phone] = code;
  return { mock: true };
};

let server;
let base;
before(async () => {
  await connectDB();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  await Region.create({ name: 'Himachal Pradesh', key: 'himachal-pradesh', subLocations: ['Manali', 'Kasol'] });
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
const newUser = async (role) => {
  const u = (
    await call('POST', '/auth/signup', {
      name: `St ${n}`,
      email: `st${Date.now()}${n++}@t.dev`,
      password: 'stays-test-1',
    })
  ).data;
  if (role) await call('PATCH', '/auth/account-type', { role }, u.token);
  return u;
};
const day = (offset) => new Date(Date.now() + 5.5 * 3600000 + offset * 86400000).toISOString().slice(0, 10);

/** A verified business partner with stays turned on (no GSTIN needed for stays only). */
async function hostWithStays() {
  const h = await newUser('agency');
  const phone = `98123${String(10000 + n).slice(-5)}`;
  await call('POST', '/agency/phone/send-otp', { phone }, h.token);
  await call('POST', '/agency/phone/verify-otp', { phone, code: sent[`+91${phone}`] }, h.token);
  const saved = await call(
    'PUT',
    '/agency/me',
    { name: `Hill Hostels ${n}`, location: 'Manali', phone, kinds: ['stays'] },
    h.token
  );
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  return h;
}

const photo = (h) => `${storage.publicUrl(`trips/${h.user._id}/`)}${'a'.repeat(24)}.jpg`;

/** A stays host already verified with payouts, so its property can go live. */
async function verifiedHost() {
  const h = await hostWithStays();
  await Agency.updateOne({ owner: h.user._id }, { isVerified: true, payout: { status: 'verified' } });
  return h;
}
const STAY = {
  name: 'Zostel-ish Old Manali',
  kind: 'hostel',
  location: 'Old Manali, Himachal Pradesh',
  gstPercent: 12,
  amenities: ['Wi-Fi', 'Cafe', 'Not a real amenity'],
  rooms: [
    { name: '4-bed mixed dorm', kind: 'dorm', units: 2, pricePerNight: 700 },
    { name: 'Private double', kind: 'private', sleeps: 2, units: 1, pricePerNight: 2200 },
  ],
};

test('host: stays must be turned on; publishing needs verification; stays show on the region', async () => {
  const traveller = await newUser();
  assert.equal((await call('GET', '/agency/stays', null, traveller.token)).status, 403);
  const tripsOnly = await newUser('agency');
  assert.equal((await call('GET', '/agency/stays', null, tripsOnly.token)).status, 404, 'no profile yet');

  const h = await hostWithStays();
  const created = await call('POST', '/agency/stays', { ...STAY, photos: [photo(h)] }, h.token);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.status, 'draft');
  assert.equal(created.data.startingPrice, 700);
  assert.deepEqual(created.data.amenities, ['Wi-Fi', 'Cafe']);
  assert.ok(created.data.region, 'region worked out from the location');
  assert.equal((await call('PATCH', `/agency/stays/${created.data._id}`, { status: 'live' }, h.token)).status, 403);
  assert.equal(
    (await call('POST', '/agency/stays', { ...STAY, photos: ['https://evil.dev/x.jpg'] }, h.token)).status,
    400,
    'photos must be our uploads'
  );

  await Agency.updateOne({ owner: h.user._id }, { isVerified: true, payout: { status: 'verified' } });
  const live = await call('PATCH', `/agency/stays/${created.data._id}`, { status: 'live' }, h.token);
  assert.equal(live.status, 200);
  const list = await call('GET', '/stays/region/himachal-pradesh');
  assert.ok(list.data.some((s) => s.id === created.data._id && s.hasDorms));
  const dash = await call('GET', '/agency/me', null, h.token);
  assert.deepEqual(dash.data.kinds, ['stays']);
  assert.equal(dash.data.stays.liveStays, 1);
});

test('booking: instant, all-or-nothing nightly stock, quotes with GST, cancel frees beds', async () => {
  const h = await hostWithStays();
  await Agency.updateOne({ owner: h.user._id }, { isVerified: true, payout: { status: 'verified' } });
  const stay = (await call('POST', '/agency/stays', { ...STAY, photos: [photo(h)], status: 'live' }, h.token)).data;
  const dorm = stay.rooms[0]._id;
  const a = await newUser();
  const b = await newUser();

  const page = await call('GET', `/stays/${stay._id}?checkIn=${day(3)}&checkOut=${day(5)}`);
  assert.equal(page.data.rooms[0].left, 2);

  const ok = await call(
    'POST',
    `/stays/${stay._id}/book`,
    { roomId: dorm, checkIn: day(3), checkOut: day(5), units: 2, clientKey: 'k1' },
    a.token
  );
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.nights, 2);
  assert.equal(ok.data.totalAmount, 3136); // 700 x 2 beds x 2 nights = 2800 + 12% GST
  assert.match(ok.data.agencyCode, /^TT-[2-9A-HJKMNP-Z]{6}$/, 'stamped with the partner ID');
  const { tapeReward } = require('../src/modules/booking/rewards');
  assert.equal(ok.data.rewards.tape, tapeReward(2800), 'same tape reward rule as a trip');
  const listed = (await call('GET', '/stays/bookings/mine', null, a.token)).data;
  const row = (listed.items || listed).find((x) => x._id === ok.data._id);
  assert.deepEqual(
    row.tape,
    { reward: tapeReward(2800), open: false, posted: false, used: false },
    'no tape before checkout'
  );
  const again = await call(
    'POST',
    `/stays/${stay._id}/book`,
    { roomId: dorm, checkIn: day(3), checkOut: day(5), units: 2, clientKey: 'k1' },
    a.token
  );
  assert.equal(again.data._id, ok.data._id, 'retry returns the same booking');

  // Night 4 is full, so a 3..6 stay fails entirely and takes no beds on night 5.
  const full = await call(
    'POST',
    `/stays/${stay._id}/book`,
    { roomId: dorm, checkIn: day(4), checkOut: day(6), units: 1 },
    b.token
  );
  assert.equal(full.status, 409);
  const after5 = await call('GET', `/stays/${stay._id}?checkIn=${day(5)}&checkOut=${day(6)}`);
  assert.equal(after5.data.rooms[0].left, 2, 'nothing leaked from the failed booking');

  assert.equal(
    (
      await call(
        'POST',
        `/stays/${stay._id}/book`,
        { roomId: dorm, checkIn: day(-1), checkOut: day(1), units: 1 },
        b.token
      )
    ).status,
    400
  );
  assert.equal(
    (
      await call(
        'POST',
        `/stays/${stay._id}/book`,
        { roomId: dorm, checkIn: day(3), checkOut: day(4), units: 1 },
        h.token
      )
    ).status,
    400,
    'not your own'
  );

  // Host sees the guest; traveller cancels and the beds come back.
  const hostList = await call('GET', '/agency/stays/bookings/list', null, h.token);
  assert.equal(hostList.data.length, 1);
  assert.equal(hostList.data[0].phone, undefined, 'contact stays private');
  assert.equal((await call('POST', `/stays/bookings/${ok.data._id}/cancel`, null, b.token)).status, 404, 'not theirs');
  assert.equal((await call('POST', `/stays/bookings/${ok.data._id}/cancel`, null, a.token)).status, 200);
  const freed = await call('GET', `/stays/${stay._id}?checkIn=${day(3)}&checkOut=${day(5)}`);
  assert.equal(freed.data.rooms[0].left, 2);
  assert.equal((await call('GET', '/stays/bookings/mine', null, a.token)).data[0].status, 'cancelled');
});

test('racing for the last bed: exactly one wins', async () => {
  const h = await hostWithStays();
  await Agency.updateOne({ owner: h.user._id }, { isVerified: true, payout: { status: 'verified' } });
  const stay = (
    await call(
      'POST',
      '/agency/stays',
      {
        ...STAY,
        rooms: [{ name: 'Last bed', kind: 'dorm', units: 1, pricePerNight: 500 }],
        photos: [photo(h)],
        status: 'live',
      },
      h.token
    )
  ).data;
  const users = await Promise.all([newUser(), newUser(), newUser()]);
  const results = await Promise.all(
    users.map((u) =>
      call(
        'POST',
        `/stays/${stay._id}/book`,
        { roomId: stay.rooms[0]._id, checkIn: day(10), checkOut: day(12), units: 1 },
        u.token
      )
    )
  );
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(results.filter((r) => r.status === 409).length, 2);
});

test('calendar: free beds count down per night, sold out when every room type is full, cancel frees', async () => {
  const h = await hostWithStays();
  await Agency.updateOne({ owner: h.user._id }, { isVerified: true, payout: { status: 'verified' } });
  const stay = (await call('POST', '/agency/stays', { ...STAY, photos: [photo(h)], status: 'live' }, h.token)).data;
  const [dorm, priv] = stay.rooms.map((r) => r._id);
  const g = await newUser();
  const night = (cal, d) => cal.data.days.find((x) => x.date === d);

  const fresh = await call('GET', `/stays/${stay._id}/calendar?days=30`);
  assert.equal(fresh.status, 200);
  assert.equal(fresh.data.days.length, 30);
  assert.equal(fresh.data.days[0].date, day(0), 'starts today');
  assert.deepEqual(night(fresh, day(7)), { date: day(7), left: 3, soldOut: false }); // 2 beds + 1 room

  const bed = await call(
    'POST',
    `/stays/${stay._id}/book`,
    { roomId: dorm, checkIn: day(7), checkOut: day(9), units: 2 },
    g.token
  );
  assert.equal(bed.status, 201);
  const room = await call(
    'POST',
    `/stays/${stay._id}/book`,
    { roomId: priv, checkIn: day(7), checkOut: day(8), units: 1 },
    g.token
  );
  assert.equal(room.status, 201);

  const cal = await call('GET', `/stays/${stay._id}/calendar?days=30`);
  assert.deepEqual(night(cal, day(7)), { date: day(7), left: 0, soldOut: true }, 'everything taken');
  assert.deepEqual(night(cal, day(8)), { date: day(8), left: 1, soldOut: false }, 'the private room is free');
  assert.equal(night(cal, day(9)).left, 3, 'check-out day is not a night');

  await call('POST', `/stays/bookings/${room.data._id}/cancel`, null, g.token);
  assert.equal(night(await call('GET', `/stays/${stay._id}/calendar?days=30`), day(7)).soldOut, false);

  const past = await call('GET', `/stays/${stay._id}/calendar?from=${day(-5)}&days=500`);
  assert.equal(past.data.from, day(0), 'never the past');
  assert.equal(past.data.days.length, 120, 'capped');
  assert.equal((await call('GET', '/stays/not-an-id/calendar')).status, 404);
});

test('search across India: place/name match, room filter, keyset pages, unverified hidden; place chips', async () => {
  const tag = `Zq${Date.now() % 100000}`;
  // One host per property: a stays business lists one place.
  const hosts = [];
  const make = async (name, location, rooms) => {
    const h = await verifiedHost();
    hosts.push(h);
    return call(
      'POST',
      '/agency/stays',
      { ...STAY, name, location, rooms, photos: [photo(h)], status: 'live' },
      h.token
    );
  };
  await make(`${tag} Dorm House`, `${tag}pur, Himachal Pradesh`, [
    { name: 'Dorm', kind: 'dorm', units: 4, pricePerNight: 400 },
  ]);
  await make(`${tag} Cottage`, `${tag}pur, Himachal Pradesh`, [
    { name: 'Double', kind: 'private', sleeps: 2, units: 2, pricePerNight: 1800 },
  ]);
  await make(`${tag} Camp`, 'Kasol, Himachal Pradesh', [
    { name: 'Tent', kind: 'private', sleeps: 2, units: 3, pricePerNight: 900 },
  ]);

  const all = await call('GET', `/stays/search?q=${tag}`);
  assert.equal(all.status, 200);
  assert.deepEqual(
    all.data.items.map((s) => s.startingPrice),
    [400, 900, 1800],
    'cheapest first'
  );
  assert.equal((await call('GET', `/stays/search?q=${tag}pur`)).data.items.length, 2, 'matches the place');
  const dorms = await call('GET', `/stays/search?q=${tag}&room=dorm`);
  assert.deepEqual(
    dorms.data.items.map((s) => s.name),
    [`${tag} Dorm House`]
  );

  const p1 = await call('GET', `/stays/search?q=${tag}&limit=2`);
  assert.equal(p1.data.items.length, 2);
  assert.ok(p1.data.nextCursor);
  const p2 = await call('GET', `/stays/search?q=${tag}&limit=2&cursor=${encodeURIComponent(p1.data.nextCursor)}`);
  assert.deepEqual(
    p2.data.items.map((s) => s.startingPrice),
    [1800]
  );
  assert.equal(p2.data.nextCursor, null);
  assert.equal((await call('GET', '/stays/search?q=(((')).status, 200, 'regex characters are safe');

  const chips = await call('GET', '/stays/places');
  assert.ok(chips.data.some((c) => c.name === `${tag}pur` && c.count === 2));
  const { splitLocation } = require('../src/modules/stays/stays.states');
  assert.deepEqual(splitLocation('Old Manali, HP'), { state: 'Himachal Pradesh', place: 'Old Manali' });
  assert.deepEqual(splitLocation('Rishikesh, Uttrakhand, India'), { state: 'Uttarakhand', place: 'Rishikesh' });
  assert.equal(splitLocation('Somewhere').state, null);
  const states = await call('GET', '/stays/states');
  assert.equal(states.status, 200);
  assert.ok(Array.isArray(states.data));

  // A business that loses verification disappears from search.
  await Agency.updateMany({ owner: { $in: hosts.map((x) => x.user._id) } }, { isVerified: false });
  const hidden = await call('GET', `/stays/search?q=${tag}&room=private`);
  assert.equal(hidden.data.items.length, 0);
});

test('cancelling: policy steps, exact refund quote, refund lifecycle, host cancels refund everything', async () => {
  const { StayBooking } = require('../src/modules/stays/stay.models');
  const h = await hostWithStays();
  await Agency.updateOne({ owner: h.user._id }, { isVerified: true, payout: { status: 'verified' } });
  // Paid online in full when booking (the dev mock stands in for Razorpay), so there is money to refund.
  const moderate = (
    await call(
      'POST',
      '/agency/stays',
      { ...STAY, photos: [photo(h)], status: 'live', paymentPolicy: { mode: 'full_online' } },
      h.token
    )
  ).data;
  assert.deepEqual(moderate.paymentPolicy, { mode: 'full_online' });
  const h2 = await verifiedHost(); // the strict stay is another business's one property
  const strict = (
    await call(
      'POST',
      '/agency/stays',
      { ...STAY, name: 'Strict Stay', cancellationPolicy: 'strict', photos: [photo(h2)], status: 'live' },
      h2.token
    )
  ).data;
  assert.equal(
    (await call('PATCH', `/agency/stays/${strict._id}`, { cancellationPolicy: 'lenient' }, h2.token)).status,
    400,
    'only known policies'
  );
  const dorm = (s) => s.rooms[0]._id;
  const a = await newUser();
  const book = (stay, from, units = 1) =>
    call(
      'POST',
      `/stays/${stay._id}/book`,
      { roomId: dorm(stay), checkIn: day(from), checkOut: day(from + 1), units },
      a.token
    );
  // Books a full_online stay and pays for it.
  const bookPaid = async (stay, from) => {
    const held = (await book(stay, from)).data;
    assert.equal(held.status, 'pending', 'held until paid');
    const paid = await call('POST', '/payments/mock/confirm', { bookingId: held._id, kind: 'stay' }, a.token);
    assert.equal(paid.status, 200, JSON.stringify(paid.data));
    assert.equal(paid.data.booking.status, 'confirmed');
    return paid.data.booking;
  };

  // The stay page explains the policy, with dates for the picked check-in.
  const page = (await call('GET', `/stays/${moderate._id}?checkIn=${day(10)}&checkOut=${day(11)}`)).data;
  assert.equal(page.cancellation.key, 'moderate');
  assert.deepEqual(page.cancellation.schedule, [
    { until: day(5), percent: 100 },
    { until: day(9), percent: 50 },
  ]);

  // 10 days out on moderate: everything back. Quote first, then cancel with a reason.
  const early = await bookPaid(moderate, 10);
  assert.equal(early.cancellationPolicy, 'moderate');
  const q = (await call('GET', `/stays/bookings/${early._id}/cancel-quote`, null, a.token)).data;
  assert.equal(q.percent, 100);
  assert.equal(q.amount, early.totalAmount);
  assert.ok(q.reasons.includes('Change of plans'));
  const other = await newUser();
  assert.equal((await call('GET', `/stays/bookings/${early._id}/cancel-quote`, null, other.token)).status, 404);
  assert.equal(
    (await call('POST', `/stays/bookings/${early._id}/cancel`, { expectRefund: q.amount - 1 }, a.token)).data.code,
    'REFUND_CHANGED',
    'a stale quote never cancels'
  );
  const done = await call(
    'POST',
    `/stays/bookings/${early._id}/cancel`,
    { reason: 'Change of plans', expectRefund: q.amount, refund: { amount: 999999 } },
    a.token
  );
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.equal(done.data.cancelReason, 'Change of plans');
  assert.equal(done.data.refund.amount, early.totalAmount, 'amount from the server, not the request');
  assert.equal((await call('POST', `/stays/bookings/${early._id}/cancel`, null, a.token)).status, 409, 'only once');

  // Refunded through the gateway (the mock processes it at once), with its reference, and the traveller is told.
  const refunded = (await call('GET', `/stays/bookings/${early._id}`, null, a.token)).data;
  assert.equal(refunded.refund.status, 'refunded');
  assert.match(refunded.refund.ref, /^rfnd_mock_/);
  assert.equal(refunded.cancellation.canCancel, false);
  const Notification = require('../src/modules/notifications/notification.model');
  assert.ok(await Notification.exists({ user: a.user._id, type: 'stay_refunded' }));
  assert.ok(await Notification.exists({ user: h.user._id, type: 'traveller_cancelled' }));

  // 3 days out on moderate: half back.
  const late = await bookPaid(moderate, 3);
  const lateQ = (await call('GET', `/stays/bookings/${late._id}/cancel-quote`, null, a.token)).data;
  assert.equal(lateQ.percent, 50);
  assert.equal(lateQ.amount + lateQ.kept, late.totalAmount);
  const mine = (await call('GET', `/stays/bookings/${late._id}`, null, a.token)).data;
  assert.equal(mine.cancellation.canCancel, true);
  assert.deepEqual(mine.cancellation.schedule, [{ until: day(2), percent: 50 }]);

  // Strict is paid at the property: confirmed at once, nothing charged online, so nothing to refund.
  const none = (await book(strict, 3)).data;
  assert.equal(none.status, 'confirmed');
  assert.equal(none.paymentPlan.mode, 'pay_at_property');
  const noneQ = (await call('GET', `/stays/bookings/${none._id}/cancel-quote`, null, a.token)).data;
  assert.deepEqual([noneQ.paid, noneQ.amount], [0, 0]);
  const noneDone = (await call('POST', `/stays/bookings/${none._id}/cancel`, {}, a.token)).data;
  assert.deepEqual({ status: noneDone.refund.status, amount: noneDone.refund.amount }, { status: 'none', amount: 0 });

  // The host cancels a paid booking 3 days out: the guest still gets everything back.
  const hostOff = await bookPaid(moderate, 3);
  assert.equal((await call('POST', `/agency/stays/bookings/${hostOff._id}/cancel`, null, h.token)).status, 200);
  const hb = await StayBooking.findById(hostOff._id).lean();
  assert.deepEqual([hb.cancelledBy, hb.refund.percent, hb.refund.amount], ['host', 100, hostOff.totalAmount]);
  assert.equal(hb.refund.status, 'refunded');
  assert.equal(hb.paymentPlan.amountRefundedPaise, hostOff.totalAmount * 100);
  assert.ok(await Notification.exists({ user: a.user._id, type: 'stay_cancelled' }));
});

test('online payment (gateway-ready): held until paid, mock checkout, confirm, refund through the gateway, holds expire', async () => {
  const env = require('../src/config/env');
  const stayPayments = require('../src/modules/stays/stays.payments');
  const payments = require('../src/modules/payments/payments.service');
  const refundsService = require('../src/modules/payments/refunds.service');
  const { Payment, Refund } = require('../src/modules/payments/payment.models');
  const { StayBooking } = require('../src/modules/stays/stay.models');
  const Notification = require('../src/modules/notifications/notification.model');

  const cfgOff = (await call('GET', '/payments/config')).data;
  assert.equal(cfgOff.stays.online, false, 'off by default: instant booking as before');
  assert.equal(cfgOff.gateway, 'mock');

  env.payments.staysOnline = true;
  try {
    assert.equal((await call('GET', '/payments/config')).data.stays.online, true);
    const h = await hostWithStays();
    await Agency.updateOne({ owner: h.user._id }, { isVerified: true, payout: { status: 'verified' } });
    const stay = (await call('POST', '/agency/stays', { ...STAY, photos: [photo(h)], status: 'live' }, h.token)).data;
    const dorm = stay.rooms[0]._id;
    const a = await newUser();
    const body = { roomId: dorm, checkIn: day(20), checkOut: day(21), units: 2, clientKey: 'pay-1' };

    const held = await call('POST', `/stays/${stay._id}/book`, body, a.token);
    assert.equal(held.status, 201, JSON.stringify(held.data));
    assert.equal(held.data.status, 'pending');
    assert.equal(held.data.checkout.required, true);
    assert.equal(held.data.checkout.mock, true);
    assert.equal(held.data.checkout.amount, held.data.totalAmount * 100, 'paise, from the server total');
    assert.ok(held.data.holdExpiresAt);
    assert.equal(
      await Notification.exists({ user: h.user._id, type: 'new_booking' }),
      null,
      'host not told before payment'
    );
    // The beds are held while paying.
    const page = (await call('GET', `/stays/${stay._id}?checkIn=${day(20)}&checkOut=${day(21)}`)).data;
    assert.equal(page.rooms[0].left, 0);
    // Retries and "Pay now" reuse the same gateway order.
    const retry = await call('POST', `/stays/${stay._id}/book`, body, a.token);
    assert.equal(retry.data.checkout.orderId, held.data.checkout.orderId);
    const resume = await call('POST', `/stays/bookings/${held.data._id}/checkout`, null, a.token);
    assert.equal(resume.data.checkout.orderId, held.data.checkout.orderId);
    const other = await newUser();
    assert.equal((await call('POST', `/stays/bookings/${held.data._id}/checkout`, null, other.token)).status, 404);
    // A forged checkout callback is refused.
    const forged = await call(
      'POST',
      '/payments/verify',
      { orderId: held.data.checkout.orderId, paymentId: 'pay_x', signature: 'nope' },
      a.token
    );
    assert.equal(forged.status, 400);
    // A pending stay can't be tagged in a tape.
    assert.equal(
      (
        await call(
          'POST',
          '/reels',
          { caption: 'x', location: 'y', mediaUrl: 'https://x/y.mp4', stayBookingId: held.data._id },
          a.token
        )
      ).status,
      409
    );

    // Paid (dev mock of the gateway): confirmed once, host told now.
    const paid = await call('POST', '/payments/mock/confirm', { bookingId: held.data._id, kind: 'stay' }, a.token);
    assert.equal(paid.status, 200, JSON.stringify(paid.data));
    assert.equal(paid.data.booking.status, 'confirmed');
    assert.equal(paid.data.booking.payment.status, 'paid');
    // The same capture reported again (a repeated webhook) changes nothing.
    const payment = await Payment.findOne({ kind: 'stay', booking: held.data._id });
    assert.equal(payment.status, 'captured');
    await payments.recordGatewayPayment(
      { id: payment.razorpayPaymentId, order_id: payment.razorpayOrderId, amount: payment.amount, status: 'captured' },
      { source: 'webhook' }
    );
    const again = await StayBooking.findById(held.data._id).lean();
    assert.equal(again.paymentPlan.amountPaidPaise, held.data.totalAmount * 100, 'counted once');
    assert.equal(await Refund.countDocuments({ booking: held.data._id }), 0, 'nothing refunded');
    assert.ok(await Notification.exists({ user: h.user._id, type: 'new_booking' }));
    assert.equal((await call('POST', `/stays/bookings/${held.data._id}/checkout`, null, a.token)).status, 409);

    // Cancelling a paid stay refunds through the gateway (mock: processed at once).
    await call('POST', `/stays/bookings/${held.data._id}/cancel`, { reason: 'Change of plans' }, a.token);
    const refunded = await StayBooking.findById(held.data._id).lean();
    assert.equal(refunded.refund.status, 'refunded');
    assert.match(refunded.refund.ref, /^rfnd_mock_/);
    const refund = await Refund.findOne({ booking: held.data._id });
    assert.equal(refund.status, 'processed');
    // A repeated refund.processed webhook does nothing.
    await refundsService.onGatewayRefund(
      { id: refund.razorpayRefundId, notes: { refundId: String(refund._id) } },
      'refund.processed'
    );
    const p2 = await Payment.findById(payment._id).lean();
    assert.deepEqual([p2.amountRefunded, p2.status], [held.data.totalAmount * 100, 'refunded']);

    // Unpaid: giving up frees the beds at once (nothing to refund)...
    const giveUp = (await call('POST', `/stays/${stay._id}/book`, { ...body, clientKey: 'pay-2' }, a.token)).data;
    const gone = (await call('POST', `/stays/bookings/${giveUp._id}/cancel`, {}, a.token)).data;
    assert.deepEqual([gone.status, gone.cancelledBy, gone.refund.status], ['cancelled', 'traveller', 'none']);
    // ...and a hold that runs out expires by itself.
    const late = (await call('POST', `/stays/${stay._id}/book`, { ...body, clientKey: 'pay-3' }, a.token)).data;
    assert.equal(await stayPayments.expireStale(new Date(Date.now() + 3600000)), 1);
    const expired = await StayBooking.findById(late._id).lean();
    assert.deepEqual([expired.status, expired.cancelledBy], ['cancelled', 'system']);
    const free = (await call('GET', `/stays/${stay._id}?checkIn=${day(20)}&checkOut=${day(21)}`)).data;
    assert.equal(free.rooms[0].left, 2, 'every hold released');
  } finally {
    env.payments.staysOnline = false;
  }
});

test('a stays business lists one property; a second is refused', async () => {
  const h = await hostWithStays();
  const first = await call('POST', '/agency/stays', { ...STAY, photos: [photo(h)] }, h.token);
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const second = await call('POST', '/agency/stays', { ...STAY, name: 'Second place', photos: [photo(h)] }, h.token);
  assert.equal(second.status, 409);
  assert.equal(second.data.code, 'STAY_LIMIT');
  // Editing the one property still works.
  const edited = await call('PATCH', `/agency/stays/${first.data._id}`, { name: 'Renamed hostel' }, h.token);
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
});

test("a stays business's public page carries its property: live for travellers, drafts for the owner", async () => {
  const h = await verifiedHost();
  const agencyId = (await call('GET', '/agency/me', null, h.token)).data.agency._id;
  const photos = [1, 2, 3].map(
    (i) => `${storage.publicUrl(`trips/${h.user._id}/`)}${i.toString(16).padStart(24, '0')}.jpg`
  );
  const created = await call('POST', '/agency/stays', { ...STAY, photos }, h.token);
  assert.equal(created.status, 201, JSON.stringify(created.data));

  // Draft: the owner previews it, travellers don't see it.
  assert.equal((await call('GET', `/agencies/${agencyId}`, null, h.token)).data.stays[0].status, 'draft');
  assert.deepEqual((await call('GET', `/agencies/${agencyId}`)).data.stays, []);

  await call('PATCH', `/agency/stays/${created.data._id}`, { status: 'live' }, h.token);
  const pub = (await call('GET', `/agencies/${agencyId}`)).data.stays;
  assert.equal(pub.length, 1);
  assert.deepEqual(pub[0].photos, photos, 'all its photos, in order, for the header');
  assert.equal(pub[0].id, String(created.data._id));
});
