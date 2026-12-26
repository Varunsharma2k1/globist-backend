// Test payments on the staging server (the "TripTape Test" app's server).
//
// Staging runs with NODE_ENV=production and APP_ENV=staging. With no Razorpay
// keys it uses pretend payments: the app shows "Test payment", and
// POST /payments/mock/confirm stands in for Razorpay. That must work on
// staging, and must never work on the real production server.
// Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { MongoMemoryServer } = require('mongodb-memory-server');

const DAY = 86400000;

let mongod;
let server;
let base;
let env;
let Trip;
let Agency;
let Booking;
let disconnectDB;

before(async () => {
  // Production mode refuses the built-in in-memory database, so start one
  // ourselves and hand it over as MONGO_URI, like a real database.
  mongod = await MongoMemoryServer.create();

  // Exactly what render.yaml gives triptape-api-staging, with no Razorpay keys.
  // A blank value also stops dotenv filling it in from your local .env.
  Object.assign(process.env, {
    NODE_ENV: 'production',
    APP_ENV: 'staging',
    JWT_SECRET: 'x'.repeat(48),
    MONGO_URI: mongod.getUri(),
    SMTP_HOST: 'smtp.example.com',
    SMTP_USER: 'user',
    SMTP_PASS: 'pass',
    REDIS_URL: '',
    SEED_ON_EMPTY: 'false',
    RATE_LIMIT_AUTH_MAX: '1000',
    RAZORPAY_KEY_ID: '',
    RAZORPAY_KEY_SECRET: '',
    RAZORPAY_WEBHOOK_SECRET: '',
    TRIPS_PAY_ONLINE: 'true',
    STAYS_PAY_ONLINE: 'true',
  });

  // Loaded only now, so they read the settings above.
  env = require('../src/config/env');
  const app = require('../src/app');
  const mongo = require('../src/infra/mongo');
  disconnectDB = mongo.disconnectDB;
  Trip = require('../src/modules/trips/trip.model');
  Agency = require('../src/modules/trips/agency.model');
  Booking = require('../src/modules/booking/booking.model');

  await mongo.connectDB();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
});

after(async () => {
  server.close();
  await disconnectDB();
  await mongod.stop();
});

async function call(method, path, body, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

/** A date `offset` days from today (India time), as YYYY-MM-DD. */
function day(offset) {
  return new Date(Date.now() + 5.5 * 3600000 + offset * DAY).toISOString().slice(0, 10);
}

/** A traveller who has booked a ₹10,000 trip for 2 and is now at checkout. */
async function bookTrip() {
  const signup = await call('POST', '/auth/signup', {
    name: 'Varun Test',
    email: `staging${Date.now()}${Math.random()}@t.dev`,
    password: 'staging-test-1',
  });
  assert.equal(signup.status, 201, JSON.stringify(signup.data));
  const user = signup.data;

  const agency = new Agency({ name: 'Staging Treks', location: 'Manali', isVerified: true });
  await agency.save({ validateBeforeSave: false });
  const start = new Date(`${day(60)}T00:00:00.000Z`);
  const trip = new Trip({
    name: 'Hampta Pass',
    agency: agency._id,
    pricePerPerson: 10000,
    duration: 3,
    departures: [{ start, end: new Date(start.getTime() + 3 * DAY), seatsLeft: 10, status: 'open' }],
  });
  await trip.save({ validateBeforeSave: false });

  const booked = await call(
    'POST',
    '/bookings',
    { tripId: String(trip._id), checkIn: day(60), adults: 2, paymentOption: 'full' },
    user.token
  );
  assert.equal(booked.status, 201, JSON.stringify(booked.data));
  return { user, booking: booked.data };
}

test('staging tells the app to use pretend payments, with trips paid online', async () => {
  const config = await call('GET', '/payments/config');
  assert.equal(config.status, 200);
  assert.equal(config.data.gateway, 'mock');
  assert.equal(config.data.trips.online, true);
  assert.equal(config.data.stays.online, true);
});

test('staging: book a trip, pay with the test payment, booking confirmed', async () => {
  const { user, booking } = await bookTrip();
  assert.equal(booking.status, 'pending', 'held while paying');
  assert.equal(booking.checkout.mock, true, 'the app shows "Test payment"');
  assert.equal(booking.checkout.amount, 2000000, '2 seats × ₹10,000, in paise');

  // What the app sends when the tester taps "Pay" in the Test payment box.
  const paid = await call(
    'POST',
    '/payments/mock/confirm',
    { paymentId: booking.checkout.paymentId, bookingId: booking._id, kind: 'trip' },
    user.token
  );
  assert.equal(paid.status, 200, JSON.stringify(paid.data));
  assert.equal(paid.data.payment.status, 'captured');

  const saved = await Booking.findById(booking._id).lean();
  assert.equal(saved.status, 'confirmed');
  assert.equal(saved.payment.status, 'paid');
});

test('the same server, if it were the real production server, refuses pretend payments', async () => {
  const { user, booking } = await bookTrip();
  env.isStaging = false; // what APP_ENV=production (or no APP_ENV) gives
  try {
    const res = await call('POST', '/payments/mock/confirm', { paymentId: booking.checkout.paymentId }, user.token);
    assert.equal(res.status, 404);
  } finally {
    env.isStaging = true;
  }
  const saved = await Booking.findById(booking._id).lean();
  assert.equal(saved.status, 'pending', 'still unpaid');
});
