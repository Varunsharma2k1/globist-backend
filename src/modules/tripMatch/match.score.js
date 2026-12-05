/**
 * Scores one trip against a plan (0-100) and explains any gap in plain words,
 * so "closest options" say exactly what's different ("₹2,000 over budget",
 * "Starts 4 days later"). Pure function: easy to test, cheap to run.
 *
 *   dates 35 · budget 25 · vibes 20 · group 10 · quality 10
 */
const { VIBES, DAY } = require('./match.validate');

const inr = (n) => `₹${Math.round(n).toLocaleString('en-IN')}`;
const NEAR_DAYS = 10; // a departure this close to the window still counts as "close"

const priceOf = (t) => {
  const occ = (t.occupancyPricing || []).map((o) => o.pricePerPerson).filter((n) => n > 0);
  return occ.length ? Math.min(...occ) : t.pricePerPerson;
};

/** Upcoming, not sold out departures (legacy trips fall back to nextSlot). */
function upcoming(t, today) {
  const list = (t.departures || []).length ? t.departures : t.nextSlot ? [{ start: t.nextSlot, status: 'open' }] : [];
  return list.filter((d) => d.status !== 'sold_out' && new Date(d.start) >= today);
}
const roomFor = (people) => (d) => typeof d.seatsLeft !== 'number' || d.seatsLeft >= people;
const departuresFor = (t, people, today) => upcoming(t, today).filter(roomFor(people));
const shortDay = (d) =>
  new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });

/**
 * Dates rank trips; they only exclude one when it has dates but no room for
 * the group. Trips without upcoming dates (many operators run on request)
 * still show, as "Dates on request", below trips with real dates.
 */
function dateFit(t, p) {
  const future = upcoming(t, p.from);
  const deps = future.filter(roomFor(p.people));
  if (future.length && !deps.length)
    return { score: 0, gap: 'Not enough seats for your group', departure: null, full: true };
  if (!deps.length) return { score: 12, gap: 'Dates on request: ask the operator', departure: null };
  const inside = deps
    .filter((d) => new Date(d.start) >= p.from && new Date(d.start) <= p.to)
    .sort((a, b) => new Date(a.start) - new Date(b.start));
  if (inside.length) return { score: 35, gap: null, departure: inside[0] };
  const dist = (d) => {
    const s = new Date(d.start);
    return s < p.from ? +p.from - +s : +s - +p.to;
  };
  const near = [...deps].sort((a, b) => dist(a) - dist(b))[0];
  const daysOff = Math.ceil(dist(near) / DAY);
  if (daysOff > NEAR_DAYS) return { score: 8, gap: `Next date: ${shortDay(near.start)}`, departure: near };
  const later = new Date(near.start) > p.to;
  return {
    score: 12 + Math.round(10 * (1 - daysOff / (NEAR_DAYS + 1))),
    gap: `Starts ${daysOff} day${daysOff === 1 ? '' : 's'} ${later ? 'after' : 'before'} your dates`,
    departure: near,
  };
}

function budgetFit(price, p) {
  if (!p.budgetMax || price <= p.budgetMax) return { score: 25, gap: null };
  const over = price - p.budgetMax;
  if (over <= p.budgetMax * 0.2)
    return { score: Math.round(12 * (1 - over / (p.budgetMax * 0.2))), gap: `${inr(over)} over budget` };
  return { score: 0, gap: `${inr(over)} over budget` };
}

function vibeFit(t, p) {
  if (!p.vibes.length) return { score: 20, matched: [] };
  const tags = new Set((t.tags || []).map((x) => x.toLowerCase()));
  const types = new Set([t.imageType, ...(t.imageTypes || [])].filter(Boolean));
  const matched = p.vibes.filter((v) => {
    const r = VIBES[v];
    return (
      (r.tags || []).some((x) => tags.has(x.toLowerCase())) ||
      (r.imageTypes || []).some((x) => types.has(x)) ||
      (r.difficulty || []).includes(t.difficulty)
    );
  });
  return { score: Math.round((20 * matched.length) / p.vibes.length), matched };
}

function scoreTrip(t, p) {
  const price = priceOf(t);
  const date = dateFit(t, p);
  const budget = budgetFit(price, p);
  const vibe = vibeFit(t, p);
  const g = t.groupSize || {};
  const groupOk = p.people <= (g.max || 99);
  const daysOk = !p.days || Math.abs((t.duration || 0) - p.days) <= 1;
  const a = t.agency || {};
  const quality = Math.round(((a.rating || 0) / 5) * 7 + (a.isVerified ? 3 : 0));

  const gaps = [
    date.gap,
    budget.gap,
    groupOk ? null : `Max group is ${g.max}`,
    daysOk ? null : `${t.duration} days, not ${p.days}`,
  ].filter(Boolean);
  const score = date.score + budget.score + vibe.score + (groupOk ? 10 : 0) + quality - (daysOk ? 0 : 5);
  return {
    score: Math.max(0, Math.min(100, score)),
    exact: gaps.length === 0,
    close: !date.full && budget.score > 0 && groupOk,
    gaps,
    vibesMatched: vibe.matched,
    departure: date.departure
      ? { start: date.departure.start, end: date.departure.end, seatsLeft: date.departure.seatsLeft }
      : null,
    price,
  };
}

module.exports = { scoreTrip, priceOf, departuresFor };
