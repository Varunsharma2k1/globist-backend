const mongoose = require('mongoose');

const bookingSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    trip: { type: mongoose.Schema.Types.ObjectId, ref: 'Trip', required: true },
    agency: { type: mongoose.Schema.Types.ObjectId, ref: 'Agency', required: true },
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
    paymentMethod: { type: String, enum: ['upi', 'card', 'netbanking'], default: 'upi' },
    referralPointsUsed: { type: Number, default: 0 },
    status: { type: String, enum: ['pending', 'confirmed', 'completed', 'cancelled'], default: 'confirmed' },
    referredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    // Razorpay flow (HLD C): pending -> confirmed on verified webhook/callback.
    payment: {
      provider: { type: String, enum: ['razorpay', 'none'], default: 'none' },
      orderId: { type: String, index: true, sparse: true },
      paymentId: { type: String },
      status: { type: String, enum: ['created', 'paid', 'failed', 'refunded'], default: undefined },
    },
    holdExpiresAt: { type: Date },
    // Seats taken on the trip's departure batch (given back on cancel).
    departureStart: { type: Date },
    seatsReserved: { type: Number, default: 0 },
    cancelledBy: { type: String, enum: ['traveller', 'agency', 'system'] },
    // When we asked the traveller to rate the trip (sent once, after it ends).
    rateNudgedAt: { type: Date },
  },
  { timestamps: true }
);

// The referral amount is the referrer's, not the booker's: it never leaves the
// server (it would also give away the rate).
bookingSchema.set('toJSON', {
  transform: (_doc, ret) => {
    if (ret.rewards) delete ret.rewards.referral;
    return ret;
  },
});
// Demand signals ("N booked this month") per trip.
bookingSchema.index({ trip: 1, createdAt: -1 });

module.exports = mongoose.model('Booking', bookingSchema);
