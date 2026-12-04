const mongoose = require('mongoose');

const referralSchema = new mongoose.Schema(
  {
    creator: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    booking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true },
    reel: { type: mongoose.Schema.Types.ObjectId, ref: 'Reel' },
    pointsEarned: { type: Number, required: true },
    percentage: Number, // rate at the time (internal; never sent to the app)
  },
  { timestamps: true }
);

module.exports = mongoose.model('Referral', referralSchema);
