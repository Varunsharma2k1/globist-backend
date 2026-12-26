/**
 * Payments in the admin area: the reconciliation report, and the money that
 * needs a person: refunds that failed for good, webhooks that kept failing.
 *
 * Everything here goes through the payments module, so the same guards apply
 * (a refund can never exceed what a payment has left, and every action is
 * idempotent). Nothing is marked "refunded" by hand for online money: Razorpay
 * has to confirm it.
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const { Payment, Refund, WebhookEvent } = require('../payments/payment.models');
const reconcile = require('../payments/reconcile.service');
const refunds = require('../payments/refunds.service');
const webhooks = require('../payments/webhooks.service');
const payments = require('../payments/payments.service');

/** The ledger <-> payments <-> bookings check, over the last `hours` (1–168). */
function reconciliation(hours) {
  const h = Math.min(Math.max(parseInt(hours, 10) || 24, 1), 168);
  return reconcile.audit({ since: new Date(Date.now() - h * 3600000), limit: 2000 });
}

/** Refunds that failed for good, newest first. */
async function failedRefunds({ skip, limit }) {
  const query = { status: 'failed', refused: { $ne: true } };
  const [rows, total] = await Promise.all([
    Refund.find(query).sort({ updatedAt: -1 }).skip(skip).limit(limit).populate('user', 'name email phone').lean(),
    Refund.countDocuments(query),
  ]);
  return {
    rows: rows.map((r) => ({
      ...refunds.publicView(r),
      kind: r.kind,
      booking: r.booking,
      user: r.user,
      lastError: r.lastError,
      attempts: r.attempts,
    })),
    total,
  };
}

/** Webhooks that kept failing (status dead), newest first. Payloads stay out. */
async function deadWebhooks({ skip, limit }) {
  const query = { status: 'dead' };
  const [rows, total] = await Promise.all([
    WebhookEvent.find(query).select('-payload').sort({ updatedAt: -1 }).skip(skip).limit(limit).lean(),
    WebhookEvent.countDocuments(query),
  ]);
  return { rows, total };
}

const retryRefund = (id) => refunds.retryFailed(id);

async function reviveWebhook(id) {
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'Webhook not found');
  const event = await webhooks.revive(id);
  if (!event) throw new HttpError(409, 'Only a webhook that stopped retrying can be tried again');
  return { _id: event._id, eventId: event.eventId, type: event.type, status: event.status, lastError: event.lastError };
}

/**
 * Refunds part (or all) of one payment, e.g. a goodwill refund. `key` comes
 * from the admin website, one per click, so a double click refunds once.
 * The booking itself is not cancelled: use the booking's cancel for that.
 */
async function refundPayment(paymentId, { amountPaise, key, note } = {}) {
  if (!mongoose.isValidObjectId(paymentId)) throw new HttpError(404, 'Payment not found');
  if (typeof key !== 'string' || !/^[\w-]{8,80}$/.test(key)) throw new HttpError(400, 'A refund key is required');
  const amount = Number(amountPaise);
  if (!Number.isInteger(amount) || amount < 100) throw new HttpError(400, 'Enter the amount in paise (at least 100)');
  const payment = await Payment.findById(paymentId);
  if (!payment || !payment.razorpayPaymentId || payment.amountCaptured <= 0) {
    throw new HttpError(409, 'This payment has no money captured to refund');
  }
  const refund = await refunds.request({
    payment,
    amount,
    reason: 'admin',
    key: `admin:${payment._id}:${key}`,
    note: typeof note === 'string' ? note.slice(0, 200) : undefined,
  });
  return { refund: refunds.publicView(refund), payment: payments.publicView(await Payment.findById(payment._id)) };
}

module.exports = { reconciliation, failedRefunds, deadWebhooks, retryRefund, reviveWebhook, refundPayment };
