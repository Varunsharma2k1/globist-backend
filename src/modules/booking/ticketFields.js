/**
 * Extra fields for the traveller's "My Trips" tickets, derived from a booking
 * (with trip, trip.region and agency populated). Nothing private: payment ids
 * and amounts stay out.
 */
function durationLabel(days) {
  const d = Number(days) || 0;
  if (d <= 0) return '';
  return d === 1 ? '1D' : `${d}D / ${d - 1}N`;
}

function paymentStatus(b) {
  if (b.status === 'cancelled') return 'cancelled';
  if (b.status === 'pending' || b.payment?.status === 'created' || b.payment?.status === 'failed') return 'due';
  return 'paid';
}

/** refunded | in_progress | null (no refund applies). */
function refundStatus(b) {
  if (b.status !== 'cancelled') return null;
  if (b.payment?.status === 'refunded') return 'refunded';
  if (b.payment?.provider === 'razorpay') return b.payment?.status === 'paid' ? 'in_progress' : null;
  // No payment gateway yet: bookings are settled in-app, so the refund is immediate.
  return 'refunded';
}

function ticketFields(b) {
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
  };
}

module.exports = { ticketFields, durationLabel, paymentStatus, refundStatus };
