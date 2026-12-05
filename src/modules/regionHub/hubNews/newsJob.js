/**
 * Hub news job: ask Claude (web search) for a region's latest conditions,
 * upcoming events and, for states without curated spots, its trending
 * places; validate, and swap them in.
 *
 * Live regions refresh on a schedule (refreshDue, hourly check); every other
 * state refreshes on demand when its hub is opened (newsTrigger). Either way
 * refreshOne takes the region's marker with SET NX first: the marker is the
 * lock and the "fresh until" stamp, so no region is searched twice per
 * window. A failed run keeps the previous items and retries after RETRY_MIN.
 */
const env = require('../../../config/env');
const logger = require('../../../infra/logger');
const { cache } = require('../../../infra/redis');
const Region = require('../../trips/region.model');
const { HubItem, Spot } = require('../hub.models');
const { STATE_BY_REGION_KEY, isLive } = require('../states');
const { askClaude, NewsRefusedError, Anthropic } = require('./newsClient');
const { SYSTEM, userPrompt } = require('./newsPrompt');
const { parseNews } = require('./newsParse');
const { markerKey } = require('./newsTrigger');

const RETRY_MIN = 30;
// Live regions every HUB_NEWS_REFRESH_HOURS; on-demand states half as often.
const ttlFor = (regionKey) => Math.round((isLive(regionKey) ? 1 : 2) * Math.min(env.hubNews.refreshHours, 24) * 3600);

async function clearHubCache() {
  const keys = await cache.keys('catalog:v1:hub:*');
  if (keys.length) await cache.del(...keys);
}

/** Insert the new rows first, then drop the old ones: the page never goes blank mid-swap. */
async function replaceItems(regionKey, rows) {
  const stamp = Date.now().toString(36);
  const docs = rows.map((r, n) => ({ ...r, slug: `news:${regionKey}:${r.section}:${stamp}:${n}` }));
  if (docs.length) await HubItem.insertMany(docs, { ordered: false });
  await HubItem.deleteMany({ region: regionKey, source: 'news', slug: { $nin: docs.map((d) => d.slug) } });
}

/** Trending spots for a state without curated ones (keys are prefixed by state code, so unique). */
async function replaceSpots(regionKey, spots) {
  if (spots.length) {
    await Spot.bulkWrite(
      spots.map((s) => ({ updateOne: { filter: { key: s.key }, update: { $set: s }, upsert: true } })),
      { ordered: false }
    );
  }
  await Spot.deleteMany({ region: regionKey, source: 'news', key: { $nin: spots.map((s) => s.key) } });
}

async function refreshRegion(regionKey, now = new Date()) {
  const state = STATE_BY_REGION_KEY.get(regionKey);
  const [region, spots] = await Promise.all([
    Region.findOne({ key: regionKey }, 'name').lean(),
    Spot.find({ region: regionKey }, 'key name source').sort({ rank: 1 }).lean(),
  ]);
  const regionName = region?.name || state?.name || regionKey;
  const curated = spots.filter((s) => s.source !== 'news');
  const wantSpots = !curated.length; // only states we haven't curated
  const { text, urls, usage, truncated } = await askClaude({
    system: SYSTEM,
    prompt: userPrompt({ regionName, spots: curated, wantSpots, now }),
    regionName,
  });
  if (truncated) throw new Error('answer cut off');
  const parsed = parseNews(text, {
    regionKey,
    stateCode: state?.code || regionKey.slice(0, 2).toUpperCase(),
    spotKeys: new Set(curated.map((s) => s.key)),
    searched: urls,
    now,
  });
  if (!parsed) throw new Error('answer was not valid JSON');
  await replaceItems(regionKey, [...parsed.happening, ...parsed.dontMiss]);
  if (wantSpots) await replaceSpots(regionKey, parsed.spots);
  await clearHubCache();
  logger.info('[hubNews] refreshed', {
    region: regionKey,
    happening: parsed.happening.length,
    dontMiss: parsed.dontMiss.length,
    spots: wantSpots ? parsed.spots.length : 'curated',
    ...usage,
  });
}

function describe(err) {
  if (err instanceof NewsRefusedError) return 'declined by the model';
  if (err instanceof Anthropic.AuthenticationError) return 'ANTHROPIC_API_KEY rejected';
  if (err instanceof Anthropic.RateLimitError) return 'rate limited';
  if (err instanceof Anthropic.APIError) return `API error ${err.status}`;
  return err.message;
}

/** Refresh one region if its marker has expired. Never throws; true if it ran. */
async function refreshOne(regionKey) {
  if (!env.features.hubNews || !STATE_BY_REGION_KEY.has(regionKey)) return false;
  const key = markerKey(regionKey);
  const ttl = ttlFor(regionKey);
  if (!(await cache.setNx(key, { state: 'running' }, ttl))) return false; // fresh, or another box has it
  try {
    await refreshRegion(regionKey);
    await cache.set(key, { state: 'done' }, ttl);
    return true;
  } catch (err) {
    logger.warn('[hubNews] refresh failed, keeping previous items', { region: regionKey, err: describe(err) });
    await cache.set(key, { state: 'failed' }, RETRY_MIN * 60);
    await clearHubCache(); // so a "pending" page stops waiting
    return false;
  }
}

/** Scheduled: keep every live region fresh (and every state, with HUB_NEWS_PREWARM_ALL). */
async function refreshDue() {
  const keys = env.hubNews.prewarmAll
    ? [...new Set([...env.hub.liveRegions, ...STATE_BY_REGION_KEY.keys()])]
    : env.hub.liveRegions;
  let done = 0;
  for (const regionKey of keys) if (await refreshOne(regionKey)) done += 1; // one at a time
  return done;
}

/** Queue processor: one region (on demand) or the scheduled sweep. */
const processJob = (job) => (job?.data?.regionKey ? refreshOne(String(job.data.regionKey)) : refreshDue());

module.exports = { processJob, refreshDue, refreshOne, refreshRegion, replaceItems, replaceSpots };
