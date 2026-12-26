/**
 * Money records. Every amount is integer paise (₹1 = 100), never a float.
 *
 *   Payment         one amount we ask a traveller to pay for one booking
 *                   (a trip deposit, a trip balance, a stay prepayment).
 *                   Owns a Razorpay order and the payment state machine.
 *   PaymentAttempt  one try at paying it (a card that failed, then UPI that
 *                   worked): one row per Razorpay payment id.
 *   Refund          money going back for one Payment, tracked until Razorpay
 *                   says it's processed.
 *   WebhookEvent    every Razorpay webhook we received, stored once by its
 *                   event id (duplicates are dropped), then processed.
 *   LedgerEntry     append-only money history: +capture, -refund. Never
 *                   updated or deleted; reconciliation checks it.
 *
 * A booking (trip Booking or StayBooking) is referenced by `kind` + `booking`.
 */
const mongoose = require('mongoose');
const { STATES, REFUND_STATES } = require('./payment.states');

const { Schema } = mongoose;
const id = (ref, required = true) => ({ type: Schema.Types.ObjectId, ref, required });
const paise = (extra = {}) => ({
  type: Number,
  default: 0,
  min: 0,
  validate: { validator: Number.isInteger, message: 'Amounts are whole paise' },
  ...extra,
});
const KINDS = ['trip', 'stay'];

// One line of an append-only history kept on a document (state changes).
const historySchema = new Schema(
  {
    from: String,
    to: String,
    at: { type: Date, default: Date.now },
    source: String, // checkout | webhook | reconcile | expiry | api | refund
    note: String,
  },
  { _id: false }
);

const paymentSchema = new Schema(
  {
    user: id('User'),
    kind: { type: String, enum: KINDS, required: true },
    booking: { type: Schema.Types.ObjectId, required: true },
    // initial = the payment that confirms a booking; balance = paying the rest later (trips).
    stage: { type: String, enum: ['initial', 'balance'], required: true },
    // What the traveller chose: full | minimum (trip deposit) | deposit (stay) | balance.
    option: { type: String, enum: ['full', 'minimum', 'deposit', 'balance'], required: true },
    amount: paise({ required: true, min: 100 }),
    currency: { type: String, default: 'INR' },
    status: { type: String, enum: STATES, default: 'created' },
    // True while money can still arrive for it. One open payment per booking + stage (index below).
    isOpen: { type: Boolean, default: true },
    expiresAt: Date, // the payment window; reconciliation closes it after this
    razorpayOrderId: String,
    razorpayPaymentId: String, // the captured gateway payment
    amountCaptured: paise(),
    amountRefunded: paise(), // refunds Razorpay has processed
    amountRefundPending: paise(), // refunds asked for, not processed yet
    // Refund ids holding part of amountRefundPending / already settled: makes reserving idempotent.
    refundReservations: { type: [Schema.Types.ObjectId], default: undefined },
    refundsDone: { type: [Schema.Types.ObjectId], default: undefined },
    // Refunds Razorpay processed after we had marked them failed (counted once, late).
    lateRefunds: { type: [Schema.Types.ObjectId], default: undefined },
    // Captured but not yet added to the booking: the apply step (and its retry) looks for this.
    needsApply: { type: Boolean, default: undefined },
    appliedAt: Date,
    appliedAmount: paise({ default: undefined }), // how much of it counted towards the booking
    attemptCount: { type: Number, default: 0 },
    idempotencyKey: String,
    version: { type: Number, default: 0 }, // optimistic lock: bumped on every change
    history: [historySchema],
  },
  { timestamps: true }
);
const stringField = (field) => ({ partialFilterExpression: { [field]: { $type: 'string' } } });
paymentSchema.index({ razorpayOrderId: 1 }, { unique: true, ...stringField('razorpayOrderId') });
paymentSchema.index({ razorpayPaymentId: 1 }, { unique: true, ...stringField('razorpayPaymentId') });
paymentSchema.index({ user: 1, idempotencyKey: 1 }, { unique: true, ...stringField('idempotencyKey') });
// Never two open payments for the same booking and stage (no double charge, no overpaying a balance).
paymentSchema.index(
  { kind: 1, booking: 1, stage: 1 },
  { unique: true, partialFilterExpression: { isOpen: true }, name: 'one_open_payment' }
);
paymentSchema.index({ kind: 1, booking: 1, createdAt: -1 });
paymentSchema.index({ user: 1, _id: -1 }); // payment history
paymentSchema.index({ expiresAt: 1 }, { partialFilterExpression: { isOpen: true } }); // expiry sweep
paymentSchema.index({ updatedAt: 1 }, { partialFilterExpression: { needsApply: true } }); // apply retry

const attemptSchema = new Schema(
  {
    payment: id('Payment'),
    razorpayPaymentId: { type: String, required: true },
    razorpayOrderId: String,
    attemptNumber: Number,
    status: { type: String, enum: ['created', 'authorized', 'captured', 'failed', 'refunded'], default: 'created' },
    method: String, // upi | card | netbanking | wallet | ...
    amount: paise(),
    errorCode: String,
    errorDescription: String,
    errorReason: String,
    history: [historySchema],
  },
  { timestamps: true }
);
attemptSchema.index({ razorpayPaymentId: 1 }, { unique: true });
attemptSchema.index({ payment: 1, attemptNumber: 1 });

const refundSchema = new Schema(
  {
    payment: id('Payment'),
    user: id('User'),
    kind: { type: String, enum: KINDS, required: true },
    booking: { type: Schema.Types.ObjectId, required: true },
    // The gateway payment being refunded: normally the Payment's captured one, or
    // a second capture on the same order (a duplicate, refunded in full).
    razorpayPaymentId: { type: String, required: true },
    amount: paise({ required: true, min: 100 }),
    // cancellation / admin: money that counted towards the booking.
    // excess / unapplied / duplicate: money that never counted (overpaid, booking gone, paid twice).
    reason: {
      type: String,
      enum: ['cancellation', 'admin', 'excess', 'unapplied', 'duplicate'],
      required: true,
    },
    status: { type: String, enum: REFUND_STATES, default: 'pending' },
    idempotencyKey: { type: String, required: true },
    razorpayRefundId: String,
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: Date.now },
    lockedUntil: Date, // a worker is sending it; others keep off until then
    lastError: String,
    processedAt: Date,
    // Razorpay processed it after we had marked it failed (and released its money): counted late, once.
    processedLate: Boolean,
    // Asked for more than the payment had left: refused before it was ever sent (no person needed).
    refused: Boolean,
    note: String,
    history: [historySchema],
  },
  { timestamps: true }
);
refundSchema.index({ idempotencyKey: 1 }, { unique: true });
refundSchema.index({ razorpayRefundId: 1 }, { unique: true, ...stringField('razorpayRefundId') });
refundSchema.index({ status: 1, nextAttemptAt: 1 }); // the refund retry sweep
refundSchema.index({ kind: 1, booking: 1 });
refundSchema.index({ payment: 1 });

const webhookEventSchema = new Schema(
  {
    eventId: { type: String, required: true },
    type: { type: String, required: true }, // payment.captured, refund.processed, ...
    entityId: String, // pay_... / rfnd_...
    payload: Schema.Types.Mixed, // the event's payload (payment / order / refund entities)
    status: { type: String, enum: ['received', 'processed', 'ignored', 'failed', 'dead'], default: 'received' },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: Date,
    lockedUntil: Date, // being processed; others keep off until then
    lastError: String,
    processedAt: Date,
  },
  { timestamps: true }
);
webhookEventSchema.index({ eventId: 1 }, { unique: true });
webhookEventSchema.index({ status: 1, nextAttemptAt: 1 }); // the webhook retry sweep

const ledgerSchema = new Schema(
  {
    type: { type: String, enum: ['capture', 'refund'], required: true },
    ref: { type: String, required: true }, // gateway id (pay_... / rfnd_...): one entry per money movement
    amount: { type: Number, required: true, validate: Number.isInteger }, // +capture / -refund, paise
    payment: id('Payment'),
    refund: id('Refund', false),
    kind: { type: String, enum: KINDS, required: true },
    booking: { type: Schema.Types.ObjectId, required: true },
    user: id('User'),
    at: { type: Date, default: Date.now },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
ledgerSchema.index({ type: 1, ref: 1 }, { unique: true });
ledgerSchema.index({ payment: 1 });
ledgerSchema.index({ kind: 1, booking: 1 });
// Append-only: refuse updates and deletes through the model.
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'deleteOne', 'deleteMany', 'findOneAndDelete']) {
  ledgerSchema.pre(op, () => {
    throw new Error('The ledger is append-only');
  });
}

module.exports = {
  KINDS,
  Payment: mongoose.model('Payment', paymentSchema),
  PaymentAttempt: mongoose.model('PaymentAttempt', attemptSchema),
  Refund: mongoose.model('Refund', refundSchema),
  WebhookEvent: mongoose.model('WebhookEvent', webhookEventSchema),
  LedgerEntry: mongoose.model('LedgerEntry', ledgerSchema),
};
