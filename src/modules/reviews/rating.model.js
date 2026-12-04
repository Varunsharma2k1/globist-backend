const mongoose = require('mongoose');

/**
 * A traveller's star rating for a finished trip: one per booking, editable.
 * Only these feed Agency.rating / reviewCount, and they are the only
 * reviews shown on an agency's page (the agency can reply once).
 */
const ratingSchema = new mongoose.Schema(
  {
    booking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true, unique: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    agency: { type: mongoose.Schema.Types.ObjectId, ref: 'Agency', required: true },
    trip: { type: mongoose.Schema.Types.ObjectId, ref: 'Trip' },
    stars: { type: Number, required: true, min: 1, max: 5 },
    text: { type: String, trim: true, maxlength: 1000, default: '' },
    // The agency's public reply (one, editable).
    reply: {
      text: { type: String, trim: true, maxlength: 1000 },
      at: { type: Date },
    },
    // Moderation: hidden ratings don't count and aren't shown.
    hidden: { type: Boolean, default: false },
  },
  { timestamps: true }
);

ratingSchema.index({ agency: 1, hidden: 1, createdAt: -1 });
ratingSchema.index({ user: 1 });

module.exports = mongoose.model('TripRating', ratingSchema);
