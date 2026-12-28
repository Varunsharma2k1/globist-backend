/**
 * Extra fields for the traveller's "My Trips" tickets, derived from a booking
 * (with trip, trip.region and agency populated). Nothing private: payment ids
 * and amounts stay out.
 */
const env = require('../../config/env');

function durationLabel(days) {
  const d = Number(days) || 0;
  if (d <= 0) return '';
  return d === 1 ? '1D' : `${d}D / ${d - 1}N`;
}

function paymentStatus(b) {
  if (b.status === 'cancelled') return 'cancelled';
  if (b.status === 'expired') return 'expired';
  if (b.status === 'disputed') return 'disputed';
  if (b.status === 'requested' || b.status === 'pending' || b.payment?.status === 'created' || b.payment?.status === 'failed') return 'due';
  return 'paid';
}

/** refunded | in_progress | null (no refund applies). */
function refundStatus(b) {
  if (b.status !== 'cancelled') return null;
  if (b.payment?.status === 'refunded') return 'refunded';
  if (b.payment?.provider === 'razorpay') return b.payment?.status === 'paid' ? 'in_progress' : null;
  // WhatsApp bookings: the traveller paid the agency directly, so any refund
  // is between them. TripTape can't say where it stands.
  if (env.booking.mode === 'whatsapp') return null;
  // Legacy in-app bookings (no gateway): settled in-app, so the refund is immediate.
  return 'refunded';
}

/** @param {string} [viewerId] whose check-in to show (booker or companion) */
function myCheckin(b, viewerId) {
  const c = (b.checkins || []).find((x) => String(x.user) === String(viewerId));
  return c ? { at: c.at, passed: Boolean(c.passed) } : null;
}

/**
 * This person's tape slot on the booking: 'free' (trip over, not posted yet),
 * 'used', or null (not yet / not taggable).
 */
function myTapeSlot(b, viewerId) {
  const { tripFinished } = require('./booking.service');
  const used =
    (b.tapeSlots || []).some((s) => String(s.user) === String(viewerId)) ||
    (String(b.user?._id || b.user) === String(viewerId) && b.tapeUsedAt && !b.tapeSlots?.length);
  if (used) return 'used';
  return tripFinished(b) ? 'free' : null;
}

function ticketFields(b, viewerId) {
  const trip = b.trip || {};
  return {
    endDate: b.checkOut || null,
    durationLabel: durationLabel(trip.duration),
    travellers: (b.adults || 0) + (b.children || 0),
    paymentStatus: paymentStatus(b),
    refundStatus: refundStatus(b),
    operator: b.agency ? { name: b.agency.name || '', verified: Boolean(b.agency.isVerified) } : null,
    state: trip.region?.name || '',
    coverUrl: trip.photos?.[0] || '',
    myCheckin: myCheckin(b, viewerId || b.user?._id || b.user),
    myTapeSlot: myTapeSlot(b, viewerId || b.user?._id || b.user),
  };
}

module.exports = { ticketFields, durationLabel, paymentStatus, refundStatus };
