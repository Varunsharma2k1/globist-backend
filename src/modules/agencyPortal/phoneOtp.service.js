/**
 * Business phone check for agencies: we text a 6-digit code (MSG91; in dev
 * it's printed in the server log) and the agency types it back. Only an
 * HMAC of the code is stored, it expires in 10 minutes, and 5 wrong tries
 * burn it.
 */
const crypto = require('crypto');
const env = require('../../config/env');
const { HttpError } = require('../../shared/http');
const User = require('../users/user.model');
const sms = require('../../integrations/sms');

const TTL_MS = 10 * 60 * 1000;
const RESEND_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;

/** Indian mobile numbers only (what MSG91 OTP serves): returns "+91XXXXXXXXXX" or null. */
function normalizePhone(input) {
  if (typeof input !== 'string') return null;
  let digits = input.replace(/[^\d]/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : null;
}

const hash = (userId, phone, code) =>
  crypto.createHmac('sha256', env.auth.jwtSecret).update(`agency-phone:${userId}:${phone}:${code}`).digest('hex');

async function sendCode(user, rawPhone) {
  const phone = normalizePhone(rawPhone);
  if (!phone) throw new HttpError(400, 'Enter a valid 10-digit Indian mobile number', 'INVALID_PHONE');
  const me = await User.findById(user._id).select('+agencyPhoneOtp');
  const last = me.agencyPhoneOtp?.sentAt?.getTime() || 0;
  const wait = Math.ceil((last + RESEND_MS - Date.now()) / 1000);
  if (wait > 0) throw new HttpError(429, `Wait ${wait}s before asking for a new code`, 'OTP_COOLDOWN');

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  me.agencyPhoneOtp = {
    phone,
    codeHash: hash(me._id, phone, code),
    expiresAt: new Date(Date.now() + TTL_MS),
    attempts: 0,
    sentAt: new Date(),
  };
  await me.save();
  try {
    await sms.sendOtpSms(phone, code);
  } catch {
    throw new HttpError(502, 'Could not send the SMS. Try again in a minute.', 'SMS_FAILED');
  }
  return { phone, expiresInSec: TTL_MS / 1000, resendInSec: RESEND_MS / 1000 };
}

async function verifyCode(user, rawPhone, rawCode) {
  const phone = normalizePhone(rawPhone);
  const code = typeof rawCode === 'string' ? rawCode.trim() : '';
  if (!phone || !/^\d{6}$/.test(code)) throw new HttpError(400, 'Enter the 6-digit code', 'INVALID_OTP');
  const me = await User.findById(user._id).select('+agencyPhoneOtp +agencyVerifiedPhone');
  const otp = me.agencyPhoneOtp;
  if (!otp?.codeHash || otp.phone !== phone || otp.expiresAt.getTime() < Date.now()) {
    throw new HttpError(400, 'This code has expired. Ask for a new one.', 'OTP_EXPIRED');
  }
  const expected = Buffer.from(otp.codeHash);
  const given = Buffer.from(hash(me._id, phone, code));
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    const attempts = (otp.attempts || 0) + 1;
    if (attempts >= MAX_ATTEMPTS) me.agencyPhoneOtp = undefined;
    else me.agencyPhoneOtp.attempts = attempts;
    await me.save();
    throw new HttpError(
      400,
      attempts >= MAX_ATTEMPTS ? 'Too many wrong tries. Ask for a new code.' : 'That code is not right',
      'OTP_WRONG'
    );
  }
  me.agencyPhoneOtp = undefined;
  me.agencyVerifiedPhone = phone;
  await me.save();
  return { phone, verified: true };
}

/** True when this account proved it owns `phone` (already normalised). */
async function isVerifiedPhone(userId, phone) {
  const me = await User.findById(userId).select('+agencyVerifiedPhone').lean();
  return Boolean(phone && me?.agencyVerifiedPhone === phone);
}

module.exports = { normalizePhone, sendCode, verifyCode, isVerifiedPhone };
