const mongoose = require('mongoose');

const paise = { type: Number, default: 0, min: 0, validate: { validator: Number.isInteger, message: 'Whole paise' } };

/**
 * What this booking costs and what has been paid (tripPayments.js), in paise.
 * The terms (`policy` snapshot, totals, due date) are written once when the
 * booking is made and are immutable: later changes to the trip's price or the
 * agency's payment settings never alter them. Only the running totals move,
 * each by guarded atomic updates.
 */
const paymentPlanSchema = new mongoose.Schema(
  {
    currency: { type: String, default: 'INR' },
    option: { type: String, enum: ['minimum', 'full'], immutable: true }, // what the traveller chose
    payablePaise: { ...paise, immutable: true }, // the whole trip, after any discount
    minimumPaise: { ...paise, immutable: true }, // smallest amount that confirms it
    dueNowPaise: { ...paise, immutable: true }, // what the first payment asked for
    balanceDueAt: { type: Date, immutable: true }, // the rest is due by then (null: paid in full)
    amountPaidPaise: paise, // captured money that counted towards the trip
    outstandingPaise: paise, // payable - paid
    amountRefundedPaise: paise, // of what was paid, refunded (cancellation / admin)
    // Payments already counted (so the same money can never count twice).
    applied: [
      {
        _id: false,
        payment: { type: mongoose.Schema.Types.ObjectId, ref: 'Payment' },
        amount: { type: Number, min: 0 },
        at: { type: Date, default: Date.now },
      },
    ],
    remindersSent: [Number], // balance reminders sent (days before the due date)
    overdueNotifiedAt: Date,
    // The full policy and quote at booking time (tripPaymentPolicy.quote + config).
    policy: { type: mongoose.Schema.Types.Mixed, immutable: true },
  },
  { _id: false }
);

const bookingSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    trip: { type: mongoose.Schema.Types.ObjectId, ref: 'Trip', required: true },
    agency: { type: mongoose.Schema.Types.ObjectId, ref: 'Agency', required: true },
    agencyCode: { type: String }, // partner ID at booking time (Agency.code)
    checkIn: { type: Date, required: true },
    checkOut: { type: Date, required: true },
    adults: { type: Number, default: 1, min: 1 },
    children: { type: Number, default: 0, min: 0 },
    totalAmount: { type: Number, required: true },
    discount: { type: Number, default: 0 },
    taxAmount: { type: Number, default: 0 }, // GST charged on the trip price
    occupancy: { type: String, enum: ['quad', 'triple', 'double', 'single'] }, // room sharing picked
    platformFee: { type: Number, default: 0 }, // TripTape's fee (amount)
    platformFeePercent: { type: Number, default: 0 },
    // Rupee amounts this booking earns (see booking/rewards.js); rates stay on the server.
    rewards: { tape: { type: Number, default: 0 }, referral: { type: Number, default: 0 } },
    // Set when this booking's tagged tape was deleted: it can't be tagged (and rewarded) again.
    tapeUsedAt: Date,
    paymentMethod: { type: String, enum: ['upi', 'card', 'netbanking'], default: 'upi' },
    referralPointsUsed: { type: Number, default: 0 },
    status: { type: String, enum: ['pending', 'confirmed', 'completed', 'cancelled'], default: 'confirmed' },
    referredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    // Booked from a community "Join my trip" post (its author is referredBy).
    communityPost: { type: mongoose.Schema.Types.ObjectId, ref: 'CommunityPost' },
    // Razorpay flow (HLD C): pending -> confirmed on verified webhook/callback.
    payment: {
      provider: { type: String, enum: ['razorpay', 'none'], default: 'none' },
      orderId: { type: String, index: true, sparse: true },
      paymentId: { type: String },
      status: { type: String, enum: ['created', 'partially_paid', 'paid', 'failed', 'refunded'], default: undefined },
      refundRef: { type: String }, // recorded in the admin area once the money is sent back
      refundedAt: { type: Date },
    },
    holdExpiresAt: { type: Date },
    // Online payment terms and running totals (only on bookings paid online).
    paymentPlan: { type: paymentPlanSchema, default: undefined },
    // The refund owed after a cancellation, kept in step with its Refund records.
    refund: {
      amountPaise: { type: Number, min: 0 },
      refundedPaise: { type: Number, min: 0 },
      percent: Number, // of the trip price that stayed refundable (policy tier)
      feePaise: { type: Number, min: 0 }, // the cancellation fee kept
      status: { type: String, enum: ['none', 'pending', 'processing', 'refunded', 'failed'] },
      requestedAt: Date,
      refundedAt: Date,
    },
    cancelReason: { type: String, maxlength: 40 }, // hold_expired | balance_overdue | traveller | agency
    clientKey: { type: String, select: false }, // idempotency: one booking per (user, clientKey)
    confirmedEffectsAt: Date, // stats, referral and notifications for a confirmed booking ran (once)
    // Seats taken on the trip's departure batch (given back on cancel).
    departureStart: { type: Date },
    seatsReserved: { type: Number, default: 0 },
    cancelledBy: { type: String, enum: ['traveller', 'agency', 'system'] },
    cancelledAt: { type: Date }, // missing on bookings cancelled before this was recorded
    // When we asked the traveller to rate the trip (sent once, after it ends).
    rateNudgedAt: { type: Date },
    // Co-travellers who joined this pass through the owner's share link
    // (at most adults + children - 1). See booking/passes.service.js.
    companions: [
      {
        _id: false,
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        joinedAt: { type: Date, default: Date.now },
      },
    ],
    // The one live share link: only a SHA-256 of the token is stored.
    passInvite: { tokenHash: { type: String }, expiresAt: { type: Date } },
  },
  { timestamps: true }
);

// The referral amount is the referrer's, not the booker's: it never leaves the
// server (it would also give away the rate).
bookingSchema.set('toJSON', {
  transform: (_doc, ret) => {
    if (ret.rewards) delete ret.rewards.referral;
    delete ret.passInvite;
    return ret;
  },
});
// "N joined" on a Join my trip post: bookings made from it.
bookingSchema.index({ communityPost: 1 }, { sparse: true });
// Demand signals ("N booked this month") per trip.
bookingSchema.index({ trip: 1, createdAt: -1 });
// Agency dashboard, bookings list and earnings all filter by agency + status.
bookingSchema.index({ agency: 1, status: 1, checkIn: -1 });
// My Trips: a traveller's bookings, newest first, paged by _id.
bookingSchema.index({ user: 1, _id: -1 });
// Passes shared with me (co-traveller), and share-link lookup by token hash.
bookingSchema.index({ 'companions.user': 1, _id: -1 });
// Idempotent booking: a retried request with the same key finds the first booking.
bookingSchema.index(
  { user: 1, clientKey: 1 },
  { unique: true, partialFilterExpression: { clientKey: { $type: 'string' } }, name: 'client_key_unique' }
);
// One unpaid hold per traveller per departure (the database enforces it, not a cache).
bookingSchema.index(
  { user: 1, trip: 1, checkIn: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' }, name: 'one_pending_hold' }
);
// The hold-expiry job and the balance reminder / overdue job.
bookingSchema.index({ status: 1, holdExpiresAt: 1 }, { partialFilterExpression: { status: 'pending' } });
bookingSchema.index(
  { 'paymentPlan.balanceDueAt': 1 },
  { partialFilterExpression: { 'paymentPlan.outstandingPaise': { $gt: 0 } } }
);
bookingSchema.index(
  { 'passInvite.tokenHash': 1 },
  { unique: true, partialFilterExpression: { 'passInvite.tokenHash': { $type: 'string' } } }
);

module.exports = mongoose.model('Booking', bookingSchema);
