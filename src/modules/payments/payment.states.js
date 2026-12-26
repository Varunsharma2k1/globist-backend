/**
 * The Payment state machine. Every status change goes through `move()`, which
 * only writes when the payment is in a state allowed to go to the new one, so
 * a duplicate or late event (a webhook after the checkout callback, a failure
 * after a capture) can never move a payment backwards.
 *
 *   created ──> pending ──> authorized ──> captured ──> refund_pending ──> refunded
 *      │           │  ▲          │            │  ▲            │
 *      │           ▼  │          ▼            │  └────────────┤ (refund failed)
 *      └──────> failed ┘ ───> expired         └──> partially_refunded
 *
 *   failed     the last attempt failed; the traveller may still retry on the
 *              same order until the payment window ends.
 *   expired    the window ended without money. If money arrives anyway (a
 *              slow UPI payment), it still moves to authorized/captured, so a
 *              late payment is never lost: the apply step refunds or uses it.
 *   captured   money is ours. Only refunds move it on; the refund states are
 *              worked out from the refund amounts (see refreshRefundState).
 *
 * Optimistic locking: every write also bumps `version`; callers that read,
 * decide, then write (refund status) check the version they read.
 */
const STATES = [
  'created',
  'pending',
  'authorized',
  'captured',
  'failed',
  'expired',
  'refund_pending',
  'partially_refunded',
  'refunded',
];

const NEXT = {
  created: ['pending', 'authorized', 'captured', 'failed', 'expired'],
  pending: ['authorized', 'captured', 'failed', 'expired'],
  failed: ['pending', 'authorized', 'captured', 'expired'],
  authorized: ['captured', 'failed', 'expired'],
  expired: ['authorized', 'captured'],
  captured: ['refund_pending', 'partially_refunded', 'refunded'],
  refund_pending: ['captured', 'partially_refunded', 'refunded'],
  partially_refunded: ['refund_pending', 'refunded'],
  refunded: [],
};

// States in which money can still arrive and the traveller may still pay.
const OPEN = ['created', 'pending', 'failed', 'authorized'];
// States in which money has been captured (whatever refunds followed).
const MONEY_IN = ['captured', 'refund_pending', 'partially_refunded', 'refunded'];

const REFUND_STATES = ['pending', 'processing', 'processed', 'failed'];

const canMove = (from, to) => Boolean(NEXT[from]?.includes(to));
/** Every state allowed to move to `to`. */
const sourcesOf = (to) => STATES.filter((s) => canMove(s, to));

/**
 * Moves a payment to `to` if its current state allows it. Returns the updated
 * payment, or null when it wasn't allowed (already there, or a later state).
 *
 * @param {Object} opts.filter  extra conditions (e.g. { razorpayPaymentId: null })
 * @param {Object} opts.set     fields to set in the same atomic write
 * @param {Object} opts.inc     counters to add to in the same atomic write
 */
async function move(paymentId, to, { source, note, filter = {}, set = {}, inc = {}, unset } = {}) {
  const { Payment } = require('./payment.models');
  let current = (await Payment.findById(paymentId).select('status').lean())?.status;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (!current || !canMove(current, to)) return null;
    // Compare-and-set on the status we just read: if another write moved it
    // first, nothing is written and we look again.
    const done = await Payment.findOneAndUpdate(
      { _id: paymentId, status: current, ...filter },
      {
        $set: { status: to, isOpen: OPEN.includes(to), ...set },
        $inc: { version: 1, ...inc },
        $push: { history: { from: current, to, source, note } },
        ...(unset ? { $unset: unset } : {}),
      },
      { new: true }
    );
    if (done) return done;
    const now = (await Payment.findById(paymentId).select('status').lean())?.status;
    if (now === current) return null; // same state: an extra condition in `filter` didn't hold
    current = now;
  }
  return null;
}

/** The refund state a payment should be in, from its amounts (the amounts are the truth). */
function refundStateOf(p) {
  if (p.amountCaptured > 0 && p.amountRefunded >= p.amountCaptured) return 'refunded';
  if (p.amountRefundPending > 0) return 'refund_pending';
  if (p.amountRefunded > 0) return 'partially_refunded';
  return 'captured';
}

/**
 * After refund amounts change, bring the status in line with them. Uses the
 * version as an optimistic lock and retries if another write got in between.
 */
async function refreshRefundState(paymentId, { source = 'refund', note } = {}) {
  const { Payment } = require('./payment.models');
  for (let attempt = 0; attempt < 5; attempt++) {
    const p = await Payment.findById(paymentId).lean();
    if (!p || !MONEY_IN.includes(p.status)) return p;
    const to = refundStateOf(p);
    if (to === p.status) return p;
    const done = await Payment.findOneAndUpdate(
      { _id: paymentId, version: p.version },
      {
        $set: { status: to },
        $inc: { version: 1 },
        $push: { history: { from: p.status, to, source, note } },
      },
      { new: true }
    ).lean();
    if (done) return done;
  }
  throw new Error(`Payment ${paymentId}: refund state kept changing`);
}

module.exports = {
  STATES,
  NEXT,
  OPEN,
  MONEY_IN,
  REFUND_STATES,
  canMove,
  sourcesOf,
  move,
  refundStateOf,
  refreshRefundState,
};
