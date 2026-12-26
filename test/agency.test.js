// Agency portal: owner-only access, verification gate, visibility, bookings. Run: npm test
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
const sms = require('../src/integrations/sms');

// Capture texted codes instead of sending SMS.
const sent = {};
sms.sendOtpSms = async (phone, code) => {
  sent[phone] = code;
  return { mock: true };
};

let server;
let base;
before(async () => {
  await connectDB();
  await Agency.syncIndexes();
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
const newUser = async (role) => {
  const u = (
    await call('POST', '/auth/signup', {
      name: `Ag ${n}`,
      email: `ag${Date.now()}${n++}@t.dev`,
      password: 'agency-test-1',
    })
  ).data;
  if (role) await call('PATCH', '/auth/account-type', { role }, u.token);
  return u;
};
const GSTIN = '27AAPFU0939F1ZV';
let phoneN = 0;
/** Verifies a fresh phone for this account by OTP and returns profile fields using it. */
const verifiedProfile = async (token, extra = {}) => {
  const phone = `98765${String(10000 + phoneN++).slice(-5)}`;
  assert.equal((await call('POST', '/agency/phone/send-otp', { phone }, token)).status, 200);
  const code = sent[`+91${phone}`];
  assert.equal((await call('POST', '/agency/phone/verify-otp', { phone, code }, token)).status, 200);
  return { name: `Peak Co ${phoneN}`, location: 'Manali', gstin: GSTIN, phone, ...extra };
};
const PROFILE = { name: 'Peak Co', location: 'Manali', phone: '9876543210', gstin: GSTIN };
const TRIP = {
  name: 'Hampta Pass Trek',
  pricePerPerson: 12000,
  duration: 5,
  difficulty: 'moderate',
  itinerary: [{ title: 'Manali to Chika' }],
};

test('only agency accounts can use the portal', async () => {
  const traveller = await newUser('traveler');
  assert.equal((await call('GET', '/agency/me')).status, 401);
  assert.equal((await call('PUT', '/agency/me', PROFILE, traveller.token)).status, 403);
  assert.equal((await call('POST', '/agency/trips', TRIP, traveller.token)).status, 403);
});

test('agency signs up, drafts trips, goes live once verified', async () => {
  const owner = await newUser('agency');
  assert.equal((await call('GET', '/agency/me', null, owner.token)).data.agency, null);
  assert.equal((await call('POST', '/agency/trips', TRIP, owner.token)).status, 404);

  // Phone must be OTP-verified; GSTIN is optional but must be valid if given.
  assert.equal((await call('PUT', '/agency/me', PROFILE, owner.token)).data.code, 'PHONE_NOT_VERIFIED');
  const fields = await verifiedProfile(owner.token);
  assert.equal((await call('PUT', '/agency/me', { ...fields, gstin: '27AAPFU0939F1ZX' }, owner.token)).status, 400);
  const created = await call('PUT', '/agency/me', { ...fields, isVerified: true, rating: 5 }, owner.token);
  assert.equal(created.status, 200);
  assert.equal(created.data.isVerified, false); // can't self-verify
  assert.equal(created.data.rating, 0);
  const agencyId = created.data._id;

  // Hidden from travellers until verified, but the owner can preview it.
  assert.equal((await call('GET', `/agencies/${agencyId}`)).status, 404);
  assert.equal((await call('GET', `/agencies/${agencyId}`, null, owner.token)).status, 200);
  assert.equal(
    (await call('GET', '/agencies?limit=100')).data.some((a) => a._id === agencyId),
    false
  );

  assert.equal((await call('POST', '/agency/trips', { ...TRIP, pricePerPerson: -5 }, owner.token)).status, 400);
  assert.equal((await call('POST', '/agency/trips', { ...TRIP, status: 'live' }, owner.token)).status, 403);
  const trip = (
    await call('POST', '/agency/trips', { ...TRIP, agency: '000000000000000000000000', isFeatured: true }, owner.token)
  ).data;
  assert.equal(trip.agency, agencyId);
  assert.equal(trip.status, 'draft');
  assert.equal(trip.isFeatured, false);

  const traveller = await newUser('traveler');
  assert.equal((await call('GET', `/trips/${trip._id}`)).status, 404);
  assert.equal(
    (await call('POST', '/bookings', { tripId: trip._id, checkIn: '2027-03-01' }, traveller.token)).status,
    409
  );

  // We verify it; now it can publish.
  await Agency.updateOne({ _id: agencyId }, { isVerified: true, payout: { status: 'verified' } });
  // No itinerary, no publishing: travellers always get a day-by-day plan.
  const noPlan = { ...TRIP, name: 'No Plan Trek', itinerary: [] };
  assert.equal((await call('POST', '/agency/trips', { ...noPlan, status: 'live' }, owner.token)).status, 400);
  const draft = (await call('POST', '/agency/trips', noPlan, owner.token)).data;
  assert.equal(draft.status, 'draft'); // a draft can wait for its itinerary
  assert.equal((await call('PATCH', `/agency/trips/${draft._id}`, { status: 'live' }, owner.token)).status, 400);
  await call('PATCH', `/agency/trips/${draft._id}`, { status: 'paused' }, owner.token); // keep it off the agency page

  assert.equal((await call('PATCH', `/agency/trips/${trip._id}`, { status: 'live' }, owner.token)).status, 200);
  // A live trip can't have all its days removed either.
  assert.equal((await call('PATCH', `/agency/trips/${trip._id}`, { itinerary: [] }, owner.token)).status, 400);
  const page = (await call('GET', `/agencies/${agencyId}`)).data;
  assert.equal(page.trips.length, 1);
  assert.equal(page.agency.startingPrice, 12000);
  assert.equal(page.agency.phone, undefined); // private
  assert.equal((await call('GET', `/trips/${trip._id}`)).data.trip.agency.owner, undefined);

  assert.equal((await call('POST', '/bookings', { tripId: trip._id, checkIn: '2027-03-01' }, owner.token)).status, 400); // own trip
  const booked = await call(
    'POST',
    '/bookings',
    { tripId: trip._id, checkIn: '2027-03-01', adults: 2 },
    traveller.token
  );
  assert.equal(booked.status, 201);
  const list = (await call('GET', '/agency/bookings', null, owner.token)).data;
  assert.equal(list.length, 1);
  assert.equal(list[0].user.email, undefined);
  const dash = (await call('GET', '/agency/me', null, owner.token)).data;
  assert.equal(dash.stats.upcomingBookings, 1);
  assert.equal(dash.stats.upcomingTravellers, 2);
  assert.equal(dash.agency.phone, `+91${fields.phone}`);
  assert.equal(dash.agency.phoneVerified, true); // owner sees own private fields

  // Another agency can't see or touch any of it.
  const rival = await newUser('agency');
  await call('PUT', '/agency/me', await verifiedProfile(rival.token, { name: 'Rival Co' }), rival.token);
  assert.equal((await call('PATCH', `/agency/trips/${trip._id}`, { name: 'Hacked' }, rival.token)).status, 404);
  assert.equal((await call('PATCH', `/agency/bookings/${booked.data._id}/cancel`, null, rival.token)).status, 404);
  assert.equal((await call('GET', '/agency/bookings?scope=all', null, rival.token)).data.length, 0);

  // Owner calls off the booking; the traveller is told.
  assert.equal((await call('PATCH', `/agency/bookings/${booked.data._id}/cancel`, null, owner.token)).status, 200);
  assert.equal((await call('PATCH', `/agency/bookings/${booked.data._id}/cancel`, null, owner.token)).status, 400);
  const notes = (await call('GET', '/notifications', null, traveller.token)).data;
  const items = notes.notifications || notes;
  assert.ok(items.some((x) => x.type === 'booking_cancelled'));

  // Pause hides it again.
  await call('PATCH', `/agency/trips/${trip._id}`, { status: 'paused' }, owner.token);
  assert.equal((await call('GET', `/agencies/${agencyId}`)).data.trips.length, 0);
});

test('search input is treated as text, not a pattern', async () => {
  assert.equal((await call('GET', '/explore/search?q=' + encodeURIComponent('(a+)+$'))).status, 200);
  assert.equal((await call('GET', '/agencies?search=' + encodeURIComponent('.*'))).status, 200);
});

test('phone OTP: wrong codes, expiry by attempts, resend cooldown, no cross-account reuse', async () => {
  const a = await newUser('agency');
  const b = await newUser('agency');
  assert.equal((await call('POST', '/agency/phone/send-otp', { phone: '12345' }, a.token)).status, 400);
  assert.equal((await call('POST', '/agency/phone/send-otp', { phone: '9123456780' }, a.token)).status, 200);
  assert.equal((await call('POST', '/agency/phone/send-otp', { phone: '9123456780' }, a.token)).status, 429); // cooldown
  const code = sent['+919123456780'];
  const wrong = code === '000000' ? '111111' : '000000';
  // b can't use a's code.
  assert.equal((await call('POST', '/agency/phone/verify-otp', { phone: '9123456780', code }, b.token)).status, 400);
  for (let i = 0; i < 5; i += 1)
    await call('POST', '/agency/phone/verify-otp', { phone: '9123456780', code: wrong }, a.token);
  // Burnt after 5 wrong tries: even the right code fails now.
  const burnt = await call('POST', '/agency/phone/verify-otp', { phone: '9123456780', code }, a.token);
  assert.equal(burnt.data.code, 'OTP_EXPIRED');
  // b never verified that number, so b can't put it on a profile.
  const res = await call('PUT', '/agency/me', { ...PROFILE, phone: '9123456780' }, b.token);
  assert.equal(res.data.code, 'PHONE_NOT_VERIFIED');
});

test('cover styles: several allowed, mountains only', async () => {
  const owner = await newUser('agency');
  const fields = await verifiedProfile(owner.token);
  assert.equal((await call('PUT', '/agency/me', { ...fields, imageTypes: ['beach'] }, owner.token)).status, 400);
  const saved = (await call('PUT', '/agency/me', { ...fields, imageTypes: ['snow', 'valley', 'snow'] }, owner.token))
    .data;
  assert.deepEqual(saved.imageTypes, ['snow', 'valley']);
  assert.equal(saved.imageType, 'snow');
});

test('full trip listing: batches, room-sharing prices, GST, day 0, packing list', async () => {
  const owner = await newUser('agency');
  await call('PUT', '/agency/me', await verifiedProfile(owner.token), owner.token);
  const me = (await call('GET', '/agency/me', null, owner.token)).data.agency;
  await Agency.updateOne({ _id: me._id }, { isVerified: true, payout: { status: 'verified' } });
  const traveller = await newUser('traveler');

  const LISTING = {
    name: 'Manali Sissu Kasol Kheerganga',
    duration: 5,
    nights: 4,
    originalPrice: 13999,
    occupancyPricing: [
      { occupancy: 'double', pricePerPerson: 14999 },
      { occupancy: 'quad', pricePerPerson: 11999 },
      { occupancy: 'triple', pricePerPerson: 12999 },
    ],
    gstPercent: 5,
    startPoint: 'Delhi',
    endPoint: 'Delhi',
    pickupPoint: 'Majnu Ka Tilla',
    tags: ['Trekking', 'Camping', 'Hotel stay', 'Hacking'],
    packingList: ['Trekking shoes', 'Rain cover'],
    notes: 'Itinerary may change with weather.',
    cancellationPolicy: '30+ days before: full refund',
    dayZero: true,
    itinerary: [
      { title: 'Delhi to Manali | Overnight journey', meals: [] },
      { title: 'Manali arrival', meals: ['dinner', 'dinner', 'snacks'], stay: 'Hotel, Manali' },
    ],
    departures: [
      { start: '2027-03-12', end: '2027-03-18' },
      { start: '2027-03-05', end: '2027-03-11', seatsLeft: 6, status: 'filling_fast' },
      { start: '2027-03-19', end: '2027-03-25', status: 'sold_out' },
      { start: '2020-01-01', end: '2020-01-07' }, // already over: dropped
    ],
    status: 'live',
  };
  const bad = async (patch) => (await call('POST', '/agency/trips', { ...LISTING, ...patch }, owner.token)).status;
  assert.equal(await bad({ originalPrice: 9000 }), 400); // strike price must be higher
  assert.equal(await bad({ nights: 7 }), 400);
  assert.equal(await bad({ gstPercent: 7 }), 400);
  assert.equal(await bad({ departures: [{ start: '2027-03-12', end: '2027-03-01' }] }), 400);
  assert.equal(
    await bad({
      occupancyPricing: [
        { occupancy: 'quad', pricePerPerson: 9000 },
        { occupancy: 'quad', pricePerPerson: 9500 },
      ],
    }),
    400
  );

  const created = await call('POST', '/agency/trips', LISTING, owner.token);
  assert.equal(created.status, 201);
  const t = created.data.trip || created.data;
  assert.equal(t.pricePerPerson, 11999); // cheapest sharing option
  assert.deepEqual(
    t.occupancyPricing.map((o) => o.occupancy),
    ['quad', 'triple', 'double']
  );
  assert.deepEqual(t.tags, ['Trekking', 'Camping', 'Hotel stay']);
  assert.equal(t.departures.length, 3);
  assert.equal(t.departures[0].status, 'filling_fast');
  assert.equal(t.nextSlot.slice(0, 10), '2027-03-05');
  assert.deepEqual(
    t.itinerary.map((d) => d.day),
    [0, 1]
  );
  assert.deepEqual(t.itinerary[1].meals, ['dinner']);

  // Booking: only on a batch, never a sold-out one; sharing price + GST charged.
  const book = (body) => call('POST', '/bookings', { tripId: t._id, adults: 2, ...body }, traveller.token);
  assert.equal((await book({ checkIn: '2027-03-06' })).status, 400);
  assert.equal((await book({ checkIn: '2027-03-19' })).status, 409);
  const ok = await book({ checkIn: '2027-03-12', occupancy: 'triple' });
  assert.equal(ok.status, 201);
  const b = ok.data.booking || ok.data;
  assert.equal(b.taxAmount, Math.round(12999 * 2 * 0.05));
  assert.equal(b.platformFee, 0); // no TripTape fee at launch
  assert.equal(b.platformFeePercent, 0);
  assert.equal(b.totalAmount, 12999 * 2 + b.taxAmount); // = what the app shows
  assert.equal((await call('GET', `/trips/${t._id}`)).data.trip.platformFeePercent, 0);
  assert.equal(b.checkOut.slice(0, 10), '2027-03-18');
});

test('pricing: one formula; the TripTape fee is a setting (0% now)', () => {
  const env = require('../src/config/env');
  const { quote } = require('../src/modules/booking/pricing');
  const trip = { pricePerPerson: 8000, gstPercent: 5, occupancyPricing: [{ occupancy: 'quad', pricePerPerson: 8000 }] };
  assert.deepEqual(
    [quote(trip, { occupancy: 'quad', adults: 2 })].map((q) => [q.platformFee, q.taxAmount, q.totalAmount])[0],
    [0, 800, 16800]
  );
  const was = env.pricing.platformFeePercent;
  env.pricing.platformFeePercent = 5; // a future commission
  try {
    const q = quote(trip, { occupancy: 'quad', adults: 2, pointsAvailable: 100, pointsRequested: 500 });
    assert.equal(q.platformFee, 800);
    assert.equal(q.pointsDiscount, 100); // never more than the balance
    assert.equal(q.totalAmount, 16000 + 800 + 800 - 100);
  } finally {
    env.pricing.platformFeePercent = was;
  }
});

test('seats count down on booking, sell out, and come back on cancel', async () => {
  const owner = await newUser('agency');
  await call('PUT', '/agency/me', await verifiedProfile(owner.token), owner.token);
  const me = (await call('GET', '/agency/me', null, owner.token)).data.agency;
  await Agency.updateOne({ _id: me._id }, { isVerified: true, payout: { status: 'verified' } });
  const t = (
    await call(
      'POST',
      '/agency/trips',
      {
        name: 'Seat Test Trek',
        duration: 3,
        pricePerPerson: 5000,
        itinerary: [{ title: 'Day one' }],
        status: 'live',
        departures: [
          { start: '2027-05-01', end: '2027-05-03', seatsLeft: 3 },
          { start: '2027-05-08', end: '2027-05-10' }, // no count: unlimited
        ],
      },
      owner.token
    )
  ).data;
  const trip = t.trip || t;
  const a = await newUser('traveler');
  const b = await newUser('traveler');
  const book = (u, adults, checkIn = '2027-05-01') =>
    call('POST', '/bookings', { tripId: trip._id, checkIn, adults }, u.token);
  const batch = async (i = 0) => (await call('GET', `/trips/${trip._id}`)).data.trip.departures[i];

  const first = await book(a, 2);
  assert.equal(first.status, 201);
  assert.equal((await batch()).seatsLeft, 1);
  const tooMany = await book(b, 2);
  assert.equal(tooMany.status, 409);
  assert.match(tooMany.data.message, /Only 1 seat left/);
  assert.equal((await book(b, 1)).status, 201);
  assert.deepEqual([(await batch()).seatsLeft, (await batch()).status], [0, 'sold_out']);
  assert.equal((await call('GET', `/trips/${trip._id}`)).data.trip.nextSlot.slice(0, 10), '2027-05-08');
  assert.equal((await book(b, 5, '2027-05-08')).status, 201); // unlimited batch

  // Traveller cancels: seats return, batch reopens, agency is told.
  const id = (first.data.booking || first.data)._id;
  assert.equal((await call('PATCH', `/bookings/${id}/cancel`, null, a.token)).status, 200);
  assert.equal((await call('PATCH', `/bookings/${id}/cancel`, null, a.token)).status, 400); // no double refund
  assert.deepEqual([(await batch()).seatsLeft, (await batch()).status], [2, 'open']);
  await new Promise((r) => setTimeout(r, 100)); // notification is fire-and-forget
  const inbox = (await call('GET', '/notifications', null, owner.token)).data;
  assert.ok((inbox.notifications || inbox).some((x) => x.type === 'traveller_cancelled'));
});

test('agencies cannot post tapes; trip photos must be their own uploads', async () => {
  const owner = await newUser('agency');
  await call('PUT', '/agency/me', await verifiedProfile(owner.token), owner.token);
  assert.equal((await call('POST', '/media/upload-url', { contentType: 'video/mp4' }, owner.token)).status, 403);

  const traveller = await newUser('traveler');
  assert.equal(
    (await call('POST', '/media/trip-photo-upload-url', { contentType: 'image/jpeg', size: 1000 }, traveller.token))
      .status,
    403
  );
  const up = await call('POST', '/media/trip-photo-upload-url', { contentType: 'image/jpeg', size: 1000 }, owner.token);
  assert.equal(up.status, 200);
  assert.equal(
    (await call('POST', '/media/trip-photo-upload-url', { contentType: 'image/gif', size: 1000 }, owner.token)).status,
    400
  );
  const photoTrip = { name: 'Photo Trek', duration: 2, pricePerPerson: 3000 };
  const post = (photos) => call('POST', '/agency/trips', { ...photoTrip, photos }, owner.token);
  assert.equal((await post(['https://evil.example/x.jpg'])).status, 400);
  assert.equal(
    (await post([up.data.publicUrl.replace(String(owner.user._id), String(traveller.user._id))])).status,
    400
  );
  assert.equal((await post(Array.from({ length: 11 }, () => up.data.publicUrl))).status, 400);
  const ok = await post([up.data.publicUrl]);
  assert.equal(ok.status, 201);
  assert.deepEqual((ok.data.trip || ok.data).photos, [up.data.publicUrl]);
});

test('reviews: no open comment box; the agency replies to real ratings', async () => {
  const Booking = require('../src/modules/booking/booking.model');
  const Trip = require('../src/modules/trips/trip.model');
  const owner = await newUser('agency');
  await call('PUT', '/agency/me', await verifiedProfile(owner.token), owner.token);
  const me = (await call('GET', '/agency/me', null, owner.token)).data.agency;
  await Agency.updateOne({ _id: me._id }, { isVerified: true, payout: { status: 'verified' } });
  const trip = await Trip.create({ name: 'Reply Trek', agency: me._id, pricePerPerson: 4000, duration: 2 });
  const traveller = await newUser('traveler');
  const past = new Date(Date.now() - 864e5);
  const booking = await Booking.create({
    user: traveller.user._id,
    trip: trip._id,
    agency: me._id,
    checkIn: new Date(past - 2 * 864e5),
    checkOut: past,
    totalAmount: 4000,
    status: 'completed',
  });

  assert.equal((await call('POST', `/reviews/agency/${me._id}`, { text: 'hi' }, traveller.token)).status, 404);
  const rated = await call('PUT', `/reviews/booking/${booking._id}`, { stars: 4, text: 'Good' }, traveller.token);
  const ratingId = rated.data.rating._id;

  const rival = await newUser('agency');
  assert.equal((await call('PUT', `/reviews/ratings/${ratingId}/reply`, { text: 'x' }, rival.token)).status, 404);
  assert.equal((await call('PUT', `/reviews/ratings/${ratingId}/reply`, { text: 'x' }, traveller.token)).status, 403);
  const r = await call('PUT', `/reviews/ratings/${ratingId}/reply`, { text: 'Thanks for coming!' }, owner.token);
  assert.equal(r.status, 200);
  const page = (await call('GET', `/reviews/agency/${me._id}/ratings`)).data;
  assert.equal(page.ratings[0].reply.text, 'Thanks for coming!');
  await call('PUT', `/reviews/ratings/${ratingId}/reply`, { text: '' }, owner.token);
  assert.equal((await call('GET', `/reviews/agency/${me._id}/ratings`)).data.ratings[0].reply, undefined);
});

test('cancelling takes back the referral reward (no book-then-cancel farming)', async () => {
  const User = require('../src/modules/users/user.model');
  const Trip = require('../src/modules/trips/trip.model');
  const owner = await newUser('agency');
  await call('PUT', '/agency/me', await verifiedProfile(owner.token), owner.token);
  const me = (await call('GET', '/agency/me', null, owner.token)).data.agency;
  await Agency.updateOne({ _id: me._id }, { isVerified: true, payout: { status: 'verified' } });
  const trip = await Trip.create({ name: 'Referral Trek', agency: me._id, pricePerPerson: 10000, duration: 2 });
  const creator = await newUser('traveler');
  const booker = await newUser('traveler');
  const booked = await call(
    'POST',
    '/bookings',
    { tripId: trip._id, checkIn: '2027-06-01', referredBy: creator.user._id },
    booker.token
  );
  assert.equal(booked.status, 201);
  const { tapeReward, referralReward } = require('../src/modules/booking/rewards');
  const mine = booked.data.booking || booked.data;
  // The booker sees what their own tape can earn (in ₹), never the referrer's cut or any rate.
  assert.equal(mine.rewards.tape, tapeReward(10000));
  assert.equal(mine.rewards.referral, undefined);
  const pts = async () => (await User.findById(creator.user._id).lean()).referralPoints || 0;
  assert.equal(await pts(), referralReward(10000));
  assert.ok((await pts()) > 0);
  const id = (booked.data.booking || booked.data)._id;
  assert.equal((await call('PATCH', `/bookings/${id}/cancel`, null, booker.token)).status, 200);
  assert.equal(await pts(), 0);
  assert.equal((await User.findById(booker.user._id).lean()).stats.trips, 0);
});

test('business names are unique, partner ID is given once, what you run is fixed', async () => {
  const a = await newUser('agency');
  const b = await newUser('agency');
  const first = await call(
    'PUT',
    '/agency/me',
    await verifiedProfile(a.token, { name: 'Snow Peak Hostels', kinds: ['stays'] }),
    a.token
  );
  assert.equal(first.status, 200);
  assert.match(first.data.code, /^TT-[2-9A-HJKMNP-Z]{6}$/);

  // Same name, different case/spacing/punctuation: taken.
  const dup = await call('PUT', '/agency/me', await verifiedProfile(b.token, { name: 'snow-peak  hostels!' }), b.token);
  assert.equal(dup.status, 409);
  assert.equal(dup.data.code, 'NAME_TAKEN');

  // Re-saving your own name is fine; the ID and "what you run" don't change.
  const again = await call('PUT', '/agency/me', { name: 'Snow Peak Hostels', kinds: ['trips'] }, a.token);
  assert.equal(again.status, 200);
  assert.equal(again.data.code, first.data.code);
  assert.deepEqual(again.data.kinds, ['stays']);
});

test('chat with a business: the customer sees the business, the owner sees the customer', async () => {
  const owner = await newUser('agency');
  await call('PUT', '/agency/me', await verifiedProfile(owner.token, { name: 'Hill Hostel Co' }), owner.token);
  const me = (await call('GET', '/agency/me', null, owner.token)).data.agency;
  await Agency.updateOne({ _id: me._id }, { isVerified: true });
  // The customer is itself a business account here (like "agency 3" messaging a hostel).
  const customer = await newUser('agency');

  const opened = await call('POST', '/chat/conversations', { agencyId: me._id }, customer.token);
  assert.equal(opened.status, 200, JSON.stringify(opened.data));
  assert.equal(opened.data.conversation.other.name, 'Hill Hostel Co', 'customer sees the business');
  assert.equal(String(opened.data.conversation.agency._id), String(me._id));

  const convId = opened.data.conversation._id;
  await call(
    'POST',
    `/chat/conversations/${convId}/messages`,
    { text: 'Hi, beds free?', clientId: `c-${Date.now()}` },
    customer.token
  );

  const ownerInbox = (await call('GET', '/chat/conversations', null, owner.token)).data.conversations;
  const row = ownerInbox.find((c) => String(c._id) === String(convId));
  assert.ok(row, 'owner has the chat');
  assert.equal(row.other.name, customer.user.name, 'owner sees the customer, not their own business');
  assert.equal(row.agency, null);
  assert.equal(row.other.isVerified, false, 'no business tick on a customer');

  // The customer's own inbox still shows the business.
  const custRow = (await call('GET', '/chat/conversations', null, customer.token)).data.conversations.find(
    (c) => String(c._id) === String(convId)
  );
  assert.equal(custRow.other.name, 'Hill Hostel Co');
});

test('chat between two partners: each sees the other as their approved business', async () => {
  const hostel = await newUser('agency');
  await call('PUT', '/agency/me', await verifiedProfile(hostel.token, { name: 'Ridge Hostel' }), hostel.token);
  const hostelBiz = (await call('GET', '/agency/me', null, hostel.token)).data.agency;
  await Agency.updateOne({ _id: hostelBiz._id }, { isVerified: true, kinds: ['stays'] });

  const tripCo = await newUser('agency');
  await call('PUT', '/agency/me', await verifiedProfile(tripCo.token, { name: 'Peak Trips' }), tripCo.token);
  const tripBiz = (await call('GET', '/agency/me', null, tripCo.token)).data.agency;

  const opened = await call('POST', '/chat/conversations', { agencyId: hostelBiz._id }, tripCo.token);
  const convId = opened.data.conversation._id;
  const ownerRow = async () =>
    (await call('GET', '/chat/conversations', null, hostel.token)).data.conversations.find(
      (c) => String(c._id) === String(convId)
    );

  // Not approved yet: shown as a plain customer (its page is hidden, no borrowed tick).
  let row = await ownerRow();
  assert.equal(row.agency, null);
  assert.equal(row.other.isVerified, false);
  assert.equal((await call('GET', `/users/${tripCo.user._id}/public`)).data.business, null);

  await Agency.updateOne({ _id: tripBiz._id }, { isVerified: true });
  row = await ownerRow();
  assert.equal(row.other.name, 'Peak Trips', 'hostel sees the trip business, not the person');
  assert.equal(row.other.isVerified, true, 'with its tick');
  assert.equal(String(row.agency._id), String(tripBiz._id), 'tap opens its business page');
  assert.deepEqual(row.agency.kinds, ['trips']);

  // The trip business still sees the hostel (the business the chat is about).
  const mine = (await call('GET', '/chat/conversations', null, tripCo.token)).data.conversations.find(
    (c) => String(c._id) === String(convId)
  );
  assert.equal(mine.other.name, 'Ridge Hostel');
  assert.deepEqual(mine.agency.kinds, ['stays']);

  // Opening the person's profile points to the business page instead.
  const profile = (await call('GET', `/users/${tripCo.user._id}/public`)).data;
  assert.equal(String(profile.business._id), String(tripBiz._id));
  assert.equal(profile.business.isVerified, true);
});
