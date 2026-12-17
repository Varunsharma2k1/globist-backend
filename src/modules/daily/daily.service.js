/**
 * Question of the day + "Did you know?" facts.
 *
 * What a day shows, in order of preference:
 *   1. rows written for that day (the 6 AM AI job, or pinned by an admin)
 *   2. otherwise the evergreen rows (no `day`), rotating by date
 * so the app always has something, even if the AI job is off or failed.
 */
const mongoose = require('mongoose');
const User = require('../users/user.model');
const { HttpError } = require('../../shared/http');
const { Fact, Question, QuestionVote } = require('./daily.models');
const { contentDay, dayNumber, previousDay } = require('./day');

const FACTS_PER_DAY = 5;

// ── Facts ──────────────────────────────────────────────────────

const factOut = (f) => ({
  id: f.key,
  category: f.category,
  hook: f.hook,
  title: f.title,
  place: f.place,
  where: f.where,
  regionKey: f.regionKey,
  imageUrl: f.imageUrl || null,
  imageKey: f.imageKey || null,
  story: f.story || [],
  quick: (f.quick || []).map(({ label, value }) => ({ label, value })),
  sourceUrl: f.sourceUrl || null,
});

/** Five evergreen facts for `day`, a different window each day. */
async function rotationFacts(day, count, excludeKeys = []) {
  const pool = await Fact.find({ active: true, day: null, key: { $nin: excludeKeys } })
    .sort({ order: 1, createdAt: 1 })
    .lean();
  if (!pool.length) return [];
  const start = (dayNumber(day) * FACTS_PER_DAY) % pool.length;
  return Array.from({ length: Math.min(count, pool.length) }, (_, i) => pool[(start + i) % pool.length]);
}

async function todaysFacts(day = contentDay()) {
  const own = await Fact.find({ active: true, day }).sort({ order: 1, createdAt: 1 }).limit(FACTS_PER_DAY).lean();
  const fill =
    own.length < FACTS_PER_DAY
      ? await rotationFacts(
          day,
          FACTS_PER_DAY - own.length,
          own.map((f) => f.key)
        )
      : [];
  return { day, facts: [...own, ...fill].map(factOut) };
}

/** One live fact by its key (for shared links), or null. */
async function factByKey(key) {
  const f = await Fact.findOne({ key: String(key), active: true }).lean();
  return f ? factOut(f) : null;
}

// ── Question of the day ────────────────────────────────────────

async function questionFor(day) {
  const own = await Question.findOne({ active: true, day }).sort({ order: 1, createdAt: -1 }).lean();
  if (own) return own;
  const pool = await Question.find({ active: true, day: null }).sort({ order: 1, createdAt: 1 }).lean();
  return pool.length ? pool[dayNumber(day) % pool.length] : null;
}

/** Days in a row, still alive if the last vote was today or yesterday. */
function streakOut(s, day) {
  if (!s?.lastDay) return { count: 0, votedToday: false };
  if (s.lastDay === day) return { count: s.count, votedToday: true };
  if (s.lastDay === previousDay(day)) return { count: s.count, votedToday: false };
  return { count: 0, votedToday: false };
}

async function questionOut(q, day, userId) {
  const [counts, mine] = await Promise.all([
    QuestionVote.aggregate([{ $match: { question: q._id, day } }, { $group: { _id: '$option', n: { $sum: 1 } } }]),
    userId ? QuestionVote.findOne({ question: q._id, day, user: userId }).lean() : null,
  ]);
  const votes = Object.fromEntries(counts.map((c) => [c._id, c.n]));
  const options = q.options.map((o) => ({
    id: o.id,
    name: o.name,
    where: o.where,
    regionKey: o.regionKey,
    imageUrl: o.imageUrl || null,
    imageKey: o.imageKey || null,
    votes: votes[o.id] || 0,
  }));
  return {
    id: String(q._id),
    day,
    question: q.question,
    options,
    totalVotes: options.reduce((n, o) => n + o.votes, 0),
    myVote: mine?.option || null,
  };
}

/** GET /questions/today: { ...question, streak } (streak only for a signed-in user). */
async function todaysQuestion(user) {
  const day = contentDay();
  const q = await questionFor(day);
  if (!q) throw new HttpError(404, 'No question today');
  const out = await questionOut(q, day, user?._id);
  return { ...out, streak: user ? streakOut(user.qotdStreak, day) : null };
}

/** POST /questions/:id/vote. One vote per account; a repeat returns the same result. */
async function vote(user, questionId, optionId) {
  const day = contentDay();
  if (!mongoose.isValidObjectId(questionId)) throw new HttpError(404, 'Question not found');
  const q = await questionFor(day);
  if (!q || String(q._id) !== String(questionId)) {
    throw new HttpError(409, 'That question has closed. Pull to refresh for today’s.', 'QUESTION_CLOSED');
  }
  if (!q.options.some((o) => o.id === optionId)) throw new HttpError(400, 'Unknown option');

  let fresh = true;
  try {
    await QuestionVote.create({ question: q._id, day, user: user._id, option: optionId });
  } catch (err) {
    if (err.code !== 11000) throw err;
    fresh = false; // already voted today: keep the first vote
  }

  let streak = user.qotdStreak || {};
  if (fresh && streak.lastDay !== day) {
    const count = streak.lastDay === previousDay(day) ? (streak.count || 0) + 1 : 1;
    streak = { count, lastDay: day };
    // Only move forward from the value we read, so two quick votes can't double-count.
    await User.updateOne({ _id: user._id, 'qotdStreak.lastDay': { $ne: day } }, { $set: { qotdStreak: streak } });
  }
  const out = await questionOut(q, day, user._id);
  return { ...out, streak: streakOut(streak, day) };
}

module.exports = {
  factByKey,
  FACTS_PER_DAY,
  todaysFacts,
  todaysQuestion,
  vote,
  questionFor,
  factOut,
  streakOut,
};
