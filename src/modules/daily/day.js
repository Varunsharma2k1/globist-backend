/**
 * The "content day" for Question of the day and "Did you know?" facts.
 * It turns over at 6 AM India time, not midnight, so the new set lands when
 * people wake up: before 06:00 IST you still get yesterday's set.
 */
const IST_OFFSET_MIN = 330; // UTC+5:30
const CUTOVER_HOUR = 6;

/** 'YYYY-MM-DD' of the content day that `now` falls in. */
function contentDay(now = new Date()) {
  const shifted = new Date(now.getTime() + (IST_OFFSET_MIN - CUTOVER_HOUR * 60) * 60000);
  return shifted.toISOString().slice(0, 10);
}

/** Days since 1970-01-01 for a 'YYYY-MM-DD' (drives the rotation). */
const dayNumber = (day) => Math.floor(Date.parse(`${day}T00:00:00Z`) / 86400000);

/** The day before a 'YYYY-MM-DD'. */
const previousDay = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);

const isDay = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

module.exports = { contentDay, dayNumber, previousDay, isDay, CUTOVER_HOUR };
