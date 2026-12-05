/**
 * Read side of the hub news job, called from the hub page (itself cached, so
 * this runs at most once per region per cache window).
 *
 * Live regions are refreshed on a schedule. Every other state is refreshed
 * on demand: the first time someone opens its hub, and again once its
 * marker expires. The per-region marker in newsJob caps spend at one run per
 * region per refresh window however many people open the page.
 */
const env = require('../../../config/env');
const { cache } = require('../../../infra/redis');
const { QUEUES, enqueue } = require('../../../infra/queue');
const { HubItem, Spot } = require('../hub.models');

const markerKey = (regionKey) => `hubnews:v1:fresh:${regionKey}`;

function queueRefresh(regionKey) {
  const bucket = Math.floor(Date.now() / (10 * 60 * 1000)); // one queued job per region per 10 min
  return enqueue(QUEUES.HUB_NEWS, 'region', { regionKey }, { jobId: `hub-news-${regionKey}-${bucket}`, attempts: 1 });
}

/**
 * 'off' (no API key) | 'pending' (first fetch running) | 'ready'.
 * Queues a refresh when the region is stale. Never throws.
 */
async function statusFor(regionKey) {
  if (!env.features.hubNews) return 'off';
  try {
    const [marker, hasNews] = await Promise.all([
      cache.get(markerKey(regionKey)),
      HubItem.exists({ region: regionKey, source: 'news' }).then(
        (hit) => hit || Spot.exists({ region: regionKey, source: 'news' })
      ),
    ]);
    if (!marker) await queueRefresh(regionKey);
    if (hasNews) return 'ready';
    return marker?.state === 'done' || marker?.state === 'failed' ? 'ready' : 'pending';
  } catch {
    return 'off';
  }
}

module.exports = { statusFor, markerKey };
