// Razorpay payments, end to end: trips (full / part / balance), stays (pay at
// property / deposit), webhooks, refunds, expiry, crash recovery and seat races.
//
// No real money moves: Razorpay is replaced by an in-memory fake gateway
// (setTestClient) that behaves like the real API, including refusing to refund
// more than a payment's amount, so a double refund fails the test loudly.
// Signatures are real HMACs made with test secrets. Run: npm test
const { test, before: setup, after: teardown } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const KEY_SECRET = 'test_key_secret';
const WEBHOOK_SECRET = 'test_webhook_secret';
process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';
process.env.RAZORPAY_KEY_ID = 'rzp_test_fake';
process.env.RAZORPAY_KEY_SECRET = KEY_SECRET;
process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
process.env.TRIPS_PAY_ONLINE = 'true';
process.env.PAYMENT_HOLD_MINUTES = '10';

// Install the fake gateway before anything can talk to Razorpay.
const razorpay = require('../src/integrations/razorpay');
const fake = fakeGateway();
razorpay.setTestClient(fake.client);

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const Agency = require('../src/modules/trips/agency.model');
const Trip = require('../src/modules/trips/trip.model');
const Region = require('../src/modules/trips/region.model');
const User = require('../src/modules/users/user.model');
const Booking = require('../src/modules/booking/booking.model');
const {
  Payment,
  PaymentAttempt,
  Refund,
  WebhookEvent,
  LedgerEntry,
} = require('../src/modules/payments/payment.models');
const payments = require('../src/modules/payments/payments.service');
const refunds = require('../src/modules/payments/refunds.service');
const reconcile = require('../src/modules/payments/reconcile.service');
const tripPayments = require('../src/modules/booking/tripPayments');
const { createBooking } = require('../src/modules/booking/booking.create');
const storage = require('../src/infra/storage');
const sms = require('../src/integrations/sms');

const DAY = 86400000;
const MIN = 60000;
const startedAt = new Date();

// ── The fake gateway ────────────────────────────────────────────────

/**
 * Orders, payments and refunds kept in memory, shaped like Razorpay's API.
 * Switches: `outage` (every call fails like a 503), `refundStatus` (what a
 * new refund comes back as), `refundError` (refunds fail), `failAfterCreate`
 * (the refund is made, then the answer is lost: a timeout).
 */
function fakeGateway() {
  const orders = new Map();
  const pays = new Map();
  const refundStore = new Map();
  let seq = 0;
  const newId = (prefix) => `${prefix}_T${String(++seq).padStart(8, '0')}`;
  const copy = (x) => (x ? JSON.parse(JSON.stringify(x)) : x);
  const err = (statusCode, description) =>
    Object.assign(new Error(description), { statusCode, error: { description } });
  const g = {
    outage: false,
    refundStatus: 'processed',
    refundError: null,
    failAfterCreate: false,
    calls: { orders: 0, refunds: 0, captures: 0 },
    orders,
    pays,
    refundStore,
    /** The traveller pays (or tries to) on an order. */
    pay(orderId, { status = 'captured', amount } = {}) {
      const order = orders.get(orderId);
      assert.ok(order, `fake gateway: no order ${orderId}`);
      const p = {
        id: newId('pay'),
        entity: 'payment',
        order_id: orderId,
        amount: amount ?? order.amount,
        currency: 'INR',
        status,
        method: 'upi',
        notes: order.notes,
        ...(status === 'failed' ? { error_code: 'BAD_REQUEST_ERROR', error_description: 'Payment failed' } : {}),
      };
      pays.set(p.id, p);
      return copy(p);
    },
    refundsOf: (paymentId) => [...refundStore.values()].filter((r) => r.payment_id === paymentId),
  };
  const up = () => {
    if (g.outage) throw err(503, 'gateway down');
  };
  g.client = {
    orders: {
      create: async ({ amount, currency, receipt, notes }) => {
        up();
        g.calls.orders += 1;
        const o = { id: newId('order'), entity: 'order', amount, currency, receipt, notes, status: 'created' };
        orders.set(o.id, o);
        return copy(o);
      },
      fetchPayments: async (orderId) => {
        up();
        return {
          items: [...pays.values()]
            .filter((p) => p.order_id === orderId)
            .reverse()
            .map(copy),
        };
      },
    },
    payments: {
      fetch: async (id) => {
        up();
        if (!pays.has(id)) throw err(400, 'The id provided does not exist');
        return copy(pays.get(id));
      },
      capture: async (id, amount) => {
        up();
        g.calls.captures += 1;
        const p = pays.get(id);
        if (p.status !== 'authorized' || amount !== p.amount) throw err(400, 'cannot capture');
        p.status = 'captured';
        return copy(p);
      },
      refund: async (paymentId, { amount, notes, receipt } = {}) => {
        up();
        g.calls.refunds += 1;
        if (g.refundError) throw g.refundError;
        const p = pays.get(paymentId);
        if (!p || p.status !== 'captured') throw err(400, 'payment not captured');
        const already = g
          .refundsOf(paymentId)
          .filter((r) => r.status !== 'failed')
          .reduce((s, r) => s + r.amount, 0);
        const amt = amount ?? p.amount - already;
        // Razorpay's own rule: never more than the payment. A double refund ends here.
        if (already + amt > p.amount)
          throw err(400, 'The total refund amount is greater than the refund payment amount');
        const r = {
          id: newId('rfnd'),
          entity: 'refund',
          payment_id: paymentId,
          amount: amt,
          notes,
          receipt,
          status: g.refundStatus,
        };
        refundStore.set(r.id, r);
        if (g.failAfterCreate) throw err(504, 'gateway timeout');
        return copy(r);
      },
      fetchMultipleRefund: async (paymentId) => {
        up();
        return { items: g.refundsOf(paymentId).map(copy) };
      },
      fetchRefund: async (paymentId, refundId) => {
        up();
        return copy(refundStore.get(refundId));
      },
    },
  };
  return g;
}

// ── App helpers ────────────────────────────────────────────────────

const otps = {};
sms.sendOtpSms = async (phone, code) => {
  otps[phone] = code;
  return { mock: true };
};

let server;
let base;
let agency;
setup(async () => {
  await connectDB();
  // Wait for the unique indexes that block duplicates (in production they exist long before traffic).
  await Promise.all([Booking, Payment, PaymentAttempt, Refund, WebhookEvent, LedgerEntry].map((m) => m.init()));
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  await Region.create({ name: 'Himachal Pradesh', key: 'himachal-pradesh', subLocations: ['Manali'] });
  agency = new Agency({ name: 'Pay Treks', location: 'Manali', isVerified: true });
  await agency.save({ validateBeforeSave: false });
});
teardown(async () => {
  razorpay.setTestClient(null);
  server.close();
  await disconnectDB();
});

const call = async (method, path, body, token, headers = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
};
let n = 0;
const newUser = async (role) => {
  const u = (
    await call('POST', '/auth/signup', {
      name: `Pay ${n}`,
      email: `pay${Date.now()}${n++}@t.dev`,
      password: 'payments-test-1',
    })
  ).data;
  if (role) await call('PATCH', '/auth/account-type', { role }, u.token);
  return u;
};
/** A date `offset` days from today (India time), as YYYY-MM-DD. */
const day = (offset) => new Date(Date.now() + 5.5 * 3600000 + offset * DAY).toISOString().slice(0, 10);

let tripCount = 0;
/** A live trip with one departure `inDays` away and `seats` seats. Prices in rupees. */
async function makeTrip({ price = 10000, seats = 20, inDays = 60, paymentPolicy } = {}) {
  const start = new Date(`${day(inDays)}T00:00:00.000Z`);
  const trip = new Trip({
    name: `Pay Trip ${++tripCount}`,
    agency: agency._id,
    pricePerPerson: price,
    duration: 3,
    paymentPolicy,
    departures: [{ start, end: new Date(start.getTime() + 3 * DAY), seatsLeft: seats, status: 'open' }],
  });
  await trip.save({ validateBeforeSave: false });
  return trip;
}
const seatsLeft = async (trip) => (await Trip.findById(trip._id).lean()).departures[0].seatsLeft;

const book = (u, trip, extra = {}, headers = {}) =>
  call(
    'POST',
    '/bookings',
    { tripId: String(trip._id), checkIn: day(trip.inDays ?? 60), adults: 2, ...extra },
    u.token,
    headers
  );
/** Books on the trip's own departure. */
const bookOn = (u, trip, inDays, extra, headers) => book(u, Object.assign(trip, { inDays }), extra, headers);

const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');

/** The traveller pays in Razorpay Checkout and the app sends the signed result to /payments/verify. */
async function payInApp(u, checkout, { status = 'captured', amount } = {}) {
  const gp = fake.pay(checkout.orderId, { status, amount });
  const res = await call(
    'POST',
    '/payments/verify',
    { orderId: checkout.orderId, paymentId: gp.id, signature: hmac(KEY_SECRET, `${checkout.orderId}|${gp.id}`) },
    u.token
  );
  return { gp, res };
}

let eventSeq = 0;
/** Razorpay sends a webhook (signed over the exact raw bytes). */
async function webhook(event, entity, { eventId = `evt_${++eventSeq}`, signature, rawBody } = {}) {
  const body =
    rawBody ??
    JSON.stringify({
      entity: 'event',
      event,
      payload: event.startsWith('refund.') ? { refund: { entity } } : { payment: { entity } },
    });
  const res = await fetch(`${base}/payments/webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-razorpay-signature': signature ?? hmac(WEBHOOK_SECRET, body),
      'x-razorpay-event-id': eventId,
    },
    body,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

const fresh = (id) => Booking.findById(id).lean();

// ── 1. Full payment ─────────────────────────────────────────────────

test('1. full payment: held while paying, confirmed only once Razorpay has the money', async () => {
  const trip = await makeTrip({ seats: 10 });
  const u = await newUser();
  const res = await book(u, trip, { paymentOption: 'full' });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  const b = res.data;
  assert.equal(b.status, 'pending');
  assert.equal(b.paymentPlan.payablePaise, 2000000, '2 seats × ₹10,000, in paise');
  assert.equal(b.checkout.amount, 2000000);
  assert.equal(b.checkout.keyId, 'rzp_test_fake', 'the public key id only');
  assert.ok(!JSON.stringify(b).includes(KEY_SECRET), 'never a secret');
  assert.equal(await seatsLeft(trip), 8, 'seats held while paying');

  const { res: verified } = await payInApp(u, b.checkout);
  assert.equal(verified.status, 200, JSON.stringify(verified.data));
  assert.equal(verified.data.verifying, false);
  assert.equal(verified.data.payment.status, 'captured');

  const after = await fresh(b._id);
  assert.equal(after.status, 'confirmed');
  assert.equal(after.payment.status, 'paid');
  assert.deepEqual([after.paymentPlan.amountPaidPaise, after.paymentPlan.outstandingPaise], [2000000, 0]);
  assert.equal(await LedgerEntry.countDocuments({ booking: b._id, type: 'capture' }), 1);
  assert.equal(await seatsLeft(trip), 8, 'paying never takes seats twice');
});

// ── 2. Partial payment and 3. balance payment ──────────────────────

test('2+3. part payment now, the balance later in pieces, never more than what is owed', async () => {
  const trip = await makeTrip();
  const u = await newUser();
  const q = await call('POST', '/bookings/quote', { tripId: String(trip._id), checkIn: day(60), adults: 2 }, u.token);
  assert.equal(q.status, 200, JSON.stringify(q.data));
  assert.equal(q.data.upfrontPercent, 20, '₹10,000 trip, 60 days out: the 20% slab');
  assert.equal(q.data.minimum, 400000, 'max(20%, ₹2,000) per seat × 2');
  assert.deepEqual(q.data.options, ['minimum', 'full']);

  const b = (await book(u, trip, { paymentOption: 'minimum' })).data;
  assert.equal(b.checkout.amount, 400000);
  await payInApp(u, b.checkout);
  let after = await fresh(b._id);
  assert.equal(after.status, 'confirmed', 'the minimum confirms the seats');
  assert.equal(after.payment.status, 'partially_paid');
  assert.equal(after.paymentPlan.outstandingPaise, 1600000);
  assert.ok(after.paymentPlan.balanceDueAt, 'a balance due date');

  // 3. Balance: part of it, refused amounts, then the rest.
  const part = await call('POST', `/bookings/${b._id}/checkout`, { amountPaise: 300000 }, u.token);
  assert.equal(part.status, 200, JSON.stringify(part.data));
  assert.equal(part.data.checkout.stage, 'balance');
  await payInApp(u, part.data.checkout);
  after = await fresh(b._id);
  assert.equal(after.paymentPlan.outstandingPaise, 1300000);
  assert.equal(
    (await call('POST', `/bookings/${b._id}/checkout`, { amountPaise: 1300100 }, u.token)).data.code,
    'BAD_AMOUNT'
  );
  assert.equal(
    (await call('POST', `/bookings/${b._id}/checkout`, { amountPaise: 100 }, u.token)).data.code,
    'BAD_AMOUNT'
  );

  // Never overpaid: the traveller opens "pay the rest", then switches to ₹500 and pays
  // that, and the abandoned order is ALSO paid. The extra comes back automatically.
  const rest = (await call('POST', `/bookings/${b._id}/checkout`, {}, u.token)).data.checkout;
  assert.equal(rest.amount, 1300000);
  const small = (await call('POST', `/bookings/${b._id}/checkout`, { amountPaise: 50000 }, u.token)).data.checkout;
  assert.notEqual(small.orderId, rest.orderId, 'a new amount is a new order');
  await payInApp(u, small);
  const late = fake.pay(rest.orderId); // the old order paid anyway (webhook)
  assert.equal((await webhook('payment.captured', late)).status, 200);

  after = await fresh(b._id);
  assert.deepEqual([after.paymentPlan.amountPaidPaise, after.paymentPlan.outstandingPaise], [2000000, 0]);
  assert.equal(after.payment.status, 'paid');
  const excess = await Refund.findOne({ booking: b._id, reason: 'excess' }).lean();
  assert.equal(excess.amount, 50000, 'only what was too much');
  assert.equal(excess.status, 'processed');
  const summary = (await call('GET', `/bookings/${b._id}/payments`, null, u.token)).data;
  assert.equal(summary.canPayBalance, false);
  assert.equal(summary.payments.filter((p) => p.amountCaptured > 0).length, 4);
  assert.equal((await call('POST', `/bookings/${b._id}/checkout`, {}, u.token)).data.code, 'NOTHING_DUE');
});

// ── 4. Pay at property, and a deposit (stays: the "Booking" flow) ────

async function verifiedStayHost() {
  const h = await newUser('agency');
  const phone = `98765${String(10000 + n).slice(-5)}`;
  await call('POST', '/agency/phone/send-otp', { phone }, h.token);
  await call('POST', '/agency/phone/verify-otp', { phone, code: otps[`+91${phone}`] }, h.token);
  await call('PUT', '/agency/me', { name: `Pay Hostels ${n}`, location: 'Manali', phone, kinds: ['stays'] }, h.token);
  await Agency.updateOne({ owner: h.user._id }, { isVerified: true, payout: { status: 'verified' } });
  return h;
}
const STAY = {
  kind: 'hostel',
  location: 'Old Manali, Himachal Pradesh',
  rooms: [{ name: 'Dorm', kind: 'dorm', units: 4, pricePerNight: 1000 }],
};

test('4. stays: pay at property charges nothing online; a deposit is paid now, the rest at the property', async () => {
  const atProperty = await verifiedStayHost();
  const photo = (h) => `${storage.publicUrl(`trips/${h.user._id}/`)}${'a'.repeat(24)}.jpg`;
  const s1 = (
    await call(
      'POST',
      '/agency/stays',
      {
        ...STAY,
        name: 'Pay Later Hostel',
        photos: [photo(atProperty)],
        status: 'live',
        paymentPolicy: { mode: 'pay_at_property' },
      },
      atProperty.token
    )
  ).data;
  const u = await newUser();
  const room = (s) => s.rooms[0]._id;
  const stayBody = (s, from) => ({ roomId: room(s), checkIn: day(from), checkOut: day(from + 2), units: 1 });

  const free = await call('POST', `/stays/${s1._id}/book`, stayBody(s1, 30), u.token);
  assert.equal(free.status, 201, JSON.stringify(free.data));
  assert.equal(free.data.status, 'confirmed', 'confirmed at once');
  assert.equal(free.data.checkout, undefined);
  assert.equal(free.data.paymentPlan.payAtPropertyPaise, free.data.totalAmount * 100);
  assert.equal(await Payment.countDocuments({ booking: free.data._id }), 0, 'nothing charged online');

  const depositHost = await verifiedStayHost();
  const s2 = (
    await call(
      'POST',
      '/agency/stays',
      {
        ...STAY,
        name: 'Deposit Hostel',
        photos: [photo(depositHost)],
        status: 'live',
        paymentPolicy: { mode: 'deposit', depositPercent: 25 },
      },
      depositHost.token
    )
  ).data;
  const held = (await call('POST', `/stays/${s2._id}/book`, stayBody(s2, 30), u.token)).data;
  assert.equal(held.status, 'pending');
  const total = held.totalAmount * 100;
  assert.equal(held.checkout.amount, Math.ceil((total * 25) / 10000) * 100, '25%, rounded up to a rupee');
  await payInApp(u, held.checkout);
  const { StayBooking } = require('../src/modules/stays/stay.models');
  const paid = await StayBooking.findById(held._id).lean();
  assert.equal(paid.status, 'confirmed');
  assert.equal(paid.paymentPlan.amountPaidPaise, held.checkout.amount);
  assert.equal(paid.paymentPlan.payAtPropertyPaise, total - held.checkout.amount);
  // Cancelling refunds online money only (never more than the deposit).
  await call('POST', `/stays/bookings/${held._id}/cancel`, {}, u.token);
  const gone = await StayBooking.findById(held._id).lean();
  assert.ok(Math.round(gone.refund.amount * 100) <= held.checkout.amount);
  assert.equal(gone.paymentPlan.amountRefundedPaise, Math.round(gone.refund.amount * 100));
});

// ── 5. Failed payment and 18. several attempts ─────────────────────

test('5+18. a failed attempt keeps the hold; retrying on the same order works; a second success is refunded', async () => {
  const trip = await makeTrip();
  const u = await newUser();
  const b = (await book(u, trip)).data;
  const failed = fake.pay(b.checkout.orderId, { status: 'failed' });
  assert.equal((await webhook('payment.failed', failed)).status, 200);
  let after = await fresh(b._id);
  assert.equal(after.status, 'pending', 'a failed attempt never cancels the booking');
  assert.equal((await Payment.findById(b.checkout.paymentId).lean()).status, 'failed');
  assert.equal(await seatsLeft(trip), 18, 'seats still held for the retry');

  // Retry: "Pay now" returns the same order, and this time it works.
  const again = await call('POST', `/bookings/${b._id}/checkout`, null, u.token);
  assert.equal(again.data.checkout.orderId, b.checkout.orderId);
  const { gp } = await payInApp(u, again.data.checkout);
  after = await fresh(b._id);
  assert.equal(after.status, 'confirmed');
  const detail = (await call('GET', `/payments/${b.checkout.paymentId}`, null, u.token)).data;
  assert.deepEqual(
    detail.attempts.map((a) => a.status),
    ['failed', 'captured'],
    'every attempt kept, in order'
  );

  // The bank lets a second payment through on the same order: it is refunded in full.
  const twice = fake.pay(b.checkout.orderId);
  await webhook('payment.captured', twice);
  after = await fresh(b._id);
  assert.equal(after.paymentPlan.amountPaidPaise, 2000000, 'counted once');
  const dup = await Refund.findOne({ razorpayPaymentId: twice.id }).lean();
  assert.deepEqual([dup.reason, dup.amount, dup.status], ['duplicate', 2000000, 'processed']);
  assert.equal(fake.refundsOf(gp.id).length, 0, 'the real payment untouched');
});

// ── 6. Duplicate requests ───────────────────────────────────────────

test('6. duplicate requests: same Idempotency-Key = same booking; one unpaid hold per departure', async () => {
  const trip = await makeTrip({ seats: 10 });
  const u = await newUser();
  const key = { 'idempotency-key': `book-${Date.now()}` };
  const [r1, r2] = await Promise.all([book(u, trip, {}, key), book(u, trip, {}, key)]);
  const ok = [r1, r2].filter((r) => r.status < 300);
  assert.ok(ok.length >= 1);
  for (const r of ok) assert.equal(r.data._id, ok[0].data._id, 'one booking');
  const r3 = await book(u, trip, {}, key);
  assert.equal(r3.data._id, ok[0].data._id, 'a retry later replays it');
  assert.equal(await Booking.countDocuments({ trip: trip._id }), 1);
  assert.equal(await seatsLeft(trip), 8, 'seats taken once');

  const other = await book(u, trip, {}, { 'idempotency-key': `book-other-${Date.now()}` });
  assert.equal(other.status, 409);
  assert.equal(other.data.code, 'HOLD_EXISTS');

  // Double-tapping "Pay" and verifying twice charge nothing extra.
  const b = ok[0].data;
  const [c1, c2] = await Promise.all([
    call('POST', `/bookings/${b._id}/checkout`, null, u.token),
    call('POST', `/bookings/${b._id}/checkout`, null, u.token),
  ]);
  assert.equal(c1.data.checkout.orderId, c2.data.checkout.orderId);
  const gp = fake.pay(c1.data.checkout.orderId);
  const sig = hmac(KEY_SECRET, `${gp.order_id}|${gp.id}`);
  const verify = () =>
    call('POST', '/payments/verify', { orderId: gp.order_id, paymentId: gp.id, signature: sig }, u.token);
  await Promise.all([verify(), verify(), verify()]);
  const after = await fresh(b._id);
  assert.equal(after.paymentPlan.amountPaidPaise, 2000000);
  assert.equal(await LedgerEntry.countDocuments({ booking: b._id }), 1);
});

// ── 7. Duplicate webhooks, 8. bad signatures, 9. late / missing webhooks ──

test('7. the same webhook twice (or as order.paid as well) is applied once', async () => {
  const trip = await makeTrip();
  const u = await newUser();
  const b = (await book(u, trip)).data;
  const gp = fake.pay(b.checkout.orderId); // the app crashed: no /verify, only webhooks
  const first = await webhook('payment.captured', gp, { eventId: 'evt_dup_1' });
  const second = await webhook('payment.captured', gp, { eventId: 'evt_dup_1' });
  assert.deepEqual([first.data.duplicate, second.data.duplicate], [false, true]);
  await webhook('order.paid', gp, { eventId: 'evt_dup_2' });
  const after = await fresh(b._id);
  assert.equal(after.status, 'confirmed');
  assert.equal(after.paymentPlan.amountPaidPaise, 2000000);
  assert.equal(await LedgerEntry.countDocuments({ booking: b._id }), 1);
  assert.equal(await WebhookEvent.countDocuments({ eventId: 'evt_dup_1' }), 1);
});

test('8. forged webhooks and forged checkout callbacks change nothing', async () => {
  const trip = await makeTrip();
  const u = await newUser();
  const b = (await book(u, trip)).data;
  const gp = fake.pay(b.checkout.orderId);
  const before = await WebhookEvent.countDocuments();
  assert.equal((await webhook('payment.captured', gp, { signature: 'f'.repeat(64) })).status, 400);
  const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: gp } } });
  const tampered = body.replace(`"amount":${gp.amount}`, '"amount":100');
  assert.equal((await webhook('', null, { rawBody: tampered, signature: hmac(WEBHOOK_SECRET, body) })).status, 400);
  assert.equal(await WebhookEvent.countDocuments(), before, 'nothing stored');

  const forged = await call(
    'POST',
    '/payments/verify',
    { orderId: gp.order_id, paymentId: gp.id, signature: 'nope' },
    u.token
  );
  assert.deepEqual([forged.status, forged.data.code], [400, 'BAD_SIGNATURE']);
  // A real signature for a payment of another order is refused too.
  const other = fake.pay((await book(await newUser(), trip)).data.checkout.orderId);
  const mixed = await call(
    'POST',
    '/payments/verify',
    { orderId: gp.order_id, paymentId: other.id, signature: hmac(KEY_SECRET, `${gp.order_id}|${other.id}`) },
    u.token
  );
  assert.equal(mixed.data.code, 'ORDER_MISMATCH');
  assert.equal((await fresh(b._id)).status, 'pending');
});

test('9. late and missing webhooks: out-of-order events are harmless; a missed capture is found before the hold is released', async () => {
  const trip = await makeTrip();
  const u = await newUser();
  const b = (await book(u, trip)).data;
  const failedFirst = fake.pay(b.checkout.orderId, { status: 'failed' });
  const ok = fake.pay(b.checkout.orderId);
  await webhook('payment.captured', ok);
  await webhook('payment.failed', failedFirst); // arrives after the success
  assert.equal((await Payment.findById(b.checkout.paymentId).lean()).status, 'captured', 'never moved back');
  assert.equal((await fresh(b._id)).status, 'confirmed');

  // No callback and no webhook at all: the hold-expiry job asks Razorpay first.
  const u2 = await newUser();
  const b2 = (await book(u2, trip)).data;
  fake.pay(b2.checkout.orderId); // paid, but nobody told us
  await tripPayments.expireHolds(new Date(Date.now() + 11 * MIN));
  const after = await fresh(b2._id);
  assert.equal(after.status, 'confirmed', 'found and confirmed, not released');
  assert.equal(after.paymentPlan.amountPaidPaise, 2000000);
});

// ── 10. Crash recovery ──────────────────────────────────────────────

test('10. a crash while applying a payment: the webhook is kept and retried, and the apply step is finished later', async () => {
  const trip = await makeTrip();
  const u = await newUser();
  const b = (await book(u, trip)).data;
  const realApply = tripPayments.applyPayment;
  tripPayments.applyPayment = async () => {
    throw new Error('server died mid-way');
  };
  let res;
  try {
    res = await webhook('payment.captured', fake.pay(b.checkout.orderId));
  } finally {
    tripPayments.applyPayment = realApply;
  }
  assert.equal(res.status, 200, 'stored, so Razorpay does not need to resend');
  const event = await WebhookEvent.findOne({ entityId: { $exists: true } })
    .sort({ _id: -1 })
    .lean();
  assert.equal(event.status, 'failed');
  const payment = await Payment.findById(b.checkout.paymentId).lean();
  assert.deepEqual(
    [payment.status, payment.needsApply],
    ['captured', true],
    'the money is recorded even though the booking was not updated'
  );
  assert.equal((await fresh(b._id)).status, 'pending');

  // The worker's next run finishes it (either job alone would).
  const jobs = await reconcile.runJobs(new Date(Date.now() + 5 * MIN));
  assert.notEqual(jobs.webhooks, 'failed');
  const after = await fresh(b._id);
  assert.equal(after.status, 'confirmed');
  assert.equal(after.paymentPlan.amountPaidPaise, 2000000);
  assert.equal((await Payment.findById(b.checkout.paymentId).lean()).needsApply, undefined);
  assert.equal((await WebhookEvent.findById(event._id).lean()).status, 'processed');
});

// ── 11–13. Refunds ──────────────────────────────────────────────────

/** A confirmed, fully paid booking (2 seats) on a trip `inDays` away. */
async function paidBooking(inDays = 60, option = 'full') {
  const trip = await makeTrip({ inDays });
  const u = await newUser();
  const b = (await bookOn(u, trip, inDays, { paymentOption: option })).data;
  assert.ok(b.checkout, JSON.stringify(b));
  const { gp } = await payInApp(u, b.checkout);
  return { trip, u, b: await fresh(b._id), gp };
}

test('11. refund success: accepted by Razorpay first, marked refunded only by its refund.processed', async () => {
  const { trip, u, b, gp } = await paidBooking(60);
  fake.refundStatus = 'pending'; // a normal-speed refund
  try {
    const q = (await call('GET', `/bookings/${b._id}/cancel-quote`, null, u.token)).data;
    assert.deepEqual([q.refundPercent, q.refundPaise], [100, 2000000], '60 days out: everything back');
    const res = await call('PATCH', `/bookings/${b._id}/cancel`, { expectRefundPaise: q.refundPaise }, u.token);
    assert.equal(res.status, 200, JSON.stringify(res.data));
  } finally {
    fake.refundStatus = 'processed';
  }
  let after = await fresh(b._id);
  assert.equal(after.status, 'cancelled');
  assert.equal(after.refund.status, 'processing', 'accepted is not done');
  assert.equal(await seatsLeft(trip), 20, 'seats back on sale');
  const refund = await Refund.findOne({ booking: b._id }).lean();
  assert.equal(refund.status, 'processing');

  const atGateway = fake.refundsOf(gp.id)[0];
  atGateway.status = 'processed';
  await webhook('refund.processed', atGateway);
  await webhook('refund.processed', atGateway); // repeated: nothing more
  after = await fresh(b._id);
  assert.equal(after.refund.status, 'refunded');
  assert.equal(after.paymentPlan.amountRefundedPaise, 2000000);
  const p = await Payment.findOne({ razorpayPaymentId: gp.id }).lean();
  assert.deepEqual([p.status, p.amountRefunded, p.amountRefundPending], ['refunded', 2000000, 0]);
  assert.equal(await LedgerEntry.countDocuments({ booking: b._id, type: 'refund' }), 1);
});

test('12. refund failures: retried with backoff, never sent twice after a lost answer, and a failed one can be retried by an admin', async () => {
  // a) Razorpay down: retried later.
  const one = await paidBooking(60);
  fake.refundError = Object.assign(new Error('gateway down'), { statusCode: 503 });
  try {
    await call('PATCH', `/bookings/${one.b._id}/cancel`, {}, one.u.token);
  } finally {
    fake.refundError = null;
  }
  let r = await Refund.findOne({ booking: one.b._id }).lean();
  assert.deepEqual([r.status, r.attempts], ['pending', 1]);
  assert.ok(r.nextAttemptAt > new Date(), 'waits before trying again');
  await refunds.sweep(new Date(Date.now() + 3 * MIN));
  r = await Refund.findById(r._id).lean();
  assert.equal(r.status, 'processed');
  assert.equal((await fresh(one.b._id)).refund.status, 'refunded');

  // b) Razorpay made the refund but the answer was lost (timeout): the retry adopts it.
  const two = await paidBooking(60);
  fake.failAfterCreate = true;
  try {
    await call('PATCH', `/bookings/${two.b._id}/cancel`, {}, two.u.token);
  } finally {
    fake.failAfterCreate = false;
  }
  assert.equal((await Refund.findOne({ booking: two.b._id }).lean()).status, 'pending');
  await refunds.sweep(new Date(Date.now() + 3 * MIN));
  assert.equal(fake.refundsOf(two.gp.id).length, 1, 'one refund at Razorpay, not two');
  assert.equal((await Refund.findOne({ booking: two.b._id }).lean()).status, 'processed');

  // c) It keeps failing: given up after the last attempt (for a person), then retried by an admin.
  const three = await paidBooking(60);
  fake.refundError = Object.assign(new Error('Refunds are disabled for this account'), { statusCode: 400 });
  try {
    await call('PATCH', `/bookings/${three.b._id}/cancel`, {}, three.u.token);
    const id = (await Refund.findOne({ booking: three.b._id }).lean())._id;
    await Refund.updateOne({ _id: id }, { attempts: refunds.MAX_ATTEMPTS });
    await refunds.sweep(new Date(Date.now() + 7 * 3600000));
  } finally {
    fake.refundError = null;
  }
  const failed = await Refund.findOne({ booking: three.b._id }).lean();
  assert.equal(failed.status, 'failed');
  assert.equal((await fresh(three.b._id)).refund.status, 'failed');
  const p = await Payment.findOne({ razorpayPaymentId: three.gp.id }).lean();
  assert.equal(p.amountRefundPending, 0, 'the money is free to refund again');
  const admin = require('../src/modules/admin/admin.payments');
  const retried = await admin.retryRefund(String(failed._id));
  assert.equal(retried.refund.status, 'processed');
  const again = await admin.retryRefund(String(failed._id)).catch((e) => e);
  assert.equal(
    again.refund?._id ? String(again.refund._id) : null,
    String(retried.refund._id),
    'retrying twice = one retry'
  );
  assert.equal((await fresh(three.b._id)).refund.status, 'refunded');
  assert.equal(fake.refundsOf(three.gp.id).length, 1);

  // d) Razorpay processes a refund after we had given up on it: counted once, late.
  const four = await paidBooking(60);
  fake.refundStatus = 'pending';
  try {
    await call('PATCH', `/bookings/${four.b._id}/cancel`, {}, four.u.token);
  } finally {
    fake.refundStatus = 'processed';
  }
  const pending = await Refund.findOne({ booking: four.b._id });
  await Refund.updateOne({ _id: pending._id }, { attempts: refunds.MAX_ATTEMPTS });
  const atGateway = fake.refundsOf(four.gp.id)[0];
  await webhook('refund.failed', { ...atGateway, status: 'failed' });
  assert.equal((await Refund.findById(pending._id).lean()).status, 'failed');
  atGateway.status = 'processed';
  await webhook('refund.processed', atGateway);
  await webhook('refund.processed', atGateway, { eventId: 'evt_late_again' });
  const late = await Payment.findOne({ razorpayPaymentId: four.gp.id }).lean();
  assert.deepEqual([late.amountRefunded, late.status], [2000000, 'refunded'], 'counted exactly once');
  assert.equal((await fresh(four.b._id)).refund.status, 'refunded');
});

test('13. partial refunds: the cancellation fee is kept; admin refunds are capped and idempotent', async () => {
  // 20 days out: 50% upfront rule; cancelling now refunds 50% of the price minus nothing extra.
  const { u, b, gp } = await paidBooking(20);
  assert.equal(b.paymentPlan.policy.quote.rule, 'departure', 'the 15–30 day rule decided the minimum');
  const q = (await call('GET', `/bookings/${b._id}/cancel-quote`, null, u.token)).data;
  assert.deepEqual([q.refundPercent, q.feePaise, q.refundPaise], [50, 1000000, 1000000]);
  await call('PATCH', `/bookings/${b._id}/cancel`, { expectRefundPaise: q.refundPaise }, u.token);
  const p = await Payment.findOne({ razorpayPaymentId: gp.id }).lean();
  assert.deepEqual([p.status, p.amountRefunded], ['partially_refunded', 1000000]);
  assert.equal(
    fake.refundsOf(gp.id).reduce((s, r) => s + r.amount, 0),
    1000000
  );

  // Admin goodwill refund on another booking: same key twice = one refund; more than is left = refused.
  const other = await paidBooking(60);
  const admin = require('../src/modules/admin/admin.payments');
  const pay = await Payment.findOne({ razorpayPaymentId: other.gp.id });
  const first = await admin.refundPayment(String(pay._id), { amountPaise: 150000, key: 'goodwill-1' });
  const repeat = await admin.refundPayment(String(pay._id), { amountPaise: 150000, key: 'goodwill-1' });
  assert.equal(String(first.refund._id), String(repeat.refund._id));
  assert.equal(first.payment.status, 'partially_refunded');
  const tooMuch = await admin
    .refundPayment(String(pay._id), { amountPaise: 2000000, key: 'goodwill-2' })
    .catch((e) => e);
  assert.equal(tooMuch.code, 'OVER_REFUND');
  assert.equal(
    fake.refundsOf(other.gp.id).reduce((s, r) => s + r.amount, 0),
    150000
  );
  // Cancelling it afterwards refunds what's left of the money, not the full price again.
  await call('PATCH', `/bookings/${other.b._id}/cancel`, {}, other.u.token);
  const done = await fresh(other.b._id);
  assert.equal(done.refund.amountPaise, 2000000 - 150000);
  assert.equal(
    fake.refundsOf(other.gp.id).reduce((s, r) => s + r.amount, 0),
    2000000
  );
});

// ── 14–15. Hold expiry and late payments ────────────────────────────

test('14. an unpaid hold expires: seats and points back, the payment closed', async () => {
  const trip = await makeTrip({ seats: 4 });
  const u = await newUser();
  await User.updateOne({ _id: u.user._id }, { referralPoints: 500 });
  const b = (await book(u, trip, { referralPointsUsed: 500 })).data;
  assert.equal(b.referralPointsUsed, 500);
  assert.equal((await User.findById(u.user._id).lean()).referralPoints, 0);
  assert.equal(await seatsLeft(trip), 2);
  await tripPayments.expireHolds(new Date(Date.now() + 11 * MIN));
  const after = await fresh(b._id);
  assert.deepEqual([after.status, after.cancelReason], ['cancelled', 'hold_expired']);
  assert.equal(await seatsLeft(trip), 4);
  assert.equal((await User.findById(u.user._id).lean()).referralPoints, 500, 'points given back');
  assert.equal((await Payment.findById(b.checkout.paymentId).lean()).status, 'expired');
  await tripPayments.expireHolds(new Date(Date.now() + 30 * MIN));
  assert.equal(await seatsLeft(trip), 4, 'never released twice');
});

test('15. money that arrives after the hold expired: re-booked if seats are free, refunded if not', async () => {
  const trip = await makeTrip({ seats: 2 });
  const u = await newUser();
  const b = (await book(u, trip)).data;
  await tripPayments.expireHolds(new Date(Date.now() + 11 * MIN));
  assert.equal((await fresh(b._id)).status, 'cancelled');
  await webhook('payment.captured', fake.pay(b.checkout.orderId));
  const revived = await fresh(b._id);
  assert.equal(revived.status, 'confirmed', 'seats were still free: booked again');
  assert.equal(await seatsLeft(trip), 0);

  // Same again, but someone else took the seats meanwhile.
  const trip2 = await makeTrip({ seats: 2 });
  const late = await newUser();
  const lb = (await book(late, trip2)).data;
  await tripPayments.expireHolds(new Date(Date.now() + 11 * MIN));
  const winner = await newUser();
  const wb = (await book(winner, trip2)).data;
  await payInApp(winner, wb.checkout);
  const gp = fake.pay(lb.checkout.orderId);
  await webhook('payment.captured', gp);
  const lost = await fresh(lb._id);
  assert.equal(lost.status, 'cancelled');
  const refund = await Refund.findOne({ razorpayPaymentId: gp.id }).lean();
  assert.deepEqual([refund.reason, refund.amount, refund.status], ['unapplied', 2000000, 'processed']);
  assert.equal(await seatsLeft(trip2), 0, 'never oversold');
  assert.equal(await Booking.countDocuments({ trip: trip2._id, status: 'confirmed' }), 1);
});

// ── 16–17. Seat races ───────────────────────────────────────────────

test('16. the last seat: two travellers at the same moment, exactly one gets it', async () => {
  const trip = await makeTrip({ seats: 2 });
  const [a, b] = [await newUser(), await newUser()];
  const results = await Promise.all([book(a, trip), book(b, trip)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  assert.equal(await seatsLeft(trip), 0);
});

// ── 19. Policy change after booking ─────────────────────────────────

test('19. an agency changing its payment rules never changes bookings already made', async () => {
  const trip = await makeTrip();
  const u = await newUser();
  const b = (await book(u, trip, { paymentOption: 'minimum' })).data;
  await payInApp(u, b.checkout);
  await Trip.updateOne(
    { _id: trip._id },
    { paymentPolicy: { partialEnabled: false, cancellationTiers: [{ minDays: 0, refundPercent: 0 }] } }
  );
  // The old booking keeps its terms: part-paid, balance open, 100% refund tier.
  const kept = await fresh(b._id);
  assert.equal(kept.paymentPlan.minimumPaise, 400000);
  assert.equal((await call('POST', `/bookings/${b._id}/checkout`, { amountPaise: 50000 }, u.token)).status, 200);
  assert.equal((await call('GET', `/bookings/${b._id}/cancel-quote`, null, u.token)).data.refundPercent, 100);
  // New bookings get the new terms.
  const u2 = await newUser();
  const refused = await book(u2, trip, { paymentOption: 'minimum' });
  assert.equal(refused.data.code, 'PAYMENT_OPTION_UNAVAILABLE');
  const full = (await book(u2, trip, { paymentOption: 'full' })).data;
  assert.equal(full.paymentPlan.policy.config.partialEnabled, false);
});

// ── 20. Cancellation with the policy refund ─────────────────────────

test('20. cancelling: a stale quote is refused, the agency refunds everything, an overdue balance cancels with the rules applied', async () => {
  // Traveller, 10 days out (25% tier): the fee is kept from what was paid.
  const { trip, u, b } = await paidBooking(10);
  const q = (await call('GET', `/bookings/${b._id}/cancel-quote`, null, u.token)).data;
  assert.deepEqual([q.refundPercent, q.refundPaise], [25, 500000]);
  const stale = await call('PATCH', `/bookings/${b._id}/cancel`, { expectRefundPaise: q.refundPaise + 100 }, u.token);
  assert.equal(stale.data.code, 'REFUND_CHANGED');
  const done = await call('PATCH', `/bookings/${b._id}/cancel`, { expectRefundPaise: q.refundPaise }, u.token);
  assert.equal(done.data.booking.refund.amountPaise, 500000);
  assert.equal(await seatsLeft(trip), 20);
  assert.equal((await call('PATCH', `/bookings/${b._id}/cancel`, {}, u.token)).status, 400, 'once');

  // The agency cancels: everything paid comes back, whatever the tier.
  const byAgency = await paidBooking(5);
  const cancelled = await tripPayments.cancel(byAgency.b._id, { filter: { agency: agency._id }, by: 'agency' });
  assert.deepEqual([cancelled.refund.percent, cancelled.refund.amountPaise], [100, 2000000]);

  // Balance never paid: after the due date and grace period the booking is
  // cancelled WITH its cancellation rules (the refund comes from the tiers).
  const late = await paidBooking(12, 'minimum');
  assert.equal(late.b.paymentPlan.option, 'minimum');
  assert.equal(await tripPayments.handleOverdue(new Date(Date.now() + DAY)), 0, 'not due yet');
  const dueAt = late.b.paymentPlan.balanceDueAt;
  await tripPayments.handleOverdue(new Date(dueAt.getTime() + 25 * 3600000));
  const overdue = await fresh(late.b._id);
  assert.deepEqual(
    [overdue.status, overdue.cancelledBy, overdue.cancelReason],
    ['cancelled', 'system', 'balance_overdue']
  );
  const expected = tripPayments.cancelQuote(late.b).refundPaise;
  assert.equal(overdue.refund.amountPaise, expected, 'the booking’s own tiers decided the refund');
});

// ── 17. Thousands at once ───────────────────────────────────────────

test('17. 2,000 travellers race for 100 seats: exactly 100 holds, never oversold; paid ones confirm, the rest expire', async () => {
  const trip = await makeTrip({ seats: 100 });
  const people = await User.insertMany(
    Array.from({ length: 2000 }, (_, i) => ({ name: `Load ${i}`, password: `not-a-real-login-${i}` }))
  );
  const body = { tripId: String(trip._id), checkIn: day(60), adults: 1 };
  const results = await Promise.allSettled(people.map((p) => createBooking(p, body)));
  const won = results.filter((r) => r.status === 'fulfilled').map((r) => r.value.booking);
  const lost = results.filter((r) => r.status === 'rejected');
  assert.equal(won.length, 100);
  assert.equal(lost.length, 1900);
  assert.ok(
    lost.every((r) => r.reason.status === 409),
    'everyone else is told it is sold out'
  );
  assert.equal(await seatsLeft(trip), 0);
  assert.equal((await Trip.findById(trip._id).lean()).departures[0].status, 'sold_out');
  assert.equal(await Booking.countDocuments({ trip: trip._id, status: 'pending' }), 100);

  // 60 pay (their webhooks all at once), 40 walk away.
  await Promise.all(
    won.slice(0, 60).map((b) => payments.recordGatewayPayment(fake.pay(b.checkout.orderId), { source: 'webhook' }))
  );
  await tripPayments.expireHolds(new Date(Date.now() + 11 * MIN), { limit: 500 });
  assert.equal(await Booking.countDocuments({ trip: trip._id, status: 'confirmed' }), 60);
  assert.equal(await seatsLeft(trip), 40, 'only the unpaid seats came back');
});

// ── The books balance ───────────────────────────────────────────────

test('after everything: the ledger, payments, bookings and the gateway all agree', async () => {
  const report = await reconcile.audit({ since: startedAt, limit: 5000 });
  assert.deepEqual(report.mismatches, [], JSON.stringify(report.mismatches.slice(0, 5)));
  assert.deepEqual(report.missingIndexes, [], 'every duplicate-blocking index exists');

  // No captured payment at Razorpay that we lost track of.
  for (const gp of fake.pays.values()) {
    if (gp.status !== 'captured') continue;
    const known =
      (await Payment.exists({ razorpayPaymentId: gp.id })) ||
      (await PaymentAttempt.exists({ razorpayPaymentId: gp.id }));
    assert.ok(known, `captured payment ${gp.id} is recorded`);
  }
  // Every captured rupee is either kept by a booking or refunded (or on its way back).
  const all = await Payment.find({ amountCaptured: { $gt: 0 } }).lean();
  for (const p of all) {
    const atGateway = fake
      .refundsOf(p.razorpayPaymentId)
      .filter((r) => r.status !== 'failed')
      .reduce((s, r) => s + r.amount, 0);
    assert.ok(atGateway <= p.amountCaptured, 'never refunded more than was paid');
    assert.equal(p.amountRefunded + p.amountRefundPending, atGateway, `payment ${p._id}: our refunds match Razorpay's`);
  }
  assert.equal(await Payment.countDocuments({ needsApply: true }), 0, 'every capture reached its booking');
});
