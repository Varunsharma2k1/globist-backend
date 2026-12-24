/**
 * The website's admin area. Admins are not app users: they live in their own
 * collection, so no app account (or its token) can ever open the admin area.
 * Create one with scripts/admin-user.js.
 */
const mongoose = require('mongoose');

const { Schema } = mongoose;

const adminUserSchema = new Schema(
  {
    username: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true, select: false },
    lastLoginAt: Date,
  },
  { timestamps: true, collection: 'admin_users' }
);

// Only a hash of the token is stored, so a database leak can't be used to sign in.
const adminSessionSchema = new Schema(
  {
    admin: { type: Schema.Types.ObjectId, ref: 'AdminUser', required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, collection: 'admin_sessions' }
);
adminSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

// Who did what: kept for good.
const adminActionSchema = new Schema(
  {
    admin: { type: String, required: true }, // username, so it survives the account
    action: { type: String, required: true }, // "Approved a business"
    target: { type: String, default: '' }, // its name
    targetId: String,
    details: { type: String, default: '' },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'admin_actions' }
);
adminActionSchema.index({ createdAt: -1 });

module.exports = {
  AdminUser: mongoose.model('AdminUser', adminUserSchema),
  AdminSession: mongoose.model('AdminSession', adminSessionSchema),
  AdminAction: mongoose.model('AdminAction', adminActionSchema),
};
