// Business partner payout KYC: PAN + bank checks, name match, privacy, publish gate. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const Agency = require('../src/modules/trips/agency.model');
const kyc = require('../src/integrations/kyc');

// Fake provider: PANs ending in Z are invalid; account 111111111 is in another name.
const realKyc = { ...kyc };
let calls = 0;
const fakeProvider = () => {
  kyc.verifyPan = async (pan) => {
    calls++;
    return { ok: !pan.endsWith('Z'), name: 'ASHA VERMA', ref: 'p1' };
  };
  kyc.verifyBank = async ({ account }) => {
    calls++;
    const other = account === '111111111';
    return {
      ok: true,
      nameAtBank: other ? 'RAHUL SHAH' : 'ASHA VERMA',
      bankName: 'HDFC BANK',
      nameMatch: other ? 'NO_MATCH' : 'DIRECT_MATCH',
      ref: 'b1',
    };
  };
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
  Object.assign(kyc, realKyc);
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
const partner = async () => {
  const u = (
    await call('POST', '/auth/signup', {
      name: `Pay ${n}`,
      email: `pay${Date.now()}${n++}@t.dev`,
      password: 'payout-test-1',
    })
  ).data;
  await call('PATCH', '/auth/account-type', { role: 'agency' }, u.token);
  await Agency.create({ name: `Biz ${n}`, location: 'Manali', owner: u.user._id, isVerified: false });
  return u;
};
const GOOD = { pan: 'abcpv1234d', accountNumber: '0001 2345 6789', ifsc: 'hdfc0001234' };

test('without provider keys, details are saved for a manual review (never auto-verified)', async () => {
  Object.assign(kyc, realKyc);
  const p = await partner();
  const res = await call('PUT', '/agency/payout', GOOD, p.token);
  assert.equal(res.status, 200);
  assert.equal(res.data.payout.status, 'review');
  assert.equal(res.data.payout.panMasked, '••••••234D');
  assert.equal(res.data.payout.accountLast4, '6789');
  const raw = await Agency.findOne({ owner: p.user._id }).select('+payout.panHash').lean();
  assert.ok(!JSON.stringify(raw).includes('ABCPV1234D'), 'full PAN is never stored');
  assert.ok(!JSON.stringify(raw).includes('000123456789'), 'full account is never stored');
});

test('PAN + bank checked, names must match, PAN locked and unique', async () => {
  fakeProvider();
  const p = await partner();
  assert.equal((await call('PUT', '/agency/payout', { ...GOOD, pan: 'ABCPV12' }, p.token)).data.code, 'INVALID_PAN');
  assert.equal((await call('PUT', '/agency/payout', { ...GOOD, ifsc: 'HDFC1234' }, p.token)).data.code, 'INVALID_IFSC');
  assert.equal(
    (await call('PUT', '/agency/payout', { ...GOOD, pan: 'ABCPV1234Z' }, p.token)).data.code,
    'PAN_NOT_VERIFIED'
  );

  // Account in someone else's name: refused, and we don't say whose.
  const mismatch = await call(
    'PUT',
    '/agency/payout',
    { ...GOOD, pan: 'ABCPV5555D', accountNumber: '111111111' },
    p.token
  );
  assert.equal(mismatch.data.code, 'NAME_MISMATCH');
  assert.ok(!mismatch.data.message.includes('RAHUL') && !mismatch.data.message.includes('ASHA'));

  const ok = await call('PUT', '/agency/payout', { ...GOOD, pan: 'ABCPV5555D' }, p.token);
  assert.equal(ok.data.payout.status, 'verified');
  assert.equal(ok.data.payout.nameAtBank, 'ASHA VERMA');
  assert.equal((await call('GET', '/agency/me', null, p.token)).data.payout.status, 'verified');

  // Same details again: no second paid check.
  const callsBefore = calls;
  assert.equal((await call('PUT', '/agency/payout', { ...GOOD, pan: 'ABCPV5555D' }, p.token)).status, 200);
  assert.equal(calls, callsBefore);

  // The PAN can't be swapped, and can't be reused by another business.
  assert.equal((await call('PUT', '/agency/payout', { ...GOOD, pan: 'ABCPV6666D' }, p.token)).data.code, 'PAN_LOCKED');
  const other = await partner();
  assert.equal(
    (await call('PUT', '/agency/payout', { ...GOOD, pan: 'ABCPV5555D' }, other.token)).data.code,
    'PAN_IN_USE'
  );
});

test('an approved business still needs payout details before publishing', async () => {
  const p = await partner();
  await Agency.updateOne({ owner: p.user._id }, { isVerified: true });
  const trip = {
    name: 'Hampta Pass Trek',
    pricePerPerson: 12000,
    duration: 5,
    difficulty: 'moderate',
    status: 'live',
    itinerary: [{ title: 'Manali to Chika' }],
  };
  assert.equal((await call('POST', '/agency/trips', trip, p.token)).data.code, 'PAYOUT_REQUIRED');
  await Agency.updateOne({ owner: p.user._id }, { 'payout.status': 'verified' });
  assert.equal((await call('POST', '/agency/trips', trip, p.token)).status, 201);
});
