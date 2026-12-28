const mongoose = require('mongoose');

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
    // WhatsApp mode: requested -> (traveller: "I've paid") confirmed -> (trip ends) completed.
    //   requested -> expired (hold ran out unpaid) | cancelled
    //   confirmed -> disputed (agency: "not my customer") -> admin decides
    // pending = in-app payment hold (razorpay mode only).
    status: {
      type: String,
      enum: ['requested', 'pending', 'confirmed', 'completed', 'cancelled', 'expired', 'disputed'],
      default: 'confirmed',
    },
    // Short code both sides quote on WhatsApp ("Ref TT-7K2Q9M").
    code: { type: String },
    confirmedBy: { type: String, enum: ['traveller', 'agency', 'admin', 'payment'] },
    confirmedAt: { type: Date },
    // Optional screenshot of the payment: a PRIVATE file (never public).
    // Seen by the booker, that agency and admins, through expiring links only.
    paymentProof: { key: { type: String }, uploadedAt: { type: Date } },
    // Points for whoever's tape this was booked through: 'pending' until the
    // trip completes, then 'awarded' (pending points) or 'blocked' (self-referral...).
    referralStatus: { type: String, enum: ['pending', 'awarded', 'blocked'] },
    // Trip-day check-ins (booker and each companion, once each). Only the
    // result and a rounded position (2 decimals, ~1 km) are kept: never a trail.
    checkins: [
      {
        _id: false,
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        at: Date,
        passed: Boolean,
        latRounded: Number,
        lngRounded: Number,
      },
    ],
    // One verified tape per person on the booking (booker + each companion).
    tapeSlots: [
      {
        _id: false,
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        reel: { type: mongoose.Schema.Types.ObjectId, ref: 'Reel' },
        usedAt: Date,
      },
    ],
    // The agency objected ("not my customer"…): no points move until an admin decides.
    dispute: {
      reason: { type: String, enum: ['not_my_customer', 'not_paid', 'cancelled'] },
      by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      at: { type: Date },
    },
    // The tape the traveller booked from (its creator is the referrer).
    sourceReel: { type: mongoose.Schema.Types.ObjectId, ref: 'Reel' },
    referredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    // Booked from a community "Join my trip" post (its author is referredBy).
    communityPost: { type: mongoose.Schema.Types.ObjectId, ref: 'CommunityPost' },
    // Razorpay flow (HLD C): pending -> confirmed on verified webhook/callback.
    payment: {
      provider: { type: String, enum: ['razorpay', 'none'], default: 'none' },
      orderId: { type: String, index: true, sparse: true },
      paymentId: { type: String },
      status: { type: String, enum: ['created', 'paid', 'failed', 'refunded'], default: undefined },
      refundRef: { type: String }, // recorded in the admin area once the money is sent back
      refundedAt: { type: Date },
    },
    holdExpiresAt: { type: Date },
    // Seats taken on the trip's departure batch (given back on cancel).
    departureStart: { type: Date },
    seatsReserved: { type: Number, default: 0 },
    cancelledBy: { type: String, enum: ['traveller', 'agency', 'system', 'admin'] },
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
    // The file key stays on the server: the app only learns there is one.
    ret.paymentProof = { attached: Boolean(ret.paymentProof?.key) };
    // Who checked in, never where.
    if (ret.checkins) ret.checkins = ret.checkins.map(({ user, at, passed }) => ({ user, at, passed }));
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
bookingSchema.index(
  { 'passInvite.tokenHash': 1 },
  { unique: true, partialFilterExpression: { 'passInvite.tokenHash': { $type: 'string' } } }
);

// Booking codes are unique.
bookingSchema.index({ code: 1 }, { unique: true, partialFilterExpression: { code: { $type: 'string' } } });
// One open request per traveller per departure (a double tap or two phones can't make two).
bookingSchema.index(
  { user: 1, trip: 1, checkIn: 1 },
  { unique: true, partialFilterExpression: { status: 'requested' }, name: 'one_open_request' }
);
// The expiry job: requests whose hold ran out.
bookingSchema.index(
  { status: 1, holdExpiresAt: 1 },
  { partialFilterExpression: { status: 'requested' }, name: 'request_expiry' }
);

module.exports = mongoose.model('Booking', bookingSchema);
