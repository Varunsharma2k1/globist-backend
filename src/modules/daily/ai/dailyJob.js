/**
 * The 6 AM job: ask Claude (with web search) for today's five facts and
 * Question of the day, validate them, and store them for the content day.
 *
 * Only with ANTHROPIC_API_KEY. Without it, the set comes from the scheduled
 * Claude task via publish() (see docs/DAILY_CONTENT.md), or the rotation.
 *
 * It is a check, not a single cron shot, so a sleeping or restarted server
 * still catches up: the worker's minute tick calls ensureToday() and the API
 * calls kick() when someone opens Home. Whichever runs first after 6 AM does the work; a Redis marker
 * (SET NX) makes sure only one does. A failed run keeps the evergreen
 * rotation on screen and retries after RETRY_MIN.
 */
const env = require('../../../config/env');
const logger = require('../../../infra/logger');
const { cache } = require('../../../infra/redis');
const { askClaude, NewsRefusedError, Anthropic } = require('../../regionHub/hubNews/newsClient');
const { STATE_BY_REGION_KEY } = require('../../regionHub/states');
const { Fact, Question } = require('../daily.models');
const { contentDay } = require('../day');
const { SYSTEM, userPrompt } = require('./dailyPrompt');
const { parseDaily, parseDailyObject } = require('./dailyParse');

const RETRY_MIN = 30;
const PARTIAL_RETRY_MIN = 180; // got facts but no question (or the reverse): try again later today
const DONE_TTL = 26 * 3600;
const markerKey = (day) => `daily:ai:${day}`;

function describe(err) {
  if (err instanceof NewsRefusedError) return 'declined by the model';
  if (err instanceof Anthropic.AuthenticationError) return 'ANTHROPIC_API_KEY rejected';
  if (err instanceof Anthropic.RateLimitError) return 'rate limited';
  if (err instanceof Anthropic.APIError) return `API error ${err.status}`;
  return err.message;
}

const regions = () =>
  env.hub.liveRegions.map((key) => ({ key, name: STATE_BY_REGION_KEY.get(key)?.name })).filter((r) => r.name);

async function haveToday(day) {
  const [facts, question] = await Promise.all([
    Fact.countDocuments({ day, source: 'ai' }),
    Question.exists({ day, source: 'ai' }),
  ]);
  return { facts: facts > 0, question: Boolean(question) };
}

async function recent() {
  const [recentFacts, recentQuestions] = await Promise.all([
    Fact.find({}, { title: 1, hook: 1, place: 1, day: 1 }).sort({ createdAt: -1 }).limit(60).lean(),
    Question.find({}, { question: 1, day: 1 }).sort({ createdAt: -1 }).limit(30).lean(),
  ]);
  return { recentFacts, recentQuestions };
}

const avoidSet = ({ recentFacts, recentQuestions }) =>
  new Set(
    [...recentFacts.flatMap((f) => [f.title, f.hook]), ...recentQuestions.map((q) => q.question)].map((t) =>
      String(t).toLowerCase().trim()
    )
  );

/** One Claude call; writes whatever part of the answer is valid. */
async function generate(day, now, have = { facts: false, question: false }) {
  const { recentFacts, recentQuestions } = await recent();
  const rs = regions();
  const { text, urls, usage } = await askClaude({
    system: SYSTEM,
    prompt: userPrompt({
      now,
      regions: rs,
      recentFacts: recentFacts.map((f) => f.title),
      recentQuestions: recentQuestions.map((q) => q.question),
    }),
    model: env.daily.model,
  });
  const avoid = avoidSet({ recentFacts, recentQuestions });
  const { facts, question } = parseDaily(text, { day, regions: rs, searched: urls, avoid });

  if (facts.length && !have.facts) {
    await Fact.insertMany(facts, { ordered: false });
  }
  if (question && !have.question) {
    await Question.updateOne({ key: question.key }, { $setOnInsert: question }, { upsert: true });
  }
  logger.info('[daily] generated', { day, facts: facts.length, question: Boolean(question), usage });
  return { facts: facts.length, question: Boolean(question) };
}

/**
 * Make sure today's AI set exists. Never throws. With force, replaces
 * today's AI set even if it already exists (admin refresh).
 * Returns 'off' | 'done' | 'busy' | 'generated' | 'partial' | 'failed'.
 */
async function ensureToday({ force = false, now = new Date() } = {}) {
  if (!env.features.dailyAi) return 'off';
  const day = contentDay(now);
  const key = markerKey(day);
  try {
    if (!force && (await cache.get(key))) return 'done';
    let have = await haveToday(day);
    if (!force && have.facts && have.question) {
      await cache.set(key, { state: 'done' }, DONE_TTL);
      return 'done';
    }
    if (force) await cache.del(key);
    if (!(await cache.setNx(key, { state: 'running' }, 15 * 60))) return 'busy';
    if (force) {
      await Promise.all([Fact.deleteMany({ day, source: 'ai' }), Question.deleteMany({ day, source: 'ai' })]);
      have = { facts: false, question: false };
    }
    const got = await generate(day, now, have);
    const complete = (have.facts || got.facts > 0) && (have.question || got.question);
    await cache.set(key, { state: complete ? 'done' : 'partial' }, complete ? DONE_TTL : PARTIAL_RETRY_MIN * 60);
    return complete ? 'generated' : 'partial';
  } catch (err) {
    logger.warn('[daily] generation failed, keeping the rotation', { day, err: describe(err) });
    await cache.set(key, { state: 'failed' }, RETRY_MIN * 60).catch(() => {});
    return 'failed';
  }
}

/**
 * Store a day's set written elsewhere (the scheduled Claude task on Varun's
 * plan, through GitHub Actions). Same checks as the AI job, except any https
 * sourceUrl is accepted. Replaces that day's earlier AI/published set.
 */
async function publish({ day, facts, question }) {
  const rs = regions();
  const prior = await recent();
  // Today's own earlier set doesn't count as a repeat when re-publishing.
  const others = {
    recentFacts: prior.recentFacts.filter((f) => f.day !== day),
    recentQuestions: prior.recentQuestions.filter((q) => q.day !== day),
  };
  const out = parseDailyObject({ facts, question }, { day, regions: rs, searched: null, avoid: avoidSet(others) });
  if (out.facts.length) {
    await Fact.deleteMany({ day, source: 'ai' });
    await Fact.insertMany(out.facts, { ordered: false });
  }
  if (out.question) {
    await Question.deleteMany({ day, source: 'ai' });
    await Question.create(out.question);
  }
  await cache.set(markerKey(day), { state: 'published' }, DONE_TTL);
  return {
    day,
    facts: out.facts.map((f) => f.title),
    factsRejected: (Array.isArray(facts) ? facts.length : 0) - out.facts.length,
    question: out.question?.question || null,
  };
}

// The API nudges the job when Home is opened (at most once a minute per server),
// so a free-plan server that slept through 6 AM still catches up.
let lastKick = 0;
function kick() {
  if (!env.features.dailyAi || Date.now() - lastKick < 60000) return;
  lastKick = Date.now();
  ensureToday().catch(() => {});
}

module.exports = { ensureToday, kick, generate, publish, recent, markerKey };
