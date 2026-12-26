/**
 * Refunds through Razorpay, tracked until Razorpay says they're done.
 *
 *   pending     recorded; not yet accepted by Razorpay (or being retried)
 *   processing  Razorpay accepted it; waiting for refund.processed
 *   processed   the money is on its way back to the original payment method
 *   failed      gave up after retries (or Razorpay refused for good): support follows up
 *
 * A refund is NEVER marked processed just because Razorpay accepted the
 * request: only its refund.processed webhook, or polling its status, does that.
 *
 * Double refunds are prevented three ways:
 *   1. Every refund has an idempotency key (unique in the database), e.g.
 *      "cancel:<booking>:<payment>": asking twice returns the first one.
 *   2. The amount is reserved on the Payment with a guarded update that only
 *      succeeds while captured - refunded - pending covers it, so the total
 *      refunded can never exceed what was captured.
 *   3. Before sending (or re-sending after a crash), we ask Razorpay for the
 *      payment's refunds and adopt one carrying our refund id, instead of
 *      creating a second one.
 */
const mongoose = require('mongoose');
const logger = require('../../infra/logger');
const razorpay = require('../../integrations/razorpay');
const { HttpError } = require('../../shared/http');
const { Payment, Refund } = require('./payment.models');
const states = require('./payment.states');
const adapters = require('./adapters');

const MAX_ATTEMPTS = 8;
const POLL_MS = 60 * 60000; // check a processing refund's status hourly if no webhook came
const backoffMs = (attempts) => Math.min(2 ** attempts, 360) * 60000; // 2, 4, 8 … minutes, max 6 h
const LOCK_MS = 60000;

// Refunds that come out of money the booking used (vs. money it never used).
const AGAINST_PAYMENT = (reason) => reason !== 'duplicate';

/**
 * Asks for a refund. Idempotent by `key`. Sends it straight away when it can;
 * otherwise the refund job retries it.
 */
async function request({ payment, amount, reason, key, razorpayPaymentId, note }) {
  if (!Number.isInteger(amount) || amount < 100) throw new HttpError(400, 'Refunds are at least ₹1');
  const existing = await Refund.findOne({ idempotencyKey: key });
  if (existing) return existing;
  let refund;
  try {
    refund = await Refund.create({
      payment: payment._id,
      user: payment.user,
      kind: payment.kind,
      booking: payment.booking,
      razorpayPaymentId: razorpayPaymentId || payment.razorpayPaymentId,
      amount,
      reason,
      idempotencyKey: key,
      note,
      history: [{ to: 'pending', source: 'api', note: reason }],
    });
  } catch (err) {
    if (err.code === 11000) return Refund.findOne({ idempotencyKey: key });
    throw err;
  }
  if (AGAINST_PAYMENT(reason) && !(await reserve(refund))) {
    // Kept as a record of the request, marked refused: it never reached Razorpay.
    await Refund.updateOne({ _id: refund._id }, { $set: { refused: true } });
    await finish(refund, 'failed', { note: 'more than the payment has left to refund', quiet: true });
    throw new HttpError(409, 'That is more than this payment has left to refund', 'OVER_REFUND');
  }
  await adapters.of(refund.kind).onRefundUpdate(await Refund.findById(refund._id));
  await send(refund._id);
  return Refund.findById(refund._id);
}

/**
 * Holds `amount` on the payment for this refund (once: the refund id is
 * remembered on the payment). Only succeeds while it fits.
 */
async function reserve(refund) {
  const done = await Payment.findOneAndUpdate(
    {
      _id: refund.payment,
      refundReservations: { $ne: refund._id },
      refundsDone: { $ne: refund._id },
      $expr: {
        $gte: [
          { $subtract: [{ $subtract: ['$amountCaptured', '$amountRefunded'] }, '$amountRefundPending'] },
          refund.amount,
        ],
      },
    },
    { $inc: { amountRefundPending: refund.amount, version: 1 }, $push: { refundReservations: refund._id } },
    { new: true }
  );
  const held = done || (await Payment.exists({ _id: refund.payment, refundReservations: refund._id }));
  if (held) await states.refreshRefundState(refund.payment, { note: `refund ${refund._id} asked` });
  return Boolean(held);
}

/** Moves a reservation to refunded (processed) or back to refundable (failed). Once per refund. */
async function settleReservation(refund, processed) {
  if (!AGAINST_PAYMENT(refund.reason)) return;
  await Payment.updateOne(
    { _id: refund.payment, refundReservations: refund._id },
    {
      $inc: {
        amountRefundPending: -refund.amount,
        ...(processed ? { amountRefunded: refund.amount } : {}),
        version: 1,
      },
      $pull: { refundReservations: refund._id },
      $push: { refundsDone: refund._id },
    }
  );
  await states.refreshRefundState(refund.payment, {
    note: `refund ${refund._id} ${processed ? 'processed' : 'released'}`,
  });
}

/** Claims a refund for sending (so two workers never send the same one at once). */
const claim = (refundId, now = new Date()) =>
  Refund.findOneAndUpdate(
    {
      _id: refundId,
      status: 'pending',
      nextAttemptAt: { $lte: now },
      $or: [{ lockedUntil: { $exists: false } }, { lockedUntil: { $lt: now } }],
    },
    { $set: { lockedUntil: new Date(now.getTime() + LOCK_MS) }, $inc: { attempts: 1 } },
    { new: true }
  );

/** A refund Razorpay already has for this one (after a crash between asking and saving). */
async function alreadyAtGateway(refund) {
  const items = await razorpay.paymentRefunds(refund.razorpayPaymentId);
  return items.find((r) => r.notes?.refundId === String(refund._id) && r.status !== 'failed') || null;
}

/** Sends one refund to Razorpay. Never throws: failures are retried with backoff. */
async function send(refundId, now = new Date()) {
  const refund = await claim(refundId, now);
  if (!refund) return null;
  try {
    if (AGAINST_PAYMENT(refund.reason) && !(await reserve(refund))) {
      return finish(refund, 'failed', { note: 'more than the payment has left to refund' });
    }
    const gateway =
      (await alreadyAtGateway(refund)) ||
      (await razorpay.refund(refund.razorpayPaymentId, refund.amount, {
        receipt: String(refund._id),
        notes: {
          refundId: String(refund._id),
          kind: refund.kind,
          bookingId: String(refund.booking),
          reason: refund.reason,
        },
      }));
    if (gateway.status === 'processed') return markProcessed(refund, gateway, 'api');
    if (gateway.status === 'failed') return retryOrFail(refund, 'Razorpay could not process the refund');
    await Refund.updateOne(
      { _id: refund._id, status: 'pending' },
      {
        $set: { status: 'processing', razorpayRefundId: gateway.id, nextAttemptAt: new Date(Date.now() + POLL_MS) },
        $unset: { lockedUntil: 1, lastError: 1 },
        $push: { history: { from: 'pending', to: 'processing', source: 'api', note: gateway.id } },
      }
    );
    const fresh = await Refund.findById(refund._id);
    await adapters.of(fresh.kind).onRefundUpdate(fresh);
    return fresh;
  } catch (err) {
    const message = err?.error?.description || err.message;
    logger.warn('refund send failed', { refund: String(refund._id), err: message });
    return retryOrFail(refund, message);
  }
}

/** Razorpay says it's done: processed, reservation settled, ledger written, booking told. Once. */
async function markProcessed(refund, gateway, source) {
  const done = await Refund.findOneAndUpdate(
    { _id: refund._id, status: { $in: ['pending', 'processing'] } },
    {
      $set: { status: 'processed', razorpayRefundId: gateway.id, processedAt: new Date() },
      $unset: { lockedUntil: 1, lastError: 1 },
      $push: { history: { from: refund.status, to: 'processed', source, note: gateway.id } },
    },
    { new: true }
  );
  if (!done) return lateSuccess(refund, gateway, source);
  await settleReservation(done, true);
  await recordProcessed(done, gateway);
  return done;
}

/** Ledger + booking for a refund that is now processed. Safe to repeat (the ledger is unique per refund id). */
async function recordProcessed(done, gateway) {
  const { addLedger } = require('./payments.service');
  await addLedger({
    type: 'refund',
    ref: gateway.id,
    amount: -done.amount,
    payment: done.payment,
    refund: done._id,
    kind: done.kind,
    booking: done.booking,
    user: done.user,
  });
  await adapters.of(done.kind).onRefundUpdate(done);
}

/**
 * Razorpay processed a refund we had already marked failed (its reservation
 * was released). The money did go back, so count it: once, guarded on the payment.
 */
async function lateSuccess(refund, gateway, source) {
  const done = await Refund.findOneAndUpdate(
    { _id: refund._id, status: 'failed' },
    {
      $set: { status: 'processed', processedLate: true, razorpayRefundId: gateway.id, processedAt: new Date() },
      $push: { history: { from: 'failed', to: 'processed', source, note: `late: ${gateway.id}` } },
    },
    { new: true }
  );
  const current = done || (await Refund.findById(refund._id));
  // A refund processed the normal way was already counted by settleReservation: nothing to do.
  if (current?.status !== 'processed' || !current.processedLate) return current;
  if (AGAINST_PAYMENT(current.reason)) {
    const counted = await Payment.updateOne(
      { _id: current.payment, lateRefunds: { $ne: current._id }, refundsDone: current._id },
      { $inc: { amountRefunded: current.amount, version: 1 }, $push: { lateRefunds: current._id } }
    );
    if (counted.modifiedCount) {
      logger.error('refund processed after it was marked failed', { refund: String(current._id) });
      await states.refreshRefundState(current.payment, { note: `refund ${current._id} processed late` });
    }
  }
  await recordProcessed(current, gateway);
  return current;
}

/**
 * Admin: tries a refund that failed for good once more, as a new refund (the
 * old one stays as history). Before that, asks Razorpay whether the old one
 * actually went through, so the traveller is never refunded twice. Asking
 * again for the same failed refund returns the same retry.
 */
async function retryFailed(refundId, { note } = {}) {
  if (!mongoose.isValidObjectId(refundId)) throw new HttpError(404, 'Refund not found');
  const old = await Refund.findById(refundId);
  if (!old) throw new HttpError(404, 'Refund not found');
  if (old.status !== 'failed') throw new HttpError(409, 'Only a failed refund can be retried', 'REFUND_NOT_FAILED');
  if (old.refused)
    throw new HttpError(409, 'This refund was more than the payment had left, so it was never sent', 'REFUND_REFUSED');
  const atGateway = await alreadyAtGateway(old);
  if (atGateway?.status === 'processed')
    return { refund: await lateSuccess(old, atGateway, 'admin'), alreadyDone: true };
  if (atGateway)
    throw new HttpError(409, 'Razorpay is still processing this refund. Check again later.', 'REFUND_IN_PROGRESS');
  const payment = await Payment.findById(old.payment);
  const refund = await request({
    payment,
    amount: old.amount,
    reason: old.reason,
    key: `retry:${old._id}`,
    razorpayPaymentId: old.razorpayPaymentId,
    note: note || `retry of ${old._id}`,
  });
  return { refund, alreadyDone: false };
}

/** Try again later, or give up after MAX_ATTEMPTS (then the money is free to refund another way). */
async function retryOrFail(refund, message) {
  if ((refund.attempts || 0) >= MAX_ATTEMPTS) return finish(refund, 'failed', { note: message });
  const updated = await Refund.findOneAndUpdate(
    { _id: refund._id, status: { $in: ['pending', 'processing'] } },
    {
      $set: {
        status: 'pending',
        lastError: message,
        nextAttemptAt: new Date(Date.now() + backoffMs(refund.attempts || 1)),
      },
      $unset: { lockedUntil: 1, razorpayRefundId: 1 },
      $push: { history: { from: refund.status, to: 'pending', source: 'retry', note: message } },
    },
    { new: true }
  );
  return updated;
}

/** Terminal states other than processed. */
async function finish(refund, status, { note, quiet = false } = {}) {
  const done = await Refund.findOneAndUpdate(
    { _id: refund._id, status: { $in: ['pending', 'processing'] } },
    {
      $set: { status, lastError: note },
      $unset: { lockedUntil: 1 },
      $push: { history: { from: refund.status, to: status, source: 'retry', note } },
    },
    { new: true }
  );
  if (!done) return Refund.findById(refund._id);
  await settleReservation(done, false);
  if (!quiet) logger.error('refund failed for good: needs a person', { refund: String(done._id), note });
  await adapters.of(done.kind).onRefundUpdate(done);
  return done;
}

/** refund.created / refund.processed / refund.failed webhooks. */
async function onGatewayRefund(entity, eventType) {
  let refund = await Refund.findOne({ razorpayRefundId: entity.id });
  const noted = entity.notes?.refundId;
  if (!refund && noted && mongoose.isValidObjectId(noted)) refund = await Refund.findById(noted);
  if (!refund) {
    // Made by hand in the Razorpay dashboard: the admin area records those.
    logger.info('refund webhook for a refund we did not make', { refund: entity.id, event: eventType });
    return null;
  }
  if (eventType === 'refund.processed') return markProcessed(refund, entity, 'webhook');
  if (eventType === 'refund.failed') return retryOrFail(refund, 'Razorpay could not process the refund');
  if (refund.status === 'pending') {
    await Refund.updateOne(
      { _id: refund._id, status: 'pending' },
      { $set: { status: 'processing', razorpayRefundId: entity.id, nextAttemptAt: new Date(Date.now() + POLL_MS) } }
    );
  }
  return Refund.findById(refund._id);
}

/**
 * The refund job (every minute): send refunds that are due, and ask Razorpay
 * about ones that have been processing for an hour without a webhook.
 */
async function sweep(now = new Date(), { limit = 50 } = {}) {
  const due = await Refund.find({ status: 'pending', nextAttemptAt: { $lte: now } })
    .select('_id')
    .limit(limit);
  for (const r of due) await send(r._id, now);
  const slow = await Refund.find({ status: 'processing', nextAttemptAt: { $lte: now } }).limit(limit);
  for (const r of slow) {
    try {
      const gateway = await razorpay.fetchRefund(r.razorpayPaymentId, r.razorpayRefundId);
      if (!gateway) continue;
      if (gateway.status === 'processed') await markProcessed(r, gateway, 'reconcile');
      else if (gateway.status === 'failed') await retryOrFail(r, 'Razorpay could not process the refund');
      else
        await Refund.updateOne(
          { _id: r._id, status: 'processing' },
          { $set: { nextAttemptAt: new Date(now.getTime() + POLL_MS) } }
        );
    } catch (err) {
      logger.warn('refund status check failed', { refund: String(r._id), err: err.message });
    }
  }
  return due.length + slow.length;
}

/**
 * Refunds `amount` of a booking's money, split over its captured payments,
 * newest first. Each piece has its own key (`<keyPrefix>:<payment>`), so
 * running this again after a crash only asks for what wasn't asked yet.
 * Returns the paise it couldn't place (0 normally).
 */
async function refundAcross({ kind, booking, amount, reason, keyPrefix }) {
  const list = await Payment.find({ kind, booking, status: { $in: states.MONEY_IN } }).sort({ createdAt: -1 });
  let left = amount;
  for (const p of list) {
    if (left <= 0) break;
    const key = `${keyPrefix}:${p._id}`;
    const asked = await Refund.findOne({ idempotencyKey: key });
    if (asked) {
      left -= asked.status === 'failed' ? 0 : asked.amount;
      continue;
    }
    const take = Math.min(left, p.amountCaptured - p.amountRefunded - p.amountRefundPending);
    if (take < 100) continue;
    await request({ payment: p, amount: take, reason, key });
    left -= take;
  }
  if (left > 0) logger.error('refund could not be fully placed on payments', { kind, booking: String(booking), left });
  return Math.max(0, left);
}

/** What a traveller may see of a refund. */
const publicView = (r) => ({
  _id: r._id,
  payment: r.payment,
  amount: r.amount,
  reason: r.reason,
  status: r.status,
  razorpayRefundId: r.razorpayRefundId,
  createdAt: r.createdAt,
  processedAt: r.processedAt,
});

module.exports = {
  request,
  refundAcross,
  send,
  sweep,
  onGatewayRefund,
  markProcessed,
  retryFailed,
  publicView,
  MAX_ATTEMPTS,
};
