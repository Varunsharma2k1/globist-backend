const mongoose = require('mongoose');
const { makeFor } = require('./usernames');
const bcrypt = require('bcryptjs');
const env = require('../../config/env');

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    phone: { type: String, unique: true, sparse: true, trim: true },
    email: { type: String, unique: true, sparse: true, trim: true, lowercase: true },
    // Google-only accounts have no password.
    password: {
      type: String,
      required: function () {
        return !this.googleId;
      },
    },
    googleId: { type: String, unique: true, sparse: true },
    authProvider: { type: String, enum: ['email', 'google'], default: 'email' },
    role: { type: String, enum: ['traveler', 'creator', 'agency'], default: 'traveler' },
    // True for brand-new accounts until they pick traveler/creator/agency.
    // Defaults to false so pre-existing (seeded) users aren't prompted.
    needsAccountType: { type: Boolean, default: false },
    interests: [{ type: String }],
    // Public @handle: unique, lowercase letters / numbers / . / _ (given at sign-up from
    // the name, changeable in Edit profile; rules in usernames.js).
    username: { type: String, unique: true, sparse: true, lowercase: true, trim: true },
    // Author of the communities' starter posts (communities.starter.js), not a
    // person: no email or password, so nobody can sign in as it.
    starterAuthor: { type: Boolean },
    website: { type: String, default: '' },
    bio: { type: String, default: '' },
    location: { type: String, default: '' },
    avatar: { type: String, default: '' },
    referralPoints: { type: Number, default: 0 },
    explorerTier: { type: String, enum: ['bronze', 'silver', 'gold', 'elite'], default: 'bronze' },
    stats: {
      trips: { type: Number, default: 0 },
      followers: { type: Number, default: 0 },
      following: { type: Number, default: 0 },
      bookingsInspired: { type: Number, default: 0 },
      reviews: { type: Number, default: 0 },
    },
    wishlist: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Trip' }],
    isVerified: { type: Boolean, default: false },
    otpCode: { type: String },
    // Password reset by emailed code: only an HMAC of the code is stored.
    passwordReset: { codeHash: String, expiresAt: Date, attempts: { type: Number, default: 0 } },
    passwordChangedAt: { type: Date },
    otpExpiry: { type: Date },
    // Agency business phone check (agency portal): only a hash of the code is kept.
    agencyPhoneOtp: {
      type: { phone: String, codeHash: String, expiresAt: Date, attempts: Number, sentAt: Date },
      select: false,
    },
    // The last business phone this account proved it owns (by OTP).
    agencyVerifiedPhone: { type: String, select: false },
    // FCM device tokens for push (notifications module owns these).
    // Question of the day: days in a row this account has voted (content days, see daily/day.js).
    qotdStreak: { count: { type: Number, default: 0 }, lastDay: { type: String, default: null } },
    deviceTokens: [{ token: String, platform: { type: String, enum: ['android', 'ios', 'web'] }, updatedAt: Date }],
  },
  { timestamps: true }
);

// Hash password before save
// (async, no next(): Mongoose 9 waits for the returned promise.)
userSchema.pre('save', async function () {
  if (!this.password || !this.isModified('password')) return;
  const salt = await bcrypt.genSalt(env.auth.bcryptRounds);
  this.password = await bcrypt.hash(this.password, salt);
});

// Every new account gets a free @username from its name ("riya.kapoor",
// "riya.kapoor_", "riya.kapoor42"…); they can change it in Edit profile.
// Starter authors (and anyone created with a username) keep theirs.
userSchema.pre('validate', async function () {
  if (!this.isNew || this.username || this.starterAuthor) return;
  this.username = await makeFor(this.constructor, this.name);
});

// Compare password
userSchema.methods.comparePassword = async function (candidatePassword) {
  if (!this.password) return false; // Google-only account
  return bcrypt.compare(candidatePassword, this.password);
};

// Calculate explorer tier based on bookings inspired
userSchema.methods.calculateTier = function () {
  const b = this.stats.bookingsInspired;
  if (b >= 50) return 'elite';
  if (b >= 25) return 'gold';
  if (b >= 10) return 'silver';
  return 'bronze';
};

module.exports = mongoose.model('User', userSchema);
