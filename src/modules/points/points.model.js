/**
 * One line in a traveller's points history. Balance = sum of `available`
 * (redeem lines are negative). Points are not money: no cash-out, no transfer.
 *
 *   tape      a verified tape tagged to a trip (one per person per booking)
 *   referral  someone completed a trip booked through your tape
 *   redeem    spent on a booking (off for launch: POINTS_REDEEM_ENABLED)
 *   adjust    admin / migration (e.g. the old wallet balance)
 *
 * pending -> available once unlocksAt passes (trip ended + POINTS_UNLOCK_DAYS),
 * the booking isn't disputed, and (if needsApproval) an admin approved it.
 * void = never counts (cap reached, booking cancelled, admin voided...).
 */
const mongoose = require('mongoose');

const pointsEntrySchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: ['tape', 'referral', 'redeem', 'adjust'], required: true },
    points: { type: Number, required: true }, // negative for redeem
    status: { type: String, enum: ['pending', 'available', 'void'], default: 'pending' },
    booking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking' },
    stayBooking: { type: mongoose.Schema.Types.ObjectId, ref: 'StayBooking' },
    reel: { type: mongoose.Schema.Types.ObjectId, ref: 'Reel' },
    unlocksAt: { type: Date },
    // No passed check-in: an admin must approve before it unlocks.
    needsApproval: { type: Boolean, default: false },
    reason: { type: String, default: '' }, // cap | booking_cancelled | wallet_migration | admin note
    decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    decidedAt: { type: Date },
  },
  { timestamps: true }
);

pointsEntrySchema.index({ user: 1, createdAt: -1 });
pointsEntrySchema.index(
  { status: 1, unlocksAt: 1 },
  { name: 'unlock_queue', partialFilterExpression: { status: 'pending' } }
);
// One tape reward per person per booking (trip or stay), one referral per booking.
pointsEntrySchema.index(
  { booking: 1, user: 1 },
  { name: 'one_tape_per_person', unique: true, partialFilterExpression: { type: 'tape', booking: { $exists: true } } }
);
pointsEntrySchema.index(
  { stayBooking: 1, user: 1 },
  {
    name: 'one_stay_tape_per_person',
    unique: true,
    partialFilterExpression: { type: 'tape', stayBooking: { $exists: true } },
  }
);
pointsEntrySchema.index(
  { booking: 1 },
  {
    name: 'one_referral_per_booking',
    unique: true,
    partialFilterExpression: { type: 'referral', booking: { $exists: true } },
  }
);
pointsEntrySchema.index(
  { stayBooking: 1 },
  {
    name: 'one_referral_per_stay_booking',
    unique: true,
    partialFilterExpression: { type: 'referral', stayBooking: { $exists: true } },
  }
);
pointsEntrySchema.index(
  { user: 1, reason: 1 },
  {
    name: 'one_wallet_migration',
    unique: true,
    partialFilterExpression: { type: 'adjust', reason: 'wallet_migration' },
  }
);
pointsEntrySchema.index({ reel: 1 }, { sparse: true });

module.exports = mongoose.model('PointsEntry', pointsEntrySchema);
