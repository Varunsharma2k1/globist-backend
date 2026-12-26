/**
 * Hostels and stays, run by business partner accounts (the Agency doc is
 * the business; one business can list several properties).
 *
 *   Stay         a property: where it is, photos, rules, and its room types
 *   StayNight    beds/rooms taken for one room type on one night (stock)
 *   StayBooking  a traveller's booking: one room type, a date range, a count
 *
 * Dates are calendar days as 'YYYY-MM-DD' strings (check-in day .. the day
 * before check-out), so there are no timezone surprises around midnight.
 */
const mongoose = require('mongoose');

const { Schema } = mongoose;
const ref = (name, required = true) => ({ type: Schema.Types.ObjectId, ref: name, required });

// One property per stays business: a hostel or homestay account is one
// place (agencies, by contrast, list as many trips as they like).
const LIMITS = { staysPerBusiness: 1, roomTypes: 12, units: 200, maxNights: 30, maxUnitsPerBooking: 12 };

const roomSchema = new Schema({
  name: { type: String, required: true, trim: true, maxlength: 60 }, // "6-bed mixed dorm"
  kind: { type: String, enum: ['dorm', 'private'], required: true }, // dorm = priced per bed
  sleeps: { type: Number, min: 1, max: 20, required: true }, // people per bed (1) or per room
  units: { type: Number, min: 1, max: LIMITS.units, required: true }, // beds (dorm) or rooms (private)
  pricePerNight: { type: Number, min: 100, max: 500000, required: true }, // per bed / per room
  gender: { type: String, enum: ['mixed', 'female', 'male'], default: 'mixed' }, // dorms only
});

const staySchema = new Schema(
  {
    agency: ref('Agency'),
    name: { type: String, required: true, trim: true, maxlength: 80 },
    kind: { type: String, enum: ['hostel', 'homestay', 'guesthouse', 'hotel', 'camp'], default: 'hostel' },
    description: { type: String, default: '', maxlength: 1500 },
    location: { type: String, default: '', maxlength: 120 }, // "Old Manali, Himachal Pradesh"
    address: { type: String, default: '', maxlength: 240 },
    region: ref('Region', false), // worked out from `location`
    photos: [{ type: String }],
    amenities: [{ type: String }],
    houseRules: { type: String, default: '', maxlength: 1000 },
    checkInTime: { type: String, default: '12:00' },
    checkOutTime: { type: String, default: '10:00' },
    gstPercent: { type: Number, enum: [0, 5, 12, 18], default: 0 },
    // How much a traveller gets back on cancelling (see stays.refunds.js).
    cancellationPolicy: { type: String, enum: ['flexible', 'moderate', 'strict'], default: 'moderate' },
    // How guests pay (stays.paymentPolicy.js). No mode = follows STAYS_PAY_ONLINE.
    paymentPolicy: {
      mode: { type: String, enum: ['pay_at_property', 'full_online', 'deposit'] },
      depositPercent: { type: Number, min: 10, max: 90 },
    },
    rooms: { type: [roomSchema], default: [] },
    startingPrice: { type: Number, default: 0 }, // cheapest room/bed per night
    status: { type: String, enum: ['draft', 'live', 'paused'], default: 'draft' },
  },
  { timestamps: true }
);
staySchema.index({ region: 1, status: 1, startingPrice: 1 });
staySchema.index({ agency: 1, updatedAt: -1 });
staySchema.index({ status: 1, startingPrice: 1, _id: 1 }); // search across India, cheapest first

const nightSchema = new Schema({
  stay: ref('Stay'),
  room: { type: Schema.Types.ObjectId, required: true },
  date: { type: String, required: true }, // YYYY-MM-DD
  booked: { type: Number, default: 0, min: 0 },
});
nightSchema.index({ stay: 1, room: 1, date: 1 }, { unique: true });

const bookingSchema = new Schema(
  {
    user: ref('User'),
    stay: ref('Stay'),
    agency: ref('Agency'),
    agencyCode: String, // partner ID at booking time (Agency.code)
    room: { type: Schema.Types.ObjectId, required: true },
    roomName: String, // snapshot: what the traveller booked even if the host renames it
    roomKind: String,
    units: { type: Number, required: true, min: 1 },
    guests: { type: Number, required: true, min: 1 },
    checkIn: { type: String, required: true }, // YYYY-MM-DD
    checkOut: { type: String, required: true },
    nights: { type: Number, required: true },
    pricePerNight: Number,
    baseAmount: Number,
    gstPercent: Number,
    taxAmount: Number,
    totalAmount: Number,
    phone: { type: String, default: '' },
    // Rupee amount a tape about this stay earns, worked out on the server like a trip's (booking/rewards.js).
    rewards: { tape: { type: Number, default: 0 } },
    // Set when this stay's tagged tape was deleted: it can't be tagged (and rewarded) again.
    tapeUsedAt: Date,
    // pending = beds held until paid online (only when online payment is on; expires at holdExpiresAt).
    // Becomes 'completed' automatically on the checkout day (maintenance job); unlocks "post a tape".
    status: { type: String, enum: ['pending', 'confirmed', 'cancelled', 'completed'], default: 'confirmed' },
    holdExpiresAt: Date,
    // How it was paid (stays.payments.js). provider 'none' = nothing collected online.
    payment: {
      provider: { type: String, enum: ['none', 'razorpay'] },
      orderId: String,
      paymentId: String,
      amount: Number, // rupees charged
      currency: { type: String, default: 'INR' },
      status: { type: String, enum: ['created', 'paid', 'failed'] },
      paidAt: Date,
    },
    // The payment plan at booking time (stays.paymentPolicy.js) and what was paid, in paise.
    paymentPlan: {
      type: new Schema(
        {
          mode: { type: String, enum: ['pay_at_property', 'full_online', 'deposit'], immutable: true },
          depositPercent: { type: Number, immutable: true },
          totalPaise: { type: Number, min: 0, immutable: true },
          dueNowPaise: { type: Number, min: 0, immutable: true }, // paid online when booking
          payAtPropertyPaise: { type: Number, min: 0, immutable: true }, // paid to the host on arrival
          amountPaidPaise: { type: Number, min: 0, default: 0 },
          amountRefundedPaise: { type: Number, min: 0, default: 0 },
          applied: [{ _id: false, payment: Schema.Types.ObjectId, amount: Number, at: Date }],
        },
        { _id: false }
      ),
      default: undefined,
    },
    // 'system' = an unpaid hold that expired or whose payment failed.
    cancelledBy: { type: String, enum: ['traveller', 'host', 'system'] },
    cancelledAt: Date,
    cancelReason: { type: String, maxlength: 40 },
    // Snapshot at booking time: a later change by the host never alters this deal.
    cancellationPolicy: { type: String, enum: ['flexible', 'moderate', 'strict'], default: 'moderate' },
    // Written when cancelled (stays.refunds.js): none | initiated -> (processing at the gateway) -> refunded | failed.
    refund: {
      percent: Number,
      amount: Number,
      status: { type: String, enum: ['none', 'initiated', 'processing', 'refunded', 'failed'] },
      initiatedAt: Date,
      refundedAt: Date,
      ref: String,
    },
    clientKey: String, // idempotency: one booking per (user, clientKey)
  },
  { timestamps: true }
);
bookingSchema.index({ user: 1, _id: -1 });
bookingSchema.index({ agency: 1, status: 1, checkIn: 1 });
bookingSchema.index({ status: 1, checkOut: 1 }); // the maintenance job that completes finished stays
// The refund job: only bookings with a refund still on its way are indexed.
bookingSchema.index({ 'refund.status': 1 }, { partialFilterExpression: { 'refund.status': 'initiated' } });
// Payments: find a booking from its gateway order / refund id, and expire unpaid holds.
bookingSchema.index({ 'payment.orderId': 1 }, { partialFilterExpression: { 'payment.orderId': { $type: 'string' } } });
bookingSchema.index({ 'refund.ref': 1 }, { partialFilterExpression: { 'refund.ref': { $type: 'string' } } });
bookingSchema.index({ status: 1, holdExpiresAt: 1 }, { partialFilterExpression: { status: 'pending' } });
bookingSchema.index(
  { user: 1, clientKey: 1 },
  { unique: true, partialFilterExpression: { clientKey: { $type: 'string' } } }
);

module.exports = {
  LIMITS,
  Stay: mongoose.model('Stay', staySchema),
  StayNight: mongoose.model('StayNight', nightSchema),
  StayBooking: mongoose.model('StayBooking', bookingSchema),
};
