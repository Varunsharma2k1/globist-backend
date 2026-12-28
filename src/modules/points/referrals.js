/**
 * Worker step: bookings made through someone's tape that have now completed
 * give that person pending referral points (rules in points.service).
 * Each booking is settled once (referralStatus pending -> awarded | blocked).
 */
const logger = require('../../infra/logger');
const points = require('./points.service');

async function settleReferrals(limit = 200) {
  const Booking = require('../booking/booking.model');
  const due = await Booking.find({ status: 'completed', referralStatus: 'pending' })
    .select('user companions referredBy checkins checkOut totalAmount taxAmount platformFee')
    .limit(limit)
    .lean();
  let settled = 0;
  for (const booking of due) {
    try {
      const out = await points.awardReferral({ booking });
      await Booking.updateOne(
        { _id: booking._id, referralStatus: 'pending' },
        { $set: { referralStatus: out.status === 'awarded' ? 'awarded' : 'blocked' } }
      );
      settled += 1;
    } catch (err) {
      logger.warn('referral points failed', { booking: String(booking._id), err: err.message });
    }
  }
  return settled + (await settleStayReferrals(limit));
}

/** Same for stays booked through a tape (one booker, no companions). */
async function settleStayReferrals(limit) {
  const { StayBooking } = require('../stays/stay.models');
  const due = await StayBooking.find({ status: 'completed', referralStatus: 'pending' })
    .select('user referredBy checkins checkOut totalAmount taxAmount')
    .limit(limit)
    .lean();
  let settled = 0;
  for (const booking of due) {
    try {
      const out = await points.awardReferral({ booking, kind: 'stay' });
      await StayBooking.updateOne(
        { _id: booking._id, referralStatus: 'pending' },
        { $set: { referralStatus: out.status === 'awarded' ? 'awarded' : 'blocked' } }
      );
      settled += 1;
    } catch (err) {
      logger.warn('stay referral points failed', { booking: String(booking._id), err: err.message });
    }
  }
  return settled;
}

module.exports = { settleReferrals };
