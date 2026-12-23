/**
 * Cancellation policies and refunds for hostel/stay bookings.
 *
 *   Policy     The host picks one per property (default: moderate). Each
 *              booking keeps a copy, so a later change never alters the deal
 *              a traveller already booked under.
 *   Quote      How much comes back if the traveller cancels today: worked out
 *              here only, from the policy and the days left before check-in
 *              (IST calendar days). The app shows what the server says.
 *   Refund     Written on the booking when it's cancelled:
 *                none      nothing is refundable under the policy (0%)
 *                initiated money is on its way back (not sent yet)
 *                processing sent to the gateway, waiting for its webhook
 *                refunded  done; `ref` is the refund reference
 *                failed    the payment provider refused; support follows up
 *              A host cancelling always refunds 100%.
 *
 * Payments: a booking paid online (Razorpay, see stays.payments.js) is
 * refunded through the gateway; one with nothing collected online settles at
 * once with a TT- reference. Same states either way, so the app doesn't care.
 */
const crypto = require('node:crypto');
const logger = require('../../infra/logger');

const DAY = 86400000;

// Tiers, most generous first: cancel at least `days` before check-in day → `percent` back.
const POLICIES = {
  flexible: {
    label: 'Flexible',
    tiers: [{ days: 1, percent: 100 }],
    summary: 'Full refund if you cancel up to the day before check-in.',
  },
  moderate: {
    label: 'Moderate',
    tiers: [
      { days: 5, percent: 100 },
      { days: 1, percent: 50 },
    ],
    summary: 'Full refund up to 5 days before check-in, then 50% until the day before.',
  },
  strict: {
    label: 'Strict',
    tiers: [
      { days: 14, percent: 100 },
      { days: 7, percent: 50 },
      { days: 1, percent: 0 },
    ],
    summary: 'Full refund up to 14 days before check-in, 50% up to 7 days before, then no refund.',
  },
};
const POLICY_KEYS = Object.keys(POLICIES);
const DEFAULT_POLICY = 'moderate';

// Shown to the traveller: how long a refund takes to reach them once sent.
const REFUND_DAYS = '5–7 working days';
const REASONS = ['Change of plans', 'Travel dates changed', 'Found another stay', 'Booked by mistake', 'Other'];

const policyOf = (key) => POLICIES[key] || POLICIES[DEFAULT_POLICY];
const dayNumber = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY);
const isoOf = (n) => new Date(n * DAY).toISOString().slice(0, 10);

/** Calendar days from `today` to check-in day (both YYYY-MM-DD). */
const daysBefore = (checkIn, today) => dayNumber(checkIn) - dayNumber(today);

/** The policy as the traveller sees it: key, label, one-line summary. */
const describe = (key) => {
  const p = policyOf(key);
  return { key: POLICIES[key] ? key : DEFAULT_POLICY, label: p.label, summary: p.summary };
};

/**
 * Dated steps for one booking, e.g. [{ until: '2027-01-02', percent: 100 }, { until: '2027-01-06', percent: 50 }]:
 * cancel on or before `until` → `percent` back. Steps already past are dropped.
 */
function schedule(key, checkIn, today) {
  // Tiers run most generous first, so a tier lasts until `days` before check-in.
  const start = dayNumber(checkIn);
  const now = dayNumber(today);
  return policyOf(key)
    .tiers.map((t) => ({ until: isoOf(start - t.days), percent: t.percent }))
    .filter((s) => dayNumber(s.until) >= now);
}

/** How much comes back if cancelled `today`. Host cancellations always refund everything. */
function quote(booking, { today, by = 'traveller' } = {}) {
  const total = Math.max(0, Math.round(booking.totalAmount || 0));
  let percent = 100;
  if (by !== 'host') {
    const left = daysBefore(booking.checkIn, today);
    const tier = policyOf(booking.cancellationPolicy).tiers.find((t) => left >= t.days);
    percent = tier ? tier.percent : 0;
  }
  const amount = Math.round((total * percent) / 100);
  return { percent, amount, kept: total - amount, total, refundDays: REFUND_DAYS };
}

/** The refund record written on a booking as it's cancelled. */
function refundRecord(q, now = new Date()) {
  return q.amount > 0
    ? { percent: q.percent, amount: q.amount, status: 'initiated', initiatedAt: now }
    : { percent: 0, amount: 0, status: 'none' };
}

/**
 * Sends one refund to the payment provider.
 *   Paid online (Razorpay): refunds the paid payment for `refund.amount`. The
 *     gateway answers 'processed' at once or 'pending'; then the
 *     refund.processed / refund.failed webhook finishes it (stays.payments).
 *   Nothing collected online (provider 'none'): settles at once with a TT- reference.
 * @returns {Promise<{status: 'refunded'|'processing'|'failed', ref?: string}>}
 */
async function sendRefund(booking) {
  const p = booking.payment || {};
  if (p.provider === 'razorpay' && p.status === 'paid' && p.paymentId) {
    const razorpay = require('../../integrations/razorpay');
    const out = await razorpay.refund(p.paymentId, Math.round(booking.refund.amount * 100), {
      kind: 'stay',
      bookingId: String(booking._id),
    });
    return { status: out.mock || out.status === 'processed' ? 'refunded' : 'processing', ref: out.id };
  }
  return { status: 'refunded', ref: `TT-RF-${crypto.randomBytes(4).toString('hex').toUpperCase()}` };
}

/**
 * Maintenance job (every minute): sends refunds waiting in 'initiated'. A
 * guarded update per booking means two workers never refund the same one.
 */
async function settle({ limit = 50 } = {}) {
  const { StayBooking } = require('./stay.models');
  const notifications = require('../notifications/notifications.service');
  const waiting = await StayBooking.find({ 'refund.status': 'initiated' })
    .select('user stay refund payment')
    .populate('stay', 'name')
    .limit(limit)
    .lean();
  let done = 0;
  for (const b of waiting) {
    try {
      const out = await sendRefund(b);
      const set = { 'refund.status': out.status, 'refund.ref': out.ref };
      if (out.status === 'refunded') set['refund.refundedAt'] = new Date();
      const res = await StayBooking.updateOne({ _id: b._id, 'refund.status': 'initiated' }, { $set: set });
      if (!res.modifiedCount) continue; // another worker got it first
      done += 1;
      if (out.status === 'refunded') {
        notifications.record({
          user: b.user,
          type: 'stay_refunded',
          text: `Your refund of ₹${b.refund.amount.toLocaleString('en-IN')} for ${b.stay?.name || 'your stay'} is done.`,
        });
      }
    } catch (err) {
      logger.warn('stay refund failed', { booking: String(b._id), err: err.message });
      await StayBooking.updateOne(
        { _id: b._id, 'refund.status': 'initiated' },
        { $set: { 'refund.status': 'failed' } }
      );
    }
  }
  return done;
}

module.exports = {
  POLICIES,
  POLICY_KEYS,
  DEFAULT_POLICY,
  REASONS,
  REFUND_DAYS,
  describe,
  schedule,
  quote,
  refundRecord,
  daysBefore,
  settle,
};
