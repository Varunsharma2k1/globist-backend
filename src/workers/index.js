/**
 * Background workers (HLD: Fargate Spot workers; Tier 1 runs them on the
 * API box). `queuesFor(role)` decides which queues a process works on, and
 * `registerAll(queues)` wires each of them to its processor.
 *
 *   npm run worker          — separate process (needs REDIS_URL)
 *   RUN_WORKERS_IN_API=true — same process as the API (Tier 1 single server)
 *   no REDIS_URL            — jobs run inline in the API automatically
 */
const env = require('../config/env');
const logger = require('../infra/logger');
const redis = require('../infra/redis');
const { QUEUES, registerWorker, enqueue, schedule } = require('../infra/queue');
const { processTranscodeJob, requeueStuck } = require('../modules/media/transcode.job');
const { refreshTapeStats } = require('../modules/reels/reels.service');
const { processNotifyJob } = require('../modules/notifications/notifications.service');
const { processGroupJob } = require('../modules/notifications/grouped');
const { flushCounters } = require('../modules/engagement/engagement.service');
const payments = require('../modules/payments/payments.service');
const bookings = require('../modules/booking/booking.service');
const bookingRequests = require('../modules/booking/requests.service');
const stayRequests = require('../modules/stays/stays.requests');
const points = require('../modules/points/points.service');
const { settleReferrals } = require('../modules/points/referrals');
const ratings = require('../modules/reviews/ratings.service');
const stays = require('../modules/stays/stays.public');
const stayRefunds = require('../modules/stays/stays.refunds');
const stayPayments = require('../modules/stays/stays.payments');
const hubNews = require('../modules/regionHub/hubNews/newsJob');
const dailyAi = require('../modules/daily/ai/dailyJob');
const heartbeat = require('./heartbeat');

const MAINTENANCE_EVERY_MS = 60 * 1000;
const HUB_NEWS_CHECK_MS = 60 * 60 * 1000; // each region refreshes only when stale
const HUB_NEWS_FIRST_RUN_MS = 30 * 1000; // after boot, off the startup path

async function processEventJob({ name, data }) {
  // Domain events (outbox relay target). Feed fan-out and the search
  // indexer subscribe here as they're built.
  logger.info('event', { name, ...data });
}

async function processCountersJob() {
  // Reels housekeeping. Each logs its own failure so it can't stop the rest.
  const requeued = await requeueStuck().catch((e) => logger.warn('requeue stuck reels failed', { err: e.message }));
  if (requeued) logger.info('re-queued stuck reels', { requeued });
  await refreshTapeStats().catch((e) => logger.warn('tape stats refresh failed', { err: e.message }));

  const flushed = await flushCounters();
  const expired = await payments.expireStaleHolds();
  // WhatsApp requests nobody marked paid in time: free their seats.
  await bookingRequests
    .expireRequests()
    .catch((e) => logger.warn('expire booking requests failed', { err: e.message }));
  await stayRequests.expireRequests().catch((e) => logger.warn('expire stay requests failed', { err: e.message }));
  const completed = await bookings.completeFinishedTrips();
  // Points: referrals for trips that just completed, then whatever is due to unlock.
  await settleReferrals().catch((e) => logger.warn('settle referrals failed', { err: e.message }));
  await points.unlockDue().catch((e) => logger.warn('unlock points failed', { err: e.message }));
  await stays.completeFinished().catch((e) => logger.warn('complete finished stays failed', { err: e.message }));
  await stayPayments.expireStale().catch((e) => logger.warn('expire stay holds failed', { err: e.message }));
  await stayRefunds.settle().catch((e) => logger.warn('stay refunds failed', { err: e.message }));
  const nudged = await ratings.nudgeFinishedTrips();
  await bookings.refreshNextDepartures();
  await heartbeat.beat().catch(() => {}); // "the worker is alive", for /api/health/deps
  // Today's AI facts, from 6 AM IST (a cheap check once it's done).
  dailyAi.ensureToday().catch(() => {});
  if (flushed || expired || completed || nudged) logger.debug('maintenance', { flushed, expired, completed, nudged });
}

let timer = null;
let newsTimer = null;

// Each queue, the function that handles its jobs, and how many at once.
const PROCESSORS = {
  [QUEUES.TRANSCODE]: { handler: processTranscodeJob, concurrency: 1 }, // FFmpeg is CPU-heavy
  [QUEUES.NOTIFY]: { handler: processNotifyJob, concurrency: 5 },
  [QUEUES.NOTIFY_GROUPS]: { handler: processGroupJob, concurrency: 5 }, // batched likes/follows
  [QUEUES.EVENTS]: { handler: processEventJob, concurrency: 2 },
  [QUEUES.COUNTERS]: { handler: processCountersJob, concurrency: 1 },
  [QUEUES.HUB_NEWS]: { handler: hubNews.processJob, concurrency: 2 },
};
const ALL_QUEUES = Object.keys(PROCESSORS);

/**
 * Which queues should this process work on?
 *
 *   role 'api'    — the web server
 *   role 'worker' — the separate worker service (npm run worker)
 *
 * The one exception is transcoding without R2: raw uploads are then saved
 * on the API server's own disk, which a separate worker machine can't read,
 * so transcoding has to stay in the API.
 */
function queuesFor(role) {
  const uploadsOnApiDisk = !env.features.storage;
  if (role === 'api') {
    // No Redis = no shared queue: jobs can only run where they're created.
    if (!env.features.redis || env.workers.inApi) return ALL_QUEUES;
    return uploadsOnApiDisk ? [QUEUES.TRANSCODE] : [];
  }
  return uploadsOnApiDisk ? ALL_QUEUES.filter((q) => q !== QUEUES.TRANSCODE) : ALL_QUEUES;
}

/** Start processing the given queues. Returns the BullMQ workers (empty without Redis). */
function registerAll(queues = ALL_QUEUES) {
  return queues
    .map((q) => registerWorker(q, PROCESSORS[q].handler, { concurrency: PROCESSORS[q].concurrency }))
    .filter(Boolean);
}

/** Periodic counter flush + hold expiry (repeatable job with Redis, timer without). */
async function scheduleMaintenance() {
  if (env.features.redis) {
    await schedule(QUEUES.COUNTERS, 'maintenance', MAINTENANCE_EVERY_MS, 'maintenance');
  } else if (!timer) {
    timer = setInterval(
      () => processCountersJob().catch((e) => logger.warn('maintenance failed', { err: e.message })),
      MAINTENANCE_EVERY_MS
    );
    timer.unref();
  }
  await scheduleHubNews();
}

/** Live region news: hourly staleness check (no-op without ANTHROPIC_API_KEY). */
async function scheduleHubNews() {
  if (!env.features.hubNews) return;
  if (env.features.redis) {
    await schedule(QUEUES.HUB_NEWS, 'hub-news', HUB_NEWS_CHECK_MS, 'refresh', {}, { attempts: 1 });
    await enqueue(QUEUES.HUB_NEWS, 'refresh', {}, { attempts: 1, delay: HUB_NEWS_FIRST_RUN_MS });
  } else if (!newsTimer) {
    const run = () => hubNews.refreshDue().catch((e) => logger.warn('hub news failed', { err: e.message }));
    setTimeout(run, HUB_NEWS_FIRST_RUN_MS).unref();
    newsTimer = setInterval(run, HUB_NEWS_CHECK_MS);
    newsTimer.unref();
  }
}

module.exports = { registerAll, queuesFor, scheduleMaintenance };

// Standalone worker process.
if (require.main === module) {
  (async () => {
    const { connectDB } = require('../infra/mongo');
    const { initObservability } = require('../infra/observability');
    initObservability();
    if (!env.features.redis) {
      logger.error('npm run worker needs REDIS_URL (without it jobs already run inside the API)');
      process.exit(1);
    }
    await connectDB();
    await redis.whenReady();
    const queues = queuesFor('worker');
    const workers = registerAll(queues);
    await scheduleMaintenance();
    logger.info(`workers running: ${queues.join(', ')}`);
    if (!queues.includes(QUEUES.TRANSCODE)) {
      logger.warn('transcode stays in the API: R2 is not configured, so uploads are on the API disk');
    }
    const stop = async () => {
      await Promise.all(workers.map((w) => w.close()));
      process.exit(0);
    };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
  })();
}
