const mongoose = require('mongoose');

const reelSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    agency: { type: mongoose.Schema.Types.ObjectId, ref: 'Agency' },
    agencyCode: { type: String }, // partner ID of the tagged business (Agency.code)
    booking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking' },
    // A tape from a hostel/stay: the stay it shows and the stay booking that earned the tag.
    stay: { type: mongoose.Schema.Types.ObjectId, ref: 'Stay' },
    stayBooking: { type: mongoose.Schema.Types.ObjectId, ref: 'StayBooking' },
    caption: { type: String, default: '' },
    tags: [{ type: String }],
    location: { type: String, default: '' },
    isAffiliate: { type: Boolean, default: false },
    // A promo tape posted by the agency itself, about one of its own trips.
    // Shown as "From the agency" and never counted as a verified traveller tape.
    postedByAgency: { type: Boolean, default: false },
    trip: { type: mongoose.Schema.Types.ObjectId, ref: 'Trip' },
    likes: { type: Number, default: 0 },
    comments: { type: Number, default: 0 },
    shares: { type: Number, default: 0 },
    imageType: { type: String, default: 'mountain' },
    mediaUrl: { type: String, default: '' }, // For base64 user uploads
    // Legacy: likes now live in the Like collection. Hidden from every query.
    likedBy: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }], select: false },
    musicTitle: { type: String, default: '' },
    // Posted with "Sound off": the transcoder drops the audio track, and the
    // app always plays this tape silent (its sound button can't turn it on).
    muted: { type: Boolean, default: false },
    creatorHandle: { type: String, default: '' },
    creatorTier: { type: String, enum: ['bronze', 'silver', 'gold', 'elite'], default: 'bronze' },
    views: { type: Number, default: 0 },
    // HLD upload pipeline: raw upload -> transcode worker -> HLS on the CDN.
    // Legacy reels (direct mediaUrl) are 'ready' by default.
    status: { type: String, enum: ['processing', 'ready', 'failed'], default: 'ready', index: true },
    rawKey: { type: String },
    hlsUrl: { type: String, default: '' },
    thumbnailUrl: { type: String, default: '' },
    // Lowercased, trimmed `location`: the same key places use, indexed so
    // region/spot pages find their tapes without scanning (set on save).
    locationKey: { type: String, default: '' },
  },
  { timestamps: true }
);

reelSchema.pre('save', function setLocationKey() {
  if (this.isModified('location') || this.locationKey == null) {
    this.locationKey = String(this.location || '')
      .trim()
      .toLowerCase();
  }
});
reelSchema.index({ locationKey: 1, createdAt: -1, _id: -1 });

// One index per way the app lists reels, so none of them scans the whole
// collection and sorts it in memory (that gets slower with every new reel).
//   feed (newest first, playable only) → status + createdAt + _id (the cursor)
//   a person's tapes (profile, /mine)  → user + createdAt
//   an agency's tapes                  → agency + createdAt (trip and stay tapes)
//   trending (most liked)              → status + likes
reelSchema.index({ status: 1, createdAt: -1, _id: -1 });
reelSchema.index({ user: 1, createdAt: -1 });
reelSchema.index({ agency: 1, createdAt: -1 });
reelSchema.index({ status: 1, likes: -1 });
//   a stay's guest tapes                → stay + createdAt (only stay tapes indexed)
//   "already posted for this stay?"     → stayBooking
reelSchema.index({ stay: 1, createdAt: -1 }, { partialFilterExpression: { stay: { $type: 'objectId' } } });
reelSchema.index({ stayBooking: 1 }, { partialFilterExpression: { stayBooking: { $type: 'objectId' } } });
// One tape per uploaded file: a retried "post" finds the tape it already
// made (see POST /api/media/reels). Only reels with a rawKey are indexed.
reelSchema.index({ rawKey: 1 }, { unique: true, partialFilterExpression: { rawKey: { $type: 'string' } } });

module.exports = mongoose.model('Reel', reelSchema);
