/**
 * Visibility rules for trips and agencies, shared by every public route.
 *
 * Agencies can now list their own trips (see modules/agencyPortal). A trip
 * only shows to travellers once its agency has made it live, and an agency
 * that signed up through the app only shows once we've verified it. Trips
 * and agencies created before this (seed data, scripts) have no status and
 * no owner, so they stay visible exactly as before.
 */

// Live, or legacy (no status field).
const PUBLIC_TRIP = { status: { $nin: ['draft', 'paused'] } };

// Hide self-signed-up agencies until verified; legacy agencies (no owner) stay.
const PUBLIC_AGENCY = { $nor: [{ owner: { $exists: true, $ne: null }, isVerified: { $ne: true } }] };

const isPublicTrip = (trip) => Boolean(trip) && !['draft', 'paused'].includes(trip.status);

const isPublicAgency = (agency) => Boolean(agency) && (!agency.owner || agency.isVerified === true);

/** True when `user` owns `agency` (their own page is always visible to them). */
const ownsAgency = (user, agency) =>
  Boolean(user && agency && agency.owner && String(agency.owner._id || agency.owner) === String(user._id));

module.exports = { PUBLIC_TRIP, PUBLIC_AGENCY, isPublicTrip, isPublicAgency, ownsAgency };
