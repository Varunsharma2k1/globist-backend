/**
 * Razorpay webhooks: the gateway's own record of what happened, used as the
 * authority (the app's checkout callback is only a fast path).
 *
 *   1. receive   check the signature over the RAW body, then store the event
 *                once by its event id (x-razorpay-event-id). A duplicate
 *                delivery hits the unique index and is dropped.
 *   2. process   hand it to payments / refunds. Both are idempotent, so an
 *                event processed twice (or out of order) changes nothing.
 *   3. answer    200 as soon as the event is stored, even if processing
 *                failed: it is ours now, and the webhook job retries it with
 *                backoff (failed -> dead after MAX_ATTEMPTS, for a person).
 *
 * Out of order is fine: a payment.failed after payment.captured can't move a
 * captured payment back (state machine), and a refund event that arrives
 * before we saved the refund id is matched by the refund id in its notes.
 */
const crypto = require('crypto');
const logger = require('../../infra/logger');
const razorpay = require('../../integrations/razorpay');
const { HttpError } = require('../../shared/http');
const { WebhookEvent } = require('./payment.models');

const MAX_ATTEMPTS = 10;
const LOCK_MS = 60000;
const backoffMs = (attempts) => (Math.min(2 ** attempts, 240) * 60000) / 4; // 30 s, 1, 2, 4 … min, max 1 h

const PAYMENT_EVENTS = ['payment.authorized', 'payment.captured', 'payment.failed', 'order.paid'];
const REFUND_EVENTS = ['refund.created', 'refund.processed', 'refund.failed'];

/** Stores a verified webhook. Returns { event, duplicate }. */
async function receive(rawBody, headers) {
  if (!razorpay.verifyWebhook(rawBody, headers['x-razorpay-signature'])) {
    throw new HttpError(400, 'Invalid signature', 'BAD_SIGNATURE');
  }
  let body;
  try {
    body = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
  const eventId = headers['x-razorpay-event-id'] || crypto.createHash('sha256').update(rawBody).digest('hex');
  const entity = body.payload?.refund?.entity || body.payload?.payment?.entity || body.payload?.order?.entity;
  try {
    const event = await WebhookEvent.create({ eventId, type: body.event, entityId: entity?.id, payload: body.payload });
    return { event, duplicate: false };
  } catch (err) {
    if (err.code !== 11000) throw err;
    return { event: await WebhookEvent.findOne({ eventId }), duplicate: true };
  }
}

async function handle(event) {
  const { payload, type } = event;
  if (PAYMENT_EVENTS.includes(type)) {
    const gp = payload?.payment?.entity;
    if (!gp) return 'ignored';
    // order.paid carries the captured payment.
    const entity = type === 'order.paid' ? { ...gp, status: 'captured' } : gp;
    await require('./payments.service').recordGatewayPayment(entity, { source: 'webhook' });
    return 'processed';
  }
  if (REFUND_EVENTS.includes(type)) {
    const entity = payload?.refund?.entity;
    if (!entity) return 'ignored';
    await require('./refunds.service').onGatewayRefund(entity, type);
    return 'processed';
  }
  logger.debug('razorpay webhook ignored', { event: type });
  return 'ignored';
}

/** Processes one stored event, if no one else is. Never throws. */
async function processEvent(eventId, now = new Date()) {
  const event = await WebhookEvent.findOneAndUpdate(
    {
      _id: eventId,
      status: { $in: ['received', 'failed'] },
      $or: [{ lockedUntil: { $exists: false } }, { lockedUntil: { $lt: now } }],
    },
    { $set: { lockedUntil: new Date(now.getTime() + LOCK_MS) }, $inc: { attempts: 1 } },
    { new: true }
  );
  if (!event) return null;
  try {
    const status = await handle(event);
    return WebhookEvent.findOneAndUpdate(
      { _id: event._id },
      { $set: { status, processedAt: new Date() }, $unset: { lockedUntil: 1, lastError: 1, nextAttemptAt: 1 } },
      { new: true }
    );
  } catch (err) {
    const dead = event.attempts >= MAX_ATTEMPTS;
    (dead ? logger.error : logger.warn)('webhook processing failed', {
      event: event.eventId,
      type: event.type,
      err: err.message,
    });
    return WebhookEvent.findOneAndUpdate(
      { _id: event._id },
      {
        $set: {
          status: dead ? 'dead' : 'failed',
          lastError: err.message,
          nextAttemptAt: new Date(Date.now() + backoffMs(event.attempts)),
        },
        $unset: { lockedUntil: 1 },
      },
      { new: true }
    );
  }
}

/** The webhook job: retry failed events that are due, and pick up any left unprocessed by a crash. */
async function retryDue(now = new Date(), { limit = 100 } = {}) {
  const due = await WebhookEvent.find({
    $or: [
      { status: 'failed', nextAttemptAt: { $lte: now } },
      { status: 'received', createdAt: { $lt: new Date(now.getTime() - 60000) } },
    ],
  })
    .select('_id')
    .limit(limit);
  for (const e of due) await processEvent(e._id, now);
  return due.length;
}

/** Admin: tries a dead event again from scratch (after fixing what made it fail). */
async function revive(id) {
  const event = await WebhookEvent.findOneAndUpdate(
    { _id: id, status: 'dead' },
    { $set: { status: 'failed', attempts: 0, nextAttemptAt: new Date() }, $unset: { lockedUntil: 1 } },
    { new: true }
  );
  if (!event) return null;
  return processEvent(event._id);
}

module.exports = { receive, processEvent, retryDue, revive, MAX_ATTEMPTS };
