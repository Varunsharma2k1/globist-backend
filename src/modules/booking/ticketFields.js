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

/** due | partially_paid | paid | cancelled. */
function paymentStatus(b) {
  if (b.status === 'cancelled') return 'cancelled';
  const plan = b.paymentPlan;
  if (plan && plan.payablePaise > 0) {
    // Online bookings: read the money, not the booking status.
    if (!plan.amountPaidPaise) return 'due';
    return plan.outstandingPaise > 0 ? 'partially_paid' : 'paid';
  }
  if (b.status === 'pending' || b.payment?.status === 'created' || b.payment?.status === 'failed') return 'due';
  return 'paid';
}

/** refunded | in_progress | null (no refund applies). */
function refundStatus(b) {
  if (b.status !== 'cancelled') return null;
  // Online bookings keep a refund summary, set by tripPayments.cancel and Razorpay's refund updates.
  if (b.refund && b.refund.status && b.refund.status !== 'none') {
    return b.refund.status === 'refunded' ? 'refunded' : 'in_progress';
  }
  if (b.paymentPlan && b.paymentPlan.payablePaise > 0) return null; // nothing was paid, or nothing is due back
  if (b.payment?.status === 'refunded') return 'refunded';
  if (b.payment?.provider === 'razorpay') return b.payment?.status === 'paid' ? 'in_progress' : null;
  // Bookings made without the payment gateway are settled in-app, so the refund is immediate.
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
