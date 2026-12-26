/**
 * Payments: the gateway side of every booking payment, for trips and stays
 * alike. It never decides prices (trip/stay code does) and never changes a
 * booking directly: once money is captured it asks the booking's own code
 * ("adapter", see adapters.js) to apply it.
 *
 * Life of a payment (docs/payment-system.md has the diagrams):
 *   1. openPayment     a Payment row for a server-side amount, then a Razorpay
 *                      order for it. Re-asking returns the same open payment.
 *   2. the app pays    Razorpay Checkout; the app sends the signed result to
 *                      POST /api/payments/verify, Razorpay sends webhooks.
 *   3. recordGatewayPayment  the ONE place a gateway payment is handled, from
 *                      the callback, a webhook or reconciliation. It fetches
 *                      the truth from Razorpay where it can, records the
 *                      attempt, captures if needed, and moves the state machine.
 *   4. applyCapture    hands the captured money to the booking. Whatever the
 *                      booking can't use (overpaid, booking gone) is refunded.
 *
 * Nothing here holds a database transaction or a lock while the traveller is
 * paying: every step is a short atomic write guarded by the current state, so
 * repeats (double taps, duplicate webhooks, retries after a crash) do nothing.
 */
const mongoose = require('mongoose');
const logger = require('../../infra/logger');
const razorpay = require('../../integrations/razorpay');
const { HttpError } = require('../../shared/http');
const { Payment, PaymentAttempt, LedgerEntry } = require('./payment.models');
const states = require('./payment.states');
const adapters = require('./adapters');

const MS_MIN = 60000;

// ── Opening a payment ────────────────────────────────────────────────

/** The open payment for a booking + stage, if any. */
const findOpen = (kind, booking, stage) => Payment.findOne({ kind, booking, stage, isOpen: true });

/**
 * Creates (or returns the existing) open payment for a booking, with its
 * Razorpay order. Safe to call any number of times, from any number of servers:
 * the database allows one open payment per booking + stage.
 *
 * @returns {Promise<Payment>} status 'pending' with razorpayOrderId set
 */
async function openPayment({ kind, booking, user, stage, option, amount, expiresAt, idempotencyKey }) {
  if (!Number.isInteger(amount) || amount < 100) throw new HttpError(400, 'Amount must be at least ₹1');
  if (idempotencyKey) {
    const same = await Payment.findOne({ user, idempotencyKey });
    if (same) {
      if (String(same.booking) !== String(booking))
        throw new HttpError(409, 'That Idempotency-Key was used for another payment');
      return ensureOrder(same);
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const open = await findOpen(kind, booking, stage);
    if (open) {
      const usable = open.amount === amount && (!open.expiresAt || open.expiresAt > new Date());
      if (usable) return ensureOrder(open);
      // A different amount (the balance changed) or a window that's over: close the old one first.
      // If money already arrived on it (authorized), don't replace it: let it finish.
      if (open.status === 'authorized')
        throw new HttpError(409, 'A payment for this booking is being processed', 'PAYMENT_IN_PROGRESS');
      await states.move(open._id, 'expired', { source: 'api', note: 'replaced by a new payment' });
      continue;
    }
    try {
      const created = await Payment.create({
        user,
        kind,
        booking,
        stage,
        option,
        amount,
        expiresAt,
        idempotencyKey,
        history: [{ to: 'created', source: 'api' }],
      });
      return ensureOrder(created);
    } catch (err) {
      if (err.code !== 11000) throw err;
      // Another request opened one at the same moment: loop and use theirs.
    }
  }
  throw new HttpError(409, 'This payment is already being set up. Try again.', 'PAYMENT_BUSY');
}

/**
 * Makes sure the payment has its Razorpay order (made once). If two requests
 * race, both may create an order at Razorpay, but only the first saved one is
 * ever shown to the traveller; the other is never paid and costs nothing.
 */
async function ensureOrder(payment) {
  if (payment.razorpayOrderId) return payment;
  const order = await razorpay.createOrder({
    amountPaise: payment.amount,
    receipt: String(payment._id),
    notes: {
      paymentId: String(payment._id),
      kind: payment.kind,
      bookingId: String(payment.booking),
      stage: payment.stage,
    },
  });
  const saved = await states.move(payment._id, 'pending', {
    source: 'api',
    note: order.mock ? 'mock order' : undefined,
    filter: { razorpayOrderId: { $exists: false } },
    set: { razorpayOrderId: order.id },
  });
  return saved || Payment.findById(payment._id);
}

/** What the app's Razorpay Checkout needs. Amounts in paise; never a secret. */
function checkoutFor(payment, { user, description } = {}) {
  const window = payment.expiresAt ? Math.round((payment.expiresAt - Date.now()) / 1000) : 0;
  return {
    required: true,
    provider: 'razorpay',
    mock: razorpay.isMockOrder(payment.razorpayOrderId), // dev without keys: confirm with the mock endpoint
    paymentId: String(payment._id),
    keyId: razorpay.publicKeyId(),
    orderId: payment.razorpayOrderId,
    amount: payment.amount,
    currency: payment.currency,
    stage: payment.stage,
    option: payment.option,
    expiresAt: payment.expiresAt,
    holdExpiresAt: payment.stage === 'initial' ? payment.expiresAt : undefined,
    timeout: window > 60 ? window : undefined, // Checkout closes itself when the window ends
    name: 'TripTape',
    description,
    notes: { paymentId: String(payment._id) }, // comes back on the gateway payment
    prefill: user ? { name: user.name || '', email: user.email || '' } : {},
  };
}

// ── Gateway payments ────────────────────────────────────────────────

/** Our Payment for a gateway payment: by order id, else by the paymentId we put in its notes. */
async function paymentForGateway(gp) {
  if (gp.order_id) {
    const byOrder = await Payment.findOne({ razorpayOrderId: gp.order_id });
    if (byOrder) return byOrder;
  }
  const noted = gp.notes?.paymentId;
  return noted && mongoose.isValidObjectId(noted) ? Payment.findById(noted) : null;
}

const ATTEMPT_NEXT = {
  created: ['authorized', 'captured', 'failed'],
  authorized: ['captured', 'failed', 'refunded'],
  captured: ['refunded'],
  failed: [],
  refunded: [],
};

/** One row per gateway payment id; its status only moves forward. */
async function recordAttempt(payment, gp, source) {
  const base = {
    payment: payment._id,
    razorpayOrderId: gp.order_id,
    method: gp.method,
    amount: Number(gp.amount) || 0,
  };
  let attempt = await PaymentAttempt.findOne({ razorpayPaymentId: gp.id });
  if (!attempt) {
    const n = await Payment.findOneAndUpdate(
      { _id: payment._id },
      { $inc: { attemptCount: 1, version: 1 } },
      { new: true }
    );
    try {
      attempt = await PaymentAttempt.create({
        ...base,
        razorpayPaymentId: gp.id,
        attemptNumber: n.attemptCount,
        status: 'created',
        history: [{ to: 'created', source }],
      });
    } catch (err) {
      if (err.code !== 11000) throw err;
      attempt = await PaymentAttempt.findOne({ razorpayPaymentId: gp.id });
    }
  }
  const to = gp.status;
  if (ATTEMPT_NEXT[attempt.status]?.includes(to)) {
    await PaymentAttempt.updateOne(
      { _id: attempt._id, status: attempt.status },
      {
        $set: {
          ...base,
          status: to,
          errorCode: gp.error_code || undefined,
          errorDescription: gp.error_description || undefined,
          errorReason: gp.error_reason || undefined,
        },
        $push: { history: { from: attempt.status, to, source } },
      }
    );
  }
}

/**
 * Handles one gateway payment entity (from the checkout callback, a webhook
 * or reconciliation). Idempotent: the same entity twice changes nothing.
 * Returns our Payment, or throws PAYMENT_NOT_FOUND (a webhook will retry).
 */
async function recordGatewayPayment(gp, { source }) {
  const payment = await paymentForGateway(gp);
  if (!payment) throw new HttpError(404, `No payment for gateway order ${gp.order_id}`, 'PAYMENT_NOT_FOUND');
  await recordAttempt(payment, gp, source);

  if (gp.status === 'authorized') {
    await states.move(payment._id, 'authorized', { source, note: gp.id });
    // Auto-capture is off on this account (or slow): capture it ourselves, for the
    // amount Razorpay holds. A payment we can't use is refunded after capture.
    let captured;
    try {
      captured = await razorpay.capturePayment(gp.id, Number(gp.amount));
    } catch (err) {
      const again = await razorpay.fetchPayment(gp.id).catch(() => null);
      if (again?.status !== 'captured') throw err; // retried later (webhook / reconciliation)
      captured = again;
    }
    return recordGatewayPayment({ ...gp, ...captured, status: 'captured' }, { source });
  }
  if (gp.status === 'captured') return recordCapture(payment, gp, source);
  if (gp.status === 'failed') {
    // Only an unpaid payment shows as failed; the traveller can still retry on the same order.
    if (['created', 'pending'].includes(payment.status)) {
      await states.move(payment._id, 'failed', { source, note: gp.error_description || gp.id });
    }
    return Payment.findById(payment._id);
  }
  return payment; // created / refunded: recorded on the attempt only
}

const addLedger = async (entry) => {
  try {
    await LedgerEntry.create(entry);
  } catch (err) {
    if (err.code !== 11000) throw err; // already recorded: a repeat
  }
};

async function recordCapture(payment, gp, source) {
  const amount = Number(gp.amount);
  if (gp.currency && gp.currency !== 'INR')
    logger.error('payment captured in another currency', { payment: String(payment._id), gp: gp.id });
  if (amount !== payment.amount) {
    logger.error('captured amount differs from the order', {
      payment: String(payment._id),
      expected: payment.amount,
      got: amount,
    });
  }
  const moved = await states.move(payment._id, 'captured', {
    source,
    note: gp.id,
    filter: { razorpayPaymentId: { $exists: false } },
    set: { razorpayPaymentId: gp.id, amountCaptured: amount, needsApply: true },
  });
  const current = moved || (await Payment.findById(payment._id));
  const ledger = {
    type: 'capture',
    ref: gp.id,
    amount,
    payment: payment._id,
    kind: payment.kind,
    booking: payment.booking,
    user: payment.user,
  };

  if (current.razorpayPaymentId && current.razorpayPaymentId !== gp.id) {
    // A second successful payment on the same order: record it and send it all back.
    logger.warn('second capture on one order: refunding it', { payment: String(payment._id), gp: gp.id });
    await addLedger(ledger);
    const refunds = require('./refunds.service');
    await refunds.request({
      payment: current,
      razorpayPaymentId: gp.id,
      amount,
      reason: 'duplicate',
      key: `duplicate:${gp.id}`,
    });
    return current;
  }
  if (current.razorpayPaymentId !== gp.id) {
    throw new Error(`Payment ${payment._id} could not record capture ${gp.id} (status ${current.status})`);
  }
  await addLedger(ledger);
  await applyCapture(current._id);
  return Payment.findById(payment._id);
}

/**
 * Hands captured money to the booking (once). The booking code returns how
 * much it used; anything left over is refunded. A crash anywhere in here is
 * safe: `needsApply` stays set, so the reconciliation job runs it again, and
 * both the booking update and the refund request are idempotent.
 */
async function applyCapture(paymentId) {
  const payment = await Payment.findById(paymentId);
  if (!payment?.needsApply) return payment;
  const applied = await adapters.of(payment.kind).applyPayment(payment);
  const extra = payment.amountCaptured - applied;
  if (extra > 0) {
    const refunds = require('./refunds.service');
    await refunds.request({
      payment,
      amount: extra,
      reason: applied === 0 ? 'unapplied' : 'excess',
      key: `apply:${payment._id}`,
    });
  }
  return Payment.findOneAndUpdate(
    { _id: paymentId, needsApply: true },
    { $unset: { needsApply: 1 }, $set: { appliedAt: new Date(), appliedAmount: applied }, $inc: { version: 1 } },
    { new: true }
  );
}

// ── The app's checkout callback ─────────────────────────────────────

/**
 * POST /api/payments/verify. The signature proves the result came from
 * Razorpay; we still fetch the payment from Razorpay and act on what it says.
 * If Razorpay can't be reached, the payment stays as it is and the webhook or
 * reconciliation finishes it (the app shows "confirming your payment").
 */
async function verifyCheckout(user, { orderId, paymentId, signature }) {
  if (!razorpay.verifyCheckout({ orderId, paymentId, signature })) {
    throw new HttpError(400, 'Payment verification failed', 'BAD_SIGNATURE');
  }
  const payment = await Payment.findOne({ razorpayOrderId: orderId, user: user._id });
  if (!payment) throw new HttpError(404, 'Payment not found');
  let gp;
  try {
    gp = await razorpay.fetchPayment(paymentId);
  } catch (err) {
    logger.warn('verify: gateway unreachable, leaving it to the webhook', {
      payment: String(payment._id),
      err: err.message,
    });
    return { payment: await Payment.findById(payment._id), verifying: true };
  }
  if (!gp || gp.order_id !== orderId) throw new HttpError(400, 'Payment verification failed', 'ORDER_MISMATCH');
  await recordGatewayPayment(gp, { source: 'checkout' });
  return { payment: await Payment.findById(payment._id), verifying: false };
}

/** Dev only (no Razorpay keys): pretend the traveller paid this payment. */
async function mockConfirm(payment) {
  if (razorpay.live()) throw new HttpError(404, 'Not found');
  const ready = await ensureOrder(payment);
  const gp = {
    id: `pay_mock_${new mongoose.Types.ObjectId()}`,
    order_id: ready.razorpayOrderId,
    amount: ready.amount,
    currency: 'INR',
    status: 'captured',
    method: 'upi',
  };
  await recordGatewayPayment(gp, { source: 'mock' });
  return Payment.findById(payment._id);
}

// ── Reconciliation helpers (used by reconcile.service and the booking code) ──

/**
 * Asks Razorpay about every attempt on this payment's order and records them,
 * catching captures whose webhook never came. Returns false if Razorpay
 * couldn't be asked.
 */
async function syncWithGateway(payment) {
  if (!payment.razorpayOrderId || !razorpay.live() || razorpay.isMockOrder(payment.razorpayOrderId)) return true;
  let items;
  try {
    items = await razorpay.orderPayments(payment.razorpayOrderId);
  } catch (err) {
    logger.warn('reconcile: could not fetch order payments', { payment: String(payment._id), err: err.message });
    return false;
  }
  // Oldest first, so a later success lands after an earlier failure.
  for (const gp of [...(items || [])].reverse()) {
    if (['authorized', 'captured', 'failed'].includes(gp.status))
      await recordGatewayPayment(gp, { source: 'reconcile' });
  }
  return true;
}

/** Before a booking's hold is released: make sure no money came in for it unnoticed. */
async function syncBooking(kind, booking) {
  const open = await Payment.find({ kind, booking, isOpen: true });
  let ok = true;
  for (const p of open) ok = (await syncWithGateway(p)) && ok;
  return ok;
}

/** Closes every open payment of a booking (its hold ended or it was cancelled unpaid). */
async function expireForBooking(kind, booking, note) {
  const open = await Payment.find({ kind, booking, isOpen: true }).select('_id');
  for (const p of open) await states.move(p._id, 'expired', { source: 'expiry', note });
}

/**
 * Payments whose window is over: check Razorpay once more, then close them.
 * If Razorpay can't be reached, wait (up to 15 min past the window) rather
 * than close a payment that may have succeeded; money that still arrives
 * after closing is handled anyway (applied or refunded).
 */
async function expireOpen(now = new Date(), { limit = 100 } = {}) {
  const due = await Payment.find({ isOpen: true, expiresAt: { $lt: now } }).limit(limit);
  let closed = 0;
  for (const p of due) {
    const asked = await syncWithGateway(p);
    if (!asked && now - p.expiresAt < 15 * MS_MIN) continue;
    if (await states.move(p._id, 'expired', { source: 'expiry' })) closed += 1;
  }
  return closed;
}

/** Captured payments whose apply step didn't finish (a crash, a timeout): finish it. */
async function retryApply(now = new Date(), { limit = 100 } = {}) {
  const stuck = await Payment.find({ needsApply: true, updatedAt: { $lt: new Date(now - 30000) } })
    .select('_id')
    .limit(limit);
  let done = 0;
  for (const p of stuck) {
    try {
      await applyCapture(p._id);
      done += 1;
    } catch (err) {
      logger.error('apply retry failed', { payment: String(p._id), err: err.message });
    }
  }
  return done;
}

// ── Reading ───────────────────────────────────────────────────────

/** What a traveller may see of a payment: no gateway internals beyond ids. */
const publicView = (p) => ({
  _id: p._id,
  kind: p.kind,
  booking: p.booking,
  stage: p.stage,
  option: p.option,
  amount: p.amount,
  currency: p.currency,
  status: p.status,
  amountCaptured: p.amountCaptured,
  amountRefunded: p.amountRefunded,
  amountRefundPending: p.amountRefundPending,
  razorpayOrderId: p.razorpayOrderId,
  razorpayPaymentId: p.razorpayPaymentId,
  expiresAt: p.expiresAt,
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});

module.exports = {
  findOpen,
  openPayment,
  ensureOrder,
  checkoutFor,
  recordGatewayPayment,
  applyCapture,
  verifyCheckout,
  mockConfirm,
  syncWithGateway,
  syncBooking,
  expireForBooking,
  expireOpen,
  retryApply,
  addLedger,
  publicView,
};
