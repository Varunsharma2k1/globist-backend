/**
 * Usernames (@handles): one rule set for checking, saving and making them.
 *
 *  - 3–30 chars: a–z, 0–9, "." and "_"; no dot at either end, no "..".
 *  - Unique, case-blind (stored lowercase; the unique index is the final
 *    guard when two people grab the same name at the same moment).
 *  - Some names are reserved (the app's own, staff-like, route words) so
 *    nobody can pose as TripTape or support.
 *  - Every account gets one: new accounts at sign-up (from their name),
 *    older ones the first time their profile loads. They can change it.
 */
const crypto = require('crypto');

const USERNAME_RE = /^[a-z0-9._]{3,30}$/;
const badDots = (u) => /^\.|\.$|\.\./.test(u);
const clean = (raw) => (typeof raw === 'string' ? raw.trim().toLowerCase().replace(/^@/, '') : null);

// Exact names nobody can take, plus anything that starts with the app's name
// or reads as staff ("triptape.help", "admin_raj", "support.team").
const RESERVED = new Set(
  [
    'about account accounts api app help home login logout me moderator mod null undefined',
    'official owner privacy root security settings signin signup staff system team terms test',
    'verify verified www explore search trips stays tapes reels inbox notifications profile',
    'wallet booking bookings payments refunds',
  ]
    .join(' ')
    .split(' ')
);
const RESERVED_START = /^(triptape|trip_tape|trip\.tape|admin|support|helpdesk|customercare)/;

const RULES = '3–30 letters, numbers, "." or "_" (no dot at the ends)';

/** null when `u` (already cleaned) may be used, else what's wrong with it. */
function problem(u) {
  if (!u || !USERNAME_RE.test(u) || badDots(u)) return RULES;
  if (RESERVED.has(u) || RESERVED_START.test(u)) return 'That username isn’t available';
  return null;
}

/** "Riya Kapoor!" → "riya.kapoor": a valid starting point for suggestions. */
function fromName(name) {
  const base = String(name || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // é → e
    .toLowerCase()
    .replace(/[^a-z0-9._]+/g, '.')
    .replace(/\.{2,}/g, '.')
    .replace(RESERVED_START, '')
    .replace(/^[._]+/, '')
    .slice(0, 24)
    .replace(/[._]+$/, '');
  return base.length >= 3 ? base : 'traveller';
}

const digits = (n) => String(crypto.randomInt(10 ** (n - 1), 10 ** n));

/** Possible names close to `base`, nicest first. */
function candidates(base) {
  const b = base.slice(0, 24).replace(/[._]+$/, '');
  const list = [b, `${b}_`, `${b}.travels`, `the.${b}`, `${b}${digits(2)}`, `${b}.${digits(3)}`, `${b}${digits(4)}`];
  return [...new Set(list.map((c) => c.slice(0, 30)))].filter((c) => !problem(c));
}

/**
 * Up to `count` free usernames like `wanted` (for "taken, try…" and sign-up).
 * One indexed query for the whole batch.
 */
async function suggest(User, wanted, { count = 3, exceptId } = {}) {
  const list = candidates(fromName(wanted));
  const filter = { username: { $in: list } };
  if (exceptId) filter._id = { $ne: exceptId };
  const taken = new Set((await User.find(filter).select('username').lean()).map((u) => u.username));
  const free = list.filter((c) => !taken.has(c));
  // All taken (a very common name): a random 4-digit end is near-certain to be free.
  while (free.length < count) free.push(`${fromName(wanted).slice(0, 26)}${digits(4)}`);
  return free.slice(0, count);
}

/** A free username for this person (sign-up / first profile load). */
async function makeFor(User, name, exceptId) {
  const [first] = await suggest(User, fromName(name), { count: 1, exceptId });
  return first;
}

/** Mongo duplicate-key error on the username index (the same-moment race). */
const isTakenError = (err) =>
  err?.code === 11000 && Boolean(err?.keyPattern?.username || /username/.test(err?.message || ''));

module.exports = { clean, problem, fromName, suggest, makeFor, isTakenError, RULES };
