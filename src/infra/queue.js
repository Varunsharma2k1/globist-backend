/**
 * Event bus / job queue (HLD: BullMQ on Redis → SQS → Kafka later).
 *
 * Producers call `enqueue(QUEUES.X, name, data)`. With Redis it's a real
 * BullMQ job (retries + backoff, failed jobs kept as the DLQ). Without Redis
 * the job runs in-process on the next tick via the registered handler, so
 * features work end to end in dev with no extra services.
 */
const env = require('../config/env');
const logger = require('./logger');
const { newBullConnection } = require('./redis');

const QUEUES = Object.freeze({
  TRANSCODE: 'transcode', // reel uploaded → HLS renditions
  NOTIFY: 'notify', // push / sms / email
  NOTIFY_GROUPS: 'notify-groups', // batched likes/follows → one grouped notification (see notifications/grouped.js)
  EVENTS: 'events', // domain events (outbox relay → fan-out, indexer)
  COUNTERS: 'counters', // periodic Redis → DB flush
  HUB_NEWS: 'hub-news', // hourly check: refresh stale region news (Claude + web search)
});

const DEFAULT_JOB_OPTS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 2000 },
  removeOnComplete: 1000,
  removeOnFail: 5000, // kept = dead-letter for inspection
};

const queues = new Map();
const localHandlers = new Map(); // queueName -> async (job) => {}
// BullMQ doesn't close Redis connections it was handed, so we track ours
// and close them in close() (otherwise tests and scripts never exit).
const connections = [];
const connect = () => {
  const conn = newBullConnection();
  connections.push(conn);
  return conn;
};

function getQueue(name) {
  if (!env.features.redis) return null;
  if (!queues.has(name)) {
    const { Queue } = require('bullmq');
    queues.set(name, new Queue(name, { connection: connect(), defaultJobOptions: DEFAULT_JOB_OPTS }));
  }
  return queues.get(name);
}

async function enqueue(queueName, jobName, data, opts = {}) {
  const q = getQueue(queueName);
  if (q) return q.add(jobName, data, opts);

  const handler = localHandlers.get(queueName);
  if (!handler) {
    logger.debug('queue: no local handler, dropping job', { queueName, jobName });
    return null;
  }
  // `opts.delay` (ms) is honoured here too, like BullMQ's delayed jobs.
  const timer = setTimeout(async () => {
    try {
      await handler({ name: jobName, data, id: `local-${Date.now()}` });
    } catch (err) {
      logger.error('local job failed', { queueName, jobName, err: err.message });
    }
  }, opts.delay || 0);
  timer.unref?.(); // a pending delayed job shouldn't keep a script/test alive
  return { id: 'local' };
}

/**
 * Run a job every `everyMs`, on whichever worker is free (BullMQ "job
 * scheduler"). Safe to call on every boot and from several processes: the
 * same `schedulerId` updates the one schedule instead of adding another.
 *
 * Returns null without Redis; the caller then uses a plain setInterval.
 * (BullMQ 6 ignores the old `repeat` option on add(), so don't use that.)
 */
async function schedule(queueName, schedulerId, everyMs, jobName, data = {}, opts = {}) {
  const q = getQueue(queueName);
  if (!q) return null;
  return q.upsertJobScheduler(schedulerId, { every: everyMs }, { name: jobName, data, opts });
}

/**
 * Register a processor. With Redis this starts a BullMQ Worker (call from
 * the worker process); without Redis it's used inline by `enqueue`.
 */
function registerWorker(queueName, handler, { concurrency = 2 } = {}) {
  localHandlers.set(queueName, handler);
  if (!env.features.redis) return null;
  const { Worker } = require('bullmq');
  const worker = new Worker(queueName, handler, { connection: connect(), concurrency });
  worker.on('failed', (job, err) =>
    logger.warn('job failed', { queue: queueName, job: job?.name, attempts: job?.attemptsMade, err: err.message })
  );
  return worker;
}

/** How many jobs a queue holds right now (for /api/health/deps). null without Redis. */
async function counts(queueName) {
  const q = getQueue(queueName);
  return q ? q.getJobCounts('waiting', 'active', 'delayed', 'failed') : null;
}

async function close() {
  await Promise.all([...queues.values()].map((q) => q.close()));
  queues.clear();
  await Promise.all(connections.splice(0).map((c) => c.quit().catch(() => c.disconnect())));
}

module.exports = { QUEUES, enqueue, schedule, registerWorker, counts, close };
