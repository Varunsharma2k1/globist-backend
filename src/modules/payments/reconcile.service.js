/**
 * Reconciliation: the background jobs that make payments self-healing, and
 * the audit that proves the books add up.
 *
 * runJobs (worker, every minute; safe on several workers at once, because
 * every step is a guarded update):
 *   webhooks        retry failed events, pick up any a crash left unprocessed
 *   apply           finish captured payments whose booking update didn't happen
 *   holds           unpaid trip/stay holds that ran out: ask Razorpay once more
 *                   (a missed webhook), then release the seats/beds
 *   payments        close payment windows that ended (after asking Razorpay)
 *   refunds         send due refunds, poll ones Razorpay hasn't confirmed
 *   cancellations   cancelled trips whose refund was never asked for
 *   balances        balance reminders, overdue balances
 *
 * audit (hourly, and GET /api/admin/payments/reconciliation): compares
 *   ledger <-> payments <-> bookings and lists anything that doesn't match,
 *   plus money that needs a person (refunds that failed for good, dead webhooks).
 */
const logger = require('../../infra/logger');
const { Payment, Refund, WebhookEvent, LedgerEntry } = require('./payment.models');

const JOBS = [
  ['webhooks', (now) => require('./webhooks.service').retryDue(now)],
  ['apply', (now) => require('./payments.service').retryApply(now)],
  ['tripHolds', (now) => require('../booking/tripPayments').expireHolds(now)],
  ['stayHolds', (now) => require('../stays/stays.payments').expireStale(now)],
  ['paymentWindows', (now) => require('./payments.service').expireOpen(now)],
  ['refunds', (now) => require('./refunds.service').sweep(now)],
  ['cancellationRefunds', (now) => require('../booking/tripPayments').retryCancellationRefunds(now)],
  ['balanceReminders', (now) => require('../booking/tripPayments').remindBalances(now)],
  ['overdueBalances', (now) => require('../booking/tripPayments').handleOverdue(now)],
];

/** Runs every payment job; one failing never stops the others. Returns counts by job. */
async function runJobs(now = new Date()) {
  const out = {};
  for (const [name, job] of JOBS) {
    try {
      out[name] = await job(now);
    } catch (err) {
      out[name] = 'failed';
      logger.error('payment job failed', { job: name, err: err.message });
    }
  }
  return out;
}

/**
 * The unique indexes that stop double bookings, double charges and double
 * refunds. Mongoose builds them at startup, but a build can fail (e.g. old
 * data that breaks the rule), and then the protection is silently missing:
 * the audit lists any that aren't there.
 */
const GUARD_INDEXES = [
  [() => require('../booking/booking.model'), ['client_key_unique', 'one_pending_hold']],
  [() => Payment, ['one_open_payment', 'razorpayOrderId_1', 'razorpayPaymentId_1', 'user_1_idempotencyKey_1']],
  [() => Refund, ['idempotencyKey_1']],
  [() => WebhookEvent, ['eventId_1']],
  [() => LedgerEntry, ['type_1_ref_1']],
];

async function missingIndexes() {
  const missing = [];
  for (const [model, names] of GUARD_INDEXES) {
    const M = model();
    const have = new Set((await M.collection.indexes().catch(() => [])).map((i) => i.name));
    for (const name of names) if (!have.has(name)) missing.push(`${M.collection.collectionName}.${name}`);
  }
  return missing;
}

/** A payment's net money in the ledger (its own capture minus refunds of it). */
async function ledgerNet(p) {
  const rows = await LedgerEntry.find({ payment: p._id }).lean();
  const duplicateRefunds = new Set(
    (await Refund.find({ payment: p._id, reason: 'duplicate' }).select('_id').lean()).map((r) => String(r._id))
  );
  return rows
    .filter((e) => (e.type === 'capture' ? e.ref === p.razorpayPaymentId : !duplicateRefunds.has(String(e.refund))))
    .reduce((sum, e) => sum + e.amount, 0);
}

/**
 * Checks payments (and their bookings) changed since `since`.
 * @returns {Promise<{ checked, mismatches: Array, needsPerson: Object, missingIndexes: string[] }>}
 */
async function audit({ since = new Date(Date.now() - 2 * 3600000), limit = 500 } = {}) {
  const mismatches = [];
  const list = await Payment.find({ updatedAt: { $gte: since }, amountCaptured: { $gt: 0 } })
    .limit(limit)
    .lean();
  for (const p of list) {
    const expected = p.amountCaptured - p.amountRefunded;
    const net = await ledgerNet(p);
    if (net !== expected) mismatches.push({ type: 'ledger', payment: String(p._id), expected, ledger: net });
    if (p.amountRefunded + p.amountRefundPending > p.amountCaptured) {
      mismatches.push({
        type: 'over_refund',
        payment: String(p._id),
        captured: p.amountCaptured,
        refunded: p.amountRefunded,
        pending: p.amountRefundPending,
      });
    }
    const pendingRefunds = await Refund.find({
      payment: p._id,
      reason: { $ne: 'duplicate' },
      status: { $in: ['pending', 'processing'] },
    }).lean();
    const pendingSum = pendingRefunds.reduce((s, r) => s + r.amount, 0);
    if (pendingSum !== p.amountRefundPending) {
      mismatches.push({
        type: 'refund_pending',
        payment: String(p._id),
        recorded: p.amountRefundPending,
        refunds: pendingSum,
      });
    }
    if (p.needsApply && Date.now() - new Date(p.updatedAt) > 10 * 60000) {
      mismatches.push({ type: 'not_applied', payment: String(p._id), since: p.updatedAt });
    }
  }

  const Booking = require('../booking/booking.model');
  const bookings = await Booking.find({ updatedAt: { $gte: since }, paymentPlan: { $exists: true } })
    .limit(limit)
    .lean();
  for (const b of bookings) {
    const plan = b.paymentPlan;
    const applied = (plan.applied || []).reduce((s, a) => s + a.amount, 0);
    if (applied !== plan.amountPaidPaise)
      mismatches.push({ type: 'booking_paid', booking: String(b._id), applied, paid: plan.amountPaidPaise });
    if (plan.amountPaidPaise + plan.outstandingPaise !== plan.payablePaise) {
      mismatches.push({
        type: 'booking_balance',
        booking: String(b._id),
        paid: plan.amountPaidPaise,
        outstanding: plan.outstandingPaise,
        payable: plan.payablePaise,
      });
    }
  }

  const needsPerson = {
    failedRefunds: await Refund.countDocuments({ status: 'failed', refused: { $ne: true } }),
    deadWebhooks: await WebhookEvent.countDocuments({ status: 'dead' }),
  };
  const indexes = await missingIndexes();
  if (mismatches.length)
    logger.error('payment reconciliation found mismatches', {
      count: mismatches.length,
      first: mismatches.slice(0, 5),
    });
  if (indexes.length) logger.error('payment safety indexes are missing', { indexes });
  return {
    checked: { payments: list.length, bookings: bookings.length },
    mismatches,
    needsPerson,
    missingIndexes: indexes,
  };
}

module.exports = { runJobs, audit, missingIndexes };
