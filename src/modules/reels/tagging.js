/**
 * Tagging a tape to a trip booking: one verified tape per person on it.
 *
 * Slots: the booker and each companion who joined the shared pass get one
 * slot each (booking.tapeSlots). A slot is claimed with one atomic update,
 * so two uploads at once can't both use it, and a booker can't use a
 * companion's slot (it's keyed on who posts). Only once the trip is over and
 * not disputed/cancelled. Untagged tapes are always fine.
 *
 *   tripAffiliation(user, bookingId)  -> { agency, agencyCode, booking, isAffiliate }
 *   afterTagged(reel)                 -> links the slot to the tape + pending points
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const logger = require('../../infra/logger');
const Booking = require('../booking/booking.model');
const Agency = require('../trips/agency.model');
const { tripFinished } = require('../booking/booking.service');
const points = require('../points/points.service');

const same = (a, b) => String(a?._id || a) === String(b?._id || b);

async function tripAffiliation(user, bookingId) {
  if (typeof bookingId !== 'string' || !mongoose.isValidObjectId(bookingId)) {
    throw new HttpError(400, 'Invalid booking');
  }
  const booking = await Booking.findOne({
    _id: bookingId,
    $or: [{ user: user._id }, { 'companions.user': user._id }],
  }).select('user companions agency agencyCode status checkOut tapeUsedAt tapeSlots');
  if (!booking) throw new HttpError(403, 'You can only tag a trip you were on');
  // Only after the trip is over (and so can no longer be cancelled).
  if (!tripFinished(booking)) {
    if (!['confirmed', 'completed'].includes(booking.status)) {
      throw new HttpError(409, 'This booking can’t be tagged', 'BOOKING_NOT_TAGGABLE');
    }
    const back = booking.checkOut ? new Date(booking.checkOut).toDateString() : 'your return date';
    throw new HttpError(409, `You can post a tape for this trip after it ends (${back}).`, 'TRIP_NOT_FINISHED');
  }
  const taken = () => new HttpError(409, 'You already posted a tape for this trip', 'BOOKING_ALREADY_TAGGED');
  // Older bookings (before slots): a deleted tagged tape marked the booker's turn as used.
  const legacyUsed = same(booking.user, user._id) && booking.tapeUsedAt && !booking.tapeSlots?.length;
  if (legacyUsed) throw taken();
  const claimed = await Booking.updateOne(
    {
      _id: booking._id,
      status: { $in: ['confirmed', 'completed'] },
      'tapeSlots.user': { $ne: user._id },
    },
    { $push: { tapeSlots: { user: user._id, usedAt: new Date() } } }
  );
  if (!claimed.modifiedCount) throw taken();
  return {
    agency: booking.agency,
    agencyCode: booking.agencyCode || (await Agency.codeFor(booking.agency)),
    booking: booking._id,
    isAffiliate: true,
  };
}

/**
 * The tape was saved: note it on the poster's slot and create their pending
 * points. A failure here never fails the post (logged; points can be fixed by an admin).
 */
async function afterTagged(reel) {
  if (reel?.stayBooking) return afterStayTagged(reel);
  if (!reel?.booking) return;
  try {
    await Booking.updateOne(
      { _id: reel.booking, 'tapeSlots.user': reel.user },
      { $set: { 'tapeSlots.$.reel': reel._id } }
    );
    const booking = await Booking.findById(reel.booking)
      .select('user companions checkins checkOut totalAmount taxAmount platformFee discount adults children')
      .lean();
    if (booking) await points.awardTape({ user: reel.user, reel, booking });
  } catch (err) {
    logger.warn('tape points failed', { reel: String(reel._id), err: err.message });
  }
}

/** A stay's tagged tape: pending points (the stay's own tape reward). */
async function afterStayTagged(reel) {
  try {
    const { StayBooking } = require('../stays/stay.models');
    const { tapeReward } = require('../booking/rewards');
    const b = await StayBooking.findById(reel.stayBooking)
      .select('user checkins checkOut totalAmount taxAmount baseAmount rewards')
      .lean();
    if (b) {
      const amount = b.rewards?.tape > 0 ? b.rewards.tape : tapeReward(b.baseAmount || 0);
      await points.awardTape({ user: reel.user, reel, booking: b, kind: 'stay', points: amount });
    }
  } catch (err) {
    logger.warn('stay tape points failed', { reel: String(reel._id), err: err.message });
  }
}

/** The tape couldn't be saved after its slot was claimed: give the slot back. */
const releaseSlot = (bookingId, userId) =>
  Booking.updateOne({ _id: bookingId }, { $pull: { tapeSlots: { user: userId, reel: { $exists: false } } } });
const releaseStaySlot = (stayBookingId) =>
  require('../stays/stay.models').StayBooking.updateOne({ _id: stayBookingId }, { $unset: { tapeClaimedAt: 1 } });

module.exports = { tripAffiliation, afterTagged, releaseSlot, releaseStaySlot };
