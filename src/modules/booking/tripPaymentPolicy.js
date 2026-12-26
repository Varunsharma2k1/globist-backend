/**
 * TripPaymentPolicyService: how much a traveller must pay now for a trip, and
 * by when the rest is due. Pure functions: no database, no gateway. The
 * booking code stores the result as an immutable snapshot on the booking, so
 * later changes to the trip's price, the agency's settings or these defaults
 * never alter a booking that already exists.
 *
 * The minimum upfront amount is the highest of:
 *   1. the price slab        (per-seat price: ≤₹5,000 40%, ≤₹8,000 30%, above 20%)
 *   2. the departure rule    (31+ days: slab only, 15–30: 50%, 7–14: 80%, 0–6: 100%)
 *                            An agency can make these stricter, never looser.
 *   3. the agency's minimum  (minUpfrontPercent of the price)
 *   4. a fixed advance       (max of the platform's ₹2,000 per seat and the
 *                            agency's supplier advance per seat)
 * worked out per seat, rounded UP to a whole rupee, never above the seat's
 * price, then multiplied by the seat count.
 *
 * Full payment only (no partial option) when the agency turns partial payment
 * off, requires full payment for the trip, any rule asks for 100%, or the
 * balance would fall due in less than `minBalanceWindowHours`.
 *
 * Amounts are integer paise. Days are India calendar days (IST).
 */
const DAY_MS = 86400000;
const IST_MS = 330 * 60000;

/** Platform defaults. Any of these can be overridden platform-wide (TRIP_PAYMENT_DEFAULTS). */
const DEFAULTS = Object.freeze({
  // Per-seat base price (rupees) → upfront %. `upTo: null` = everything above.
  priceSlabs: [
    { upTo: 5000, percent: 40 },
    { upTo: 8000, percent: 30 },
    { upTo: 12000, percent: 20 },
    { upTo: null, percent: 20 },
  ],
  // Days before departure → minimum upfront %. `percent: null` = the price slab decides.
  departureRules: [
    { minDays: 31, percent: null },
    { minDays: 15, percent: 50 },
    { minDays: 7, percent: 80 },
    { minDays: 0, percent: 100 },
  ],
  minAdvancePerSeat: 2000, // rupees: the smallest deposit per seat
  balanceDueDays: 7, // the balance is due this many days before departure (end of that day, IST)
  minBalanceWindowHours: 24, // less time than this before the balance is due: pay in full now
  reminderDaysBefore: [3, 1], // balance reminders, days before it's due
  overdue: { graceHours: 24, action: 'cancel' }, // cancel | notify (after the grace period)
  // Cancelling `minDays` or more before departure keeps `refundPercent` of the trip price
  // refundable; the rest is the cancellation fee (taken from what was paid).
  cancellationTiers: [
    { minDays: 30, refundPercent: 100 },
    { minDays: 15, refundPercent: 50 },
    { minDays: 7, refundPercent: 25 },
    { minDays: 0, refundPercent: 0 },
  ],
});

const toPaise = (rupees) => Math.round(Number(rupees) * 100);
/** Rounds paise UP to a whole rupee. */
const ceilRupee = (paise) => Math.ceil(paise / 100) * 100;

const dayNumber = (isoDate) => Math.round(Date.parse(`${isoDate}T00:00:00Z`) / DAY_MS);
const todayIST = (now) => new Date(new Date(now).getTime() + IST_MS).toISOString().slice(0, 10);
/** A departure Date (stored as the calendar day at 00:00 UTC) → 'YYYY-MM-DD'. */
const departureDay = (departure) => new Date(departure).toISOString().slice(0, 10);

/** Whole India calendar days from today until departure day (0 = departs today). */
function daysToDeparture(departure, now = new Date()) {
  return dayNumber(departureDay(departure)) - dayNumber(todayIST(now));
}

/** 23:59:59.999 IST on the day `days` before departure, as a Date. */
function balanceDueAt(departure, days) {
  const due = dayNumber(departureDay(departure)) - days;
  return new Date((due + 1) * DAY_MS - IST_MS - 1);
}

/** The departure rule for `days` out: the first rule whose minDays it reaches. */
const ruleFor = (rules, days) => (rules || []).find((r) => days >= r.minDays);
const slabFor = (slabs, basePaise) =>
  slabs.find((s) => s.upTo === null || s.upTo === undefined || basePaise <= toPaise(s.upTo));

/** Platform defaults merged with an agency's trip settings (unknown fields ignored). */
// Rules are read top-down (most days first), so keep them in that order whatever order they were saved in.
const byDaysDesc = (rules) =>
  Array.isArray(rules) && rules.length ? [...rules].sort((x, y) => y.minDays - x.minDays) : null;

function resolveConfig(agencyConfig = {}, defaults = DEFAULTS) {
  const a = agencyConfig || {};
  return {
    priceSlabs: defaults.priceSlabs,
    platformDepartureRules: defaults.departureRules,
    agencyDepartureRules: byDaysDesc(a.departureRules),
    partialEnabled: a.partialEnabled !== false,
    fullPaymentRequired: a.fullPaymentRequired === true,
    minUpfrontPercent: Number(a.minUpfrontPercent) || 0,
    minAdvancePerSeat: defaults.minAdvancePerSeat,
    supplierAdvancePerSeat: Number(a.supplierAdvancePerSeat) || 0,
    balanceDueDays: Number.isInteger(a.balanceDueDays) ? a.balanceDueDays : defaults.balanceDueDays,
    minBalanceWindowHours: defaults.minBalanceWindowHours,
    reminderDaysBefore: defaults.reminderDaysBefore,
    overdue: { ...defaults.overdue, ...(a.overdue || {}) },
    cancellationTiers: byDaysDesc(a.cancellationTiers) || byDaysDesc(defaults.cancellationTiers),
  };
}

/**
 * The payment terms for booking `seats` seats.
 *
 * @param {Object}  p
 * @param {number}  p.seatPricePaise   the per-seat trip price (before GST/fee), paise
 * @param {Date}    p.departureDate    departure day
 * @param {number}  p.seats            seats being booked (≥ 1)
 * @param {Object}  [p.agencyConfig]   the trip's payment settings (trip.paymentPolicy)
 * @param {number}  [p.gstPercent]     GST on the trip price
 * @param {number}  [p.feePercent]     TripTape's fee on the trip price
 * @param {number}  [p.discountPaise]  referral points used, taken off the balance
 * @param {Date}    [p.now]
 * @param {Object}  [p.defaults]       platform defaults (DEFAULTS unless overridden)
 */
function quote({
  seatPricePaise,
  departureDate,
  seats,
  agencyConfig,
  gstPercent = 0,
  feePercent = 0,
  discountPaise = 0,
  now = new Date(),
  defaults = DEFAULTS,
}) {
  if (!Number.isInteger(seatPricePaise) || seatPricePaise <= 0)
    throw new Error('seatPricePaise must be positive paise');
  if (!Number.isInteger(seats) || seats < 1) throw new Error('seats must be a whole number ≥ 1');
  const cfg = resolveConfig(agencyConfig, defaults);
  const days = daysToDeparture(departureDate, now);
  if (days < 0) throw new Error('This departure has already left');

  const perSeat = {
    base: seatPricePaise,
    tax: Math.round((seatPricePaise * gstPercent) / 100),
    fee: Math.round((seatPricePaise * feePercent) / 100),
  };
  perSeat.total = perSeat.base + perSeat.tax + perSeat.fee;
  const grossTotal = perSeat.total * seats;
  const discount = Math.min(Math.max(0, Math.round(discountPaise)), grossTotal);
  const payable = grossTotal - discount;

  // Each rule's percentage; the strictest wins.
  const slabPercent = slabFor(cfg.priceSlabs, perSeat.base).percent;
  const platformRule = ruleFor(cfg.platformDepartureRules, days);
  const agencyRule = cfg.agencyDepartureRules ? ruleFor(cfg.agencyDepartureRules, days) : null;
  const departurePercent = Math.max(platformRule?.percent ?? 0, agencyRule?.percent ?? 0);
  const candidates = [
    ['price_slab', slabPercent],
    ['departure', departurePercent],
    ['agency_minimum', cfg.minUpfrontPercent],
  ];
  const [rule, percent] = candidates.reduce((best, c) => (c[1] > best[1] ? c : best));

  const dueAt = balanceDueAt(departureDate, cfg.balanceDueDays);
  const windowMs = cfg.minBalanceWindowHours * 3600000;
  let fullOnlyReason = null;
  if (cfg.fullPaymentRequired) fullOnlyReason = 'full_payment_required';
  else if (!cfg.partialEnabled) fullOnlyReason = 'partial_disabled';
  else if (percent >= 100) fullOnlyReason = rule;
  else if (dueAt.getTime() - new Date(now).getTime() < windowMs) fullOnlyReason = 'balance_window_passed';

  let perSeatMinimum = perSeat.total;
  if (!fullOnlyReason) {
    const byPercent = ceilRupee((perSeat.total * percent) / 100);
    const fixed = toPaise(Math.max(cfg.minAdvancePerSeat, cfg.supplierAdvancePerSeat));
    perSeatMinimum = Math.min(perSeat.total, Math.max(byPercent, fixed));
  }
  const minimum = Math.min(perSeatMinimum * seats, payable);
  if (!fullOnlyReason && minimum >= payable) fullOnlyReason = 'minimum_covers_total';
  const fullOnly = Boolean(fullOnlyReason);

  return {
    seats,
    perSeat: { ...perSeat, minimum: fullOnly ? perSeat.total : perSeatMinimum },
    grossTotal,
    discount,
    payable,
    daysToDeparture: days,
    upfrontPercent: fullOnly ? 100 : percent,
    rule: fullOnlyReason || rule,
    minimum: fullOnly ? payable : minimum,
    full: payable,
    balanceAfterMinimum: fullOnly ? 0 : payable - minimum,
    balanceDueAt: fullOnly ? null : dueAt,
    options: fullOnly ? ['full'] : ['minimum', 'full'],
  };
}

/** What the traveller pays now for the option they picked ('minimum' | 'full'). */
function amountDueNow(q, option) {
  if (option === 'full') return q.full;
  if (option === 'minimum' && q.options.includes('minimum')) return q.minimum;
  return null; // option not offered
}

/**
 * The refund if a booking is cancelled now, from its stored policy snapshot.
 *   by 'agency'  everything paid comes back
 *   otherwise    fee = (100 − refundPercent)% of the payable total, taken from what was paid
 */
function cancellationRefund({ payablePaise, netPaidPaise, departureDate, tiers, by = 'traveller', now = new Date() }) {
  const paid = Math.max(0, netPaidPaise);
  if (by === 'agency')
    return { refundPercent: 100, feePaise: 0, refundPaise: paid, daysToDeparture: daysToDeparture(departureDate, now) };
  const days = daysToDeparture(departureDate, now);
  const tier = ruleFor(tiers, Math.max(days, 0));
  const refundPercent = tier ? tier.refundPercent : 0;
  const feePaise = Math.ceil((payablePaise * (100 - refundPercent)) / 100);
  return { refundPercent, feePaise, refundPaise: Math.max(0, paid - feePaise), daysToDeparture: days };
}

module.exports = {
  DEFAULTS,
  resolveConfig,
  quote,
  amountDueNow,
  cancellationRefund,
  daysToDeparture,
  balanceDueAt,
  toPaise,
  ceilRupee,
};
