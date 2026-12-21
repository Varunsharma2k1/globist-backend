/**
 * Turns what the app sent for a new post into the fields to save, for each
 * post type (see POST_TYPES in community.models.js). Throws a 400 with a
 * clear message when something is missing or wrong.
 *
 *   const fields = typeFields(req.body);   // → { type, flair, place?, expiresAt? }
 */
const { HttpError } = require('../../shared/http');
const { POST_TYPES } = require('./community.models');

const HOUR_MS = 60 * 60 * 1000;
const CONDITIONS_LIFETIME_MS = 72 * HOUR_MS;
const LIMITS = { place: 80 };

// The name older app builds show as the post's chip.
const TYPE_LABEL = {
  question: 'Question',
  buddy: 'Join my trip',
  conditions: 'Conditions',
  report: 'Trip report',
};

// Older app builds send a flair and no type: they become questions. (Their
// "Trek Report" needs proof, and their "Meet-up" a TripTape trip, which they
// can't send.)
const FLAIR_TO_TYPE = {};

function text(value, max, what, required) {
  const t = typeof value === 'string' ? value.trim() : '';
  if (required && !t) throw new HttpError(400, `${what} is required`);
  if (t.length > max) throw new HttpError(400, `${what} must be under ${max} characters`);
  return t;
}

function conditionsFields(body) {
  return {
    place: text(body.place, LIMITS.place, 'Place', true),
    expiresAt: new Date(Date.now() + CONDITIONS_LIFETIME_MS),
  };
}

/** The type of a new post, and the extra fields that type needs. */
function typeFields(body = {}) {
  let type = body.type;
  if (type === undefined) type = FLAIR_TO_TYPE[body.flair] || 'question'; // older app builds
  if (!POST_TYPES.includes(type)) {
    throw new HttpError(400, `Type must be one of: ${POST_TYPES.join(', ')}`);
  }

  const base = { type, flair: TYPE_LABEL[type] };
  if (body.type === undefined) return base;
  if (type === 'conditions') return { ...base, ...conditionsFields(body) };
  // question: nothing extra. report and buddy ("Join my trip") are checked in
  // createPost: they need the database (the proof, the trip).
  return base;
}

module.exports = { typeFields, TYPE_LABEL };
