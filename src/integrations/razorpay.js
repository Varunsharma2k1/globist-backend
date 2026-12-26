/**
 * Razorpay: the one file that talks to the payment gateway.
 *
 *   createOrder        an order for a server-side amount (paise)
 *   fetchPayment       one gateway payment, to check what really happened
 *   capturePayment     capture an authorized payment (if auto-capture is off)
 *   orderPayments      every payment attempt made on an order (reconciliation)
 *   refund             refund (part of) a captured payment
 *   paymentRefunds     refunds already made on a payment (so a retry never refunds twice)
 *   fetchRefund        one refund's current status
 *   verifyWebhook      HMAC-SHA256 of the RAW webhook body
 *   verifyCheckout     HMAC of "order_id|payment_id" from the app's checkout callback
 *
 * Without keys (dev): orders are mock (`order_mock_*`), refunds settle at once,
 * and the fetch calls return null (there is no gateway to ask). Confirm a mock
 * payment with POST /api/payments/mock/confirm.
 *
 * Circuit breaker: after 5 gateway outages in a row (network errors / 5xx),
 * calls fail fast for 30 s with a 503 instead of piling up slow requests.
 * A 4xx (Razorpay refused the request) is an answer, not an outage.
 */
const crypto = require('crypto');
const env = require('../config/env');
const logger = require('../infra/logger');
const { HttpError } = require('../shared/http');

let client = null;
let testClient = null; // tests swap in a fake gateway (setTestClient)

const live = () => Boolean(testClient) || env.features.razorpay;

function getClient() {
  if (testClient) return testClient;
  if (!env.features.razorpay) return null;
  if (!client) {
    const Razorpay = require('razorpay');
    client = new Razorpay({ key_id: env.razorpay.keyId, key_secret: env.razorpay.keySecret });
  }
  return client;
}

const BREAKER = { threshold: 5, coolDownMs: 30000 };
const breaker = { failures: 0, openUntil: 0 };

const statusOf = (err) => err?.statusCode || err?.status;

async function call(name, fn) {
  if (Date.now() < breaker.openUntil) {
    throw new HttpError(503, 'Payments are briefly unavailable. Try again in a minute.', 'GATEWAY_UNAVAILABLE');
  }
  try {
    const out = await fn(getClient());
    breaker.failures = 0;
    return out;
  } catch (err) {
    const status = statusOf(err);
    if (!status || status >= 500) {
      breaker.failures += 1;
      if (breaker.failures >= BREAKER.threshold) breaker.openUntil = Date.now() + BREAKER.coolDownMs;
    }
    logger.warn('razorpay call failed', { call: name, status, err: err?.error?.description || err?.message });
    throw err;
  }
}

/** amountPaise: integer paise. receipt: our payment id (max 40 chars). */
async function createOrder({ amountPaise, receipt, notes = {} }) {
  if (!live()) {
    return {
      id: `order_mock_${crypto.randomBytes(6).toString('hex')}`,
      amount: amountPaise,
      currency: 'INR',
      receipt,
      mock: true,
    };
  }
  return call('orders.create', (c) =>
    c.orders.create({ amount: amountPaise, currency: 'INR', receipt: String(receipt), notes })
  );
}

const fetchPayment = (paymentId) => (live() ? call('payments.fetch', (c) => c.payments.fetch(paymentId)) : null);

const capturePayment = (paymentId, amountPaise) =>
  call('payments.capture', (c) => c.payments.capture(paymentId, amountPaise, 'INR'));

/** All attempts on an order, newest first (Razorpay's order). null in mock mode. */
async function orderPayments(orderId) {
  if (!live() || isMockOrder(orderId)) return null;
  const out = await call('orders.fetchPayments', (c) => c.orders.fetchPayments(orderId));
  return out?.items || [];
}

/** Refunds a captured payment (all of it, or amountPaise). Mock mode: settled at once. */
async function refund(paymentId, amountPaise, { notes, receipt } = {}) {
  if (!live()) return { id: `rfnd_mock_${crypto.randomBytes(6).toString('hex')}`, status: 'processed', mock: true };
  return call('payments.refund', (c) =>
    c.payments.refund(paymentId, {
      ...(amountPaise ? { amount: amountPaise } : {}),
      ...(notes ? { notes } : {}),
      ...(receipt ? { receipt: String(receipt) } : {}),
    })
  );
}

async function paymentRefunds(paymentId) {
  if (!live()) return [];
  const out = await call('payments.fetchMultipleRefund', (c) =>
    c.payments.fetchMultipleRefund(paymentId, { count: 100 })
  );
  return out?.items || [];
}

const fetchRefund = (paymentId, refundId) =>
  live() ? call('payments.fetchRefund', (c) => c.payments.fetchRefund(paymentId, refundId)) : null;

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** Verifies the X-Razorpay-Signature header against the RAW request body. */
function verifyWebhook(rawBody, signature) {
  if (!env.razorpay.webhookSecret || !signature) return false;
  const expected = crypto.createHmac('sha256', env.razorpay.webhookSecret).update(rawBody).digest('hex');
  return safeEqual(expected, signature);
}

/** Verifies the checkout callback (order_id|payment_id signed with key secret). */
function verifyCheckout({ orderId, paymentId, signature }) {
  if (!env.razorpay.keySecret || !orderId || !paymentId || !signature) return false;
  const expected = crypto.createHmac('sha256', env.razorpay.keySecret).update(`${orderId}|${paymentId}`).digest('hex');
  return safeEqual(expected, signature);
}

const isMockOrder = (orderId) => String(orderId || '').startsWith('order_mock_');

/** Tests only: route every call to a fake gateway (null to undo), and reset the breaker. */
function setTestClient(fake) {
  testClient = fake;
  breaker.failures = 0;
  breaker.openUntil = 0;
}

module.exports = {
  live,
  createOrder,
  fetchPayment,
  capturePayment,
  orderPayments,
  refund,
  paymentRefunds,
  fetchRefund,
  verifyWebhook,
  verifyCheckout,
  isMockOrder,
  publicKeyId: () => env.razorpay.keyId || null,
  setTestClient,
  BREAKER,
};
