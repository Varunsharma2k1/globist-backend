/**
 * When a hub item happens, in words: the short tag on its card ("DEC – JAN",
 * "LIVE · TODAY") and the line on its own page ("Dec – Jan", "25 Dec – 2 Jan").
 *
 * Most items are seasonal guides with only `months` (1-12); news items have a
 * report date; a few events have exact start/end dates. Days and months are
 * India's (the app's audience), not the server's time zone.
 */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const IST_OFFSET_MS = 330 * 60000;

/** The same instant shifted to India time, so getUTC* reads India's calendar. */
const inIndia = (date) => new Date(new Date(date).getTime() + IST_OFFSET_MS);
const dayKey = (date) => inIndia(date).toISOString().slice(0, 10);

/** 25 Dec 2026 -> "25 Dec" */
function dayMonth(date) {
  const d = inIndia(date);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/**
 * Months as one range: [12, 1] -> "Dec – Jan", [6, 7, 8, 9] -> "Jun – Sep",
 * [] -> "All year". Months that aren't one unbroken run are listed instead
 * ("Feb, Oct").
 */
function seasonLabel(months = []) {
  const set = new Set(months);
  if (set.size === 0 || set.size === 12) return 'All year';
  if (set.size === 1) return MONTHS[[...set][0] - 1];

  // A run starts at a month whose previous month isn't in the set
  // (December comes before January). Exactly one start = one unbroken run.
  const previous = (m) => (m === 1 ? 12 : m - 1);
  const starts = [...set].filter((m) => !set.has(previous(m)));
  if (starts.length !== 1) {
    const sorted = [...set].sort((a, b) => a - b);
    return sorted.map((m) => MONTHS[m - 1]).join(', ');
  }

  const start = starts[0];
  let end = start + set.size - 1;
  if (end > 12) end -= 12;
  return `${MONTHS[start - 1]} – ${MONTHS[end - 1]}`;
}

/** True for guide items that repeat every year (no exact dates, not news). */
const isSeasonal = (item) => item.source !== 'news' && !item.startsAt && !item.endsAt;

/** The card tag: "LIVE · TODAY", "FROM DEC 25", "TILL JAN 2" or the months ("DEC – JAN"). */
function tagFor(item, now = new Date()) {
  if (item.source === 'news') {
    const today = item.reportedAt && dayKey(item.reportedAt) === dayKey(now);
    return today ? 'LIVE · TODAY' : 'LIVE';
  }
  if (item.startsAt && item.startsAt > now) return `FROM ${dayMonth(item.startsAt).toUpperCase()}`;
  if (item.endsAt) return `TILL ${dayMonth(item.endsAt).toUpperCase()}`;
  return seasonLabel(item.months).toUpperCase();
}

/** The "When" line on the item's page: exact dates when known, else the months. */
function whenLabel(item) {
  if (item.startsAt && item.endsAt) return `${dayMonth(item.startsAt)} – ${dayMonth(item.endsAt)}`;
  if (item.startsAt) return `From ${dayMonth(item.startsAt)}`;
  if (item.endsAt) return `Till ${dayMonth(item.endsAt)}`;
  return seasonLabel(item.months);
}

module.exports = { seasonLabel, tagFor, whenLabel, isSeasonal, dayKey, inIndia };
