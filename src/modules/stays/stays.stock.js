/**
 * Nightly stock. Each (stay, room type, night) row counts what's taken; a
 * booking takes `units` on every night of its stay with a guarded atomic
 * $inc (only if booked + units <= capacity). If any night is full, the
 * nights already taken are given back, so a booking is all-or-nothing and
 * two people can never get the last bed.
 */
const { HttpError } = require('../../shared/http');
const { StayNight, LIMITS } = require('./stay.models');

const DAY = 86400000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Today in India, as YYYY-MM-DD. */
const todayIST = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);

/** The nights of a stay: check-in day up to (not including) check-out day. */
function nightsBetween(checkIn, checkOut) {
  if (!DATE.test(checkIn || '') || !DATE.test(checkOut || ''))
    throw new HttpError(400, 'Pick check-in and check-out dates');
  const a = Date.parse(`${checkIn}T00:00:00Z`);
  const b = Date.parse(`${checkOut}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) throw new HttpError(400, 'Pick valid dates');
  const n = Math.round((b - a) / DAY);
  if (n < 1) throw new HttpError(400, 'Check-out must be after check-in');
  if (n > LIMITS.maxNights) throw new HttpError(400, `Book up to ${LIMITS.maxNights} nights at a time`);
  return Array.from({ length: n }, (_, i) => new Date(a + i * DAY).toISOString().slice(0, 10));
}

async function release(stayId, roomId, dates, units) {
  if (!dates.length) return;
  await StayNight.updateMany(
    { stay: stayId, room: roomId, date: { $in: dates }, booked: { $gte: units } },
    { $inc: { booked: -units } }
  );
}

/** Takes `units` of `room` on every night in `dates`, or throws 409 and takes nothing. */
async function reserve(stayId, room, dates, units) {
  await StayNight.bulkWrite(
    dates.map((date) => ({
      updateOne: {
        filter: { stay: stayId, room: room._id, date },
        update: { $setOnInsert: { booked: 0 } },
        upsert: true,
      },
    })),
    { ordered: false }
  ).catch((err) => {
    if (err.code !== 11000) throw err; // a racing insert of the same night is fine
  });
  const taken = [];
  for (const date of dates) {
    const res = await StayNight.updateOne(
      { stay: stayId, room: room._id, date, booked: { $lte: room.units - units } },
      { $inc: { booked: units } }
    );
    if (!res.modifiedCount) {
      await release(stayId, room._id, taken, units);
      throw new HttpError(
        409,
        `Not enough space on ${date}. Try fewer ${room.kind === 'dorm' ? 'beds' : 'rooms'} or other dates.`,
        'NO_SPACE'
      );
    }
    taken.push(date);
  }
}

/** Units left per room type for these nights (the tightest night counts). */
async function availability(stay, dates) {
  const rows = await StayNight.find({ stay: stay._id, date: { $in: dates } })
    .select('room date booked')
    .lean();
  const most = new Map();
  for (const r of rows) most.set(String(r.room), Math.max(most.get(String(r.room)) || 0, r.booked));
  return Object.fromEntries(
    stay.rooms.map((r) => [String(r._id), Math.max(0, r.units - (most.get(String(r._id)) || 0))])
  );
}

/** The calendar shows at most this many days ahead (and never the past). */
const CALENDAR_MAX_DAYS = 120;

/**
 * Night by night from `from` for `days` nights: beds/rooms free across all
 * room types, and soldOut when every room type is full that night. One
 * indexed read (stay, room, date) of at most rooms × days small rows.
 */
async function calendar(stay, { from, days } = {}) {
  const today = todayIST();
  const start = DATE.test(from || '') && from > today ? from : today;
  const n = Math.min(Math.max(Number(days) || 90, 1), CALENDAR_MAX_DAYS);
  const a = Date.parse(`${start}T00:00:00Z`);
  const dates = Array.from({ length: n }, (_, i) => new Date(a + i * DAY).toISOString().slice(0, 10));
  const rows = await StayNight.find({ stay: stay._id, date: { $gte: dates[0], $lte: dates[n - 1] } })
    .select('room date booked')
    .lean();
  const booked = new Map(rows.map((r) => [`${r.room}:${r.date}`, r.booked]));
  return {
    from: start,
    days: dates.map((date) => {
      let left = 0;
      for (const r of stay.rooms) left += Math.max(0, r.units - (booked.get(`${r._id}:${date}`) || 0));
      return { date, left, soldOut: left === 0 };
    }),
  };
}

module.exports = { nightsBetween, reserve, release, availability, calendar, todayIST, CALENDAR_MAX_DAYS };
