// TripPaymentPolicyService: price slabs, departure rules, agency overrides,
// rounding, multiple seats and cancellation refunds. Pure functions. Run: npm test
const { test } = require('node:test');
const assert = require('node:assert');
const policy = require('../src/modules/booking/tripPaymentPolicy');

// 10:00 IST on 1 Jan 2027.
const NOW = new Date('2027-01-01T04:30:00Z');
const departing = (days) => new Date(Date.UTC(2027, 0, 1 + days));
const rupees = (r) => r * 100;
// Defaults without the ₹2,000 floor and with the balance due on departure day,
// so a single rule can be seen on its own.
const PURE = { ...policy.DEFAULTS, minAdvancePerSeat: 0, balanceDueDays: 0 };
const q = (over = {}) =>
  policy.quote({
    seatPricePaise: rupees(10000),
    departureDate: departing(60),
    seats: 1,
    now: NOW,
    defaults: PURE,
    ...over,
  });

test('price slabs: each boundary picks the right upfront percentage', () => {
  const cases = [
    [1000, 40],
    [5000, 40],
    [5001, 30],
    [8000, 30],
    [8001, 20],
    [12000, 20],
    [12001, 20],
    [90000, 20],
  ];
  for (const [price, percent] of cases) {
    const out = q({ seatPricePaise: rupees(price) });
    assert.equal(out.upfrontPercent, percent, `₹${price}`);
    assert.equal(out.rule, 'price_slab');
    assert.equal(out.minimum, policy.ceilRupee((rupees(price) * percent) / 100), `₹${price} minimum`);
    assert.deepEqual(out.options, ['minimum', 'full']);
  }
});

test('departure rules: 31+ days uses the slab, then 50 / 80 / 100%', () => {
  const cases = [
    [90, 20, 'price_slab'],
    [31, 20, 'price_slab'],
    [30, 50, 'departure'],
    [15, 50, 'departure'],
    [14, 80, 'departure'],
    [7, 80, 'departure'],
  ];
  for (const [days, percent, rule] of cases) {
    const out = q({ departureDate: departing(days) });
    assert.equal(out.daysToDeparture, days);
    assert.equal(out.upfrontPercent, percent, `${days} days`);
    assert.equal(out.rule, rule, `${days} days`);
  }
  for (const days of [6, 1, 0]) {
    const out = q({ departureDate: departing(days) });
    assert.deepEqual([out.upfrontPercent, out.options, out.minimum], [100, ['full'], out.full], `${days} days`);
    assert.equal(out.balanceDueAt, null);
  }
  assert.throws(() => q({ departureDate: departing(-1) }), /already left/);
});

test('the departure rule beats a lower price slab (cheap trip, 20 days out)', () => {
  const out = q({ seatPricePaise: rupees(4000), departureDate: departing(20) });
  assert.deepEqual([out.upfrontPercent, out.rule, out.minimum], [50, 'departure', rupees(2000)]);
});

test('default balance deadline: due 7 days before departure (end of day IST); too close means pay in full', () => {
  const d = { ...policy.DEFAULTS, minAdvancePerSeat: 0 };
  const far = q({ departureDate: departing(40), defaults: d });
  // Departs 10 Feb: the balance is due 3 Feb, 23:59:59 IST.
  assert.equal(far.balanceDueAt.toISOString(), '2027-02-03T18:29:59.999Z');
  assert.equal(policy.daysToDeparture(departing(40), far.balanceDueAt), 7);
  // 8 days out: the balance is due tomorrow night, more than 24 h away: partial allowed.
  assert.deepEqual(q({ departureDate: departing(8), defaults: d }).options, ['minimum', 'full']);
  // 7 days out: it would be due tonight, under 24 h away: full payment only.
  const close = q({ departureDate: departing(7), defaults: d });
  assert.deepEqual([close.options, close.rule], [['full'], 'balance_window_passed']);
});

test('₹2,000 per seat floor and the agency supplier advance', () => {
  const d = { ...PURE, minAdvancePerSeat: 2000 };
  // 20% of ₹6,000 is ₹1,200: the floor wins.
  assert.equal(q({ seatPricePaise: rupees(6000), defaults: d }).minimum, rupees(2000));
  // 20% of ₹15,000 is ₹3,000: above the floor.
  assert.equal(q({ seatPricePaise: rupees(15000), defaults: d }).minimum, rupees(3000));
  // Supplier advance of ₹4,000 per seat beats both.
  const sup = q({ seatPricePaise: rupees(15000), defaults: d, agencyConfig: { supplierAdvancePerSeat: 4000 } });
  assert.equal(sup.minimum, rupees(4000));
  // Never more than the seat's price: a ₹1,500 seat with a ₹2,000 floor is paid in full.
  const tiny = q({ seatPricePaise: rupees(1500), defaults: d });
  assert.deepEqual([tiny.minimum, tiny.options, tiny.rule], [rupees(1500), ['full'], 'minimum_covers_total']);
});

test('agency overrides: minimum %, stricter departure rules, partial off, full payment required', () => {
  assert.deepEqual(
    [
      q({ agencyConfig: { minUpfrontPercent: 35 } }).upfrontPercent,
      q({ agencyConfig: { minUpfrontPercent: 35 } }).rule,
    ],
    [35, 'agency_minimum']
  );
  // An agency asking for 60% from 45 days out: stricter than the platform, so it applies.
  const strict = {
    departureRules: [
      { minDays: 45, percent: 30 },
      { minDays: 0, percent: 60 },
    ],
  };
  assert.equal(q({ departureDate: departing(40), agencyConfig: strict }).upfrontPercent, 60);
  // An agency can't loosen the platform: 10% at 10 days out still needs the platform's 80%.
  const loose = { departureRules: [{ minDays: 0, percent: 10 }] };
  assert.equal(q({ departureDate: departing(10), agencyConfig: loose }).upfrontPercent, 80);
  const off = q({ agencyConfig: { partialEnabled: false } });
  assert.deepEqual([off.options, off.rule, off.minimum], [['full'], 'partial_disabled', off.full]);
  const req = q({ agencyConfig: { fullPaymentRequired: true } });
  assert.deepEqual([req.options, req.rule], [['full'], 'full_payment_required']);
});

test('multiple seats: worked out per seat, then multiplied', () => {
  const one = q({ seatPricePaise: rupees(7777), gstPercent: 5 });
  const three = q({ seatPricePaise: rupees(7777), gstPercent: 5, seats: 3 });
  assert.equal(three.minimum, one.minimum * 3);
  assert.equal(three.full, one.full * 3);
  assert.equal(three.balanceAfterMinimum, three.full - three.minimum);
});

test('rounding: integer paise everywhere, minimum rounded up to a whole rupee', () => {
  // ₹7,777 + 5% GST = ₹8,165.85 per seat; 30% = ₹2,449.755 -> ₹2,450.
  const out = q({ seatPricePaise: rupees(7777), gstPercent: 5 });
  assert.equal(out.perSeat.total, 816585);
  assert.equal(out.minimum, 245000);
  for (const v of [out.minimum, out.full, out.balanceAfterMinimum, out.perSeat.tax, out.perSeat.fee]) {
    assert.ok(Number.isInteger(v), `${v} is whole paise`);
  }
  // A fractional fee percentage still lands on whole paise.
  const fee = q({ seatPricePaise: rupees(9999), feePercent: 2.5 });
  assert.equal(fee.perSeat.fee, Math.round(999900 * 0.025));
});

test('referral discount comes off the balance, never below the deposit or zero', () => {
  const plain = q();
  const disc = q({ discountPaise: rupees(1000) });
  assert.equal(disc.full, plain.full - rupees(1000));
  assert.equal(disc.minimum, plain.minimum, 'deposit unchanged');
  const huge = q({ discountPaise: rupees(999999) });
  assert.deepEqual([huge.full, huge.minimum], [0, 0]);
});

test('payment option: minimum only when offered', () => {
  const out = q();
  assert.equal(policy.amountDueNow(out, 'full'), out.full);
  assert.equal(policy.amountDueNow(out, 'minimum'), out.minimum);
  assert.equal(policy.amountDueNow(q({ departureDate: departing(3) }), 'minimum'), null);
  assert.equal(policy.amountDueNow(out, 'whatever'), null);
});

test('cancellation refund: fee from the tier on the trip price, taken from what was paid', () => {
  const tiers = policy.DEFAULTS.cancellationTiers;
  const base = { payablePaise: rupees(20000), departureDate: departing(20), tiers, now: NOW };
  // 20 days out: 50% refundable, so the fee is ₹10,000. Paid ₹20,000 -> ₹10,000 back.
  assert.deepEqual([policy.cancellationRefund({ ...base, netPaidPaise: rupees(20000) }).refundPaise], [rupees(10000)]);
  // Only a ₹4,000 deposit paid: the fee eats all of it.
  assert.equal(policy.cancellationRefund({ ...base, netPaidPaise: rupees(4000) }).refundPaise, 0);
  // 40 days out: everything back. 3 days out: nothing back.
  assert.equal(
    policy.cancellationRefund({ ...base, departureDate: departing(40), netPaidPaise: rupees(4000) }).refundPaise,
    rupees(4000)
  );
  assert.equal(
    policy.cancellationRefund({ ...base, departureDate: departing(3), netPaidPaise: rupees(20000) }).refundPaise,
    0
  );
  // The agency cancelling always refunds everything paid.
  assert.equal(
    policy.cancellationRefund({ ...base, departureDate: departing(3), netPaidPaise: rupees(20000), by: 'agency' })
      .refundPaise,
    rupees(20000)
  );
});

test('a quote is a plain snapshot: later config changes do not alter it', () => {
  const agency = { minUpfrontPercent: 25 };
  const before = q({ agencyConfig: agency });
  const frozen = JSON.parse(JSON.stringify(before));
  agency.minUpfrontPercent = 90; // the agency edits the trip afterwards
  assert.deepEqual(JSON.parse(JSON.stringify(before)), frozen);
  assert.equal(q({ agencyConfig: agency }).upfrontPercent, 90, 'new bookings get the new terms');
});
