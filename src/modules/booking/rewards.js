/**
 * What a traveller earns from a booking, worked out on the server only. The
 * app is sent the rupee amounts, never the rates (set in env, see config).
 *
 *   tape:     posting a tape tagging the agency after the trip
 *   referral: someone booking through your tape
 */
const env = require('../../config/env');

const tapeReward = (baseAmount) =>
  Math.min(env.rewards.tapeCap, Math.floor((baseAmount * env.rewards.tapePercent) / 100));

const referralReward = (baseAmount) => Math.floor((baseAmount * env.rewards.referralPercent) / 100);

module.exports = { tapeReward, referralReward };
