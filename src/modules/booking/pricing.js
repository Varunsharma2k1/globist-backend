/**
 * The one place a booking's price is worked out. The app shows the same
 * breakdown (trip.platformFeePercent is sent with each trip), but what is
 * saved and charged always comes from here.
 *
 *   trip price (room sharing) × travellers
 *   + GST (the agency's rate, on the trip price)
 *   + TripTape fee (env.pricing.platformFeePercent, 0 for now)
 *   − referral points used
 */
const env = require('../../config/env');

const platformFeePercent = () => env.pricing.platformFeePercent;

function quote(trip, { occupancy, adults = 1, pointsAvailable = 0, pointsRequested = 0 } = {}) {
  const sharing = (trip.occupancyPricing || []).find((o) => o.occupancy === occupancy);
  const unitPrice = sharing ? sharing.pricePerPerson : trip.pricePerPerson;
  const baseAmount = unitPrice * adults;
  const gstPercent = trip.gstPercent || 0;
  const taxAmount = Math.round((baseAmount * gstPercent) / 100);
  const feePercent = platformFeePercent();
  const platformFee = Math.round((baseAmount * feePercent) / 100);
  const gross = baseAmount + taxAmount + platformFee;
  // Clamp to [0, balance] and never below zero: a negative value would ADD points.
  const pointsDiscount = Math.min(Math.max(0, pointsRequested), Math.max(0, pointsAvailable), gross);
  return {
    occupancy: sharing ? sharing.occupancy : undefined,
    unitPrice,
    baseAmount,
    gstPercent,
    taxAmount,
    platformFeePercent: feePercent,
    platformFee,
    pointsDiscount,
    totalAmount: gross - pointsDiscount,
  };
}

module.exports = { quote, platformFeePercent };
