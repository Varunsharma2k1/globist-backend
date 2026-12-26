const express = require('express');
const env = require('../../config/env');
const mongo = require('../../infra/mongo');
const postgres = require('../../infra/postgres');
const redis = require('../../infra/redis');
const storage = require('../../infra/storage');
const queue = require('../../infra/queue');
const heartbeat = require('../../workers/heartbeat');

const router = express.Router();

router.get('/', (req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));

// GET /api/health/deps — which HLD connections are live (no secrets shown)
router.get('/deps', async (req, res) => {
  const check = async (fn) => {
    try {
      return await fn();
    } catch (e) {
      return `error: ${e.message}`;
    }
  };
  const [mongoS, pgS, redisS, storageS, workerS, transcodeQ] = await Promise.all([
    check(mongo.health),
    check(postgres.health),
    check(redis.health),
    check(storage.health),
    check(heartbeat.status),
    check(() => queue.counts(queue.QUEUES.TRANSCODE)),
  ]);
  const enabled = (k) => (env.features[k] ? 'enabled' : 'disabled (dev fallback)');
  res.json({
    env: env.NODE_ENV,
    appEnv: env.APP_ENV, // production / staging / development
    stores: { mongo: mongoS, postgres: pgS, redis: redisS, storage: storageS },
    // Background jobs: is the worker alive, and is a transcode backlog building up?
    workers: { heartbeat: workerS, transcodeQueue: transcodeQ ?? 'inline (no Redis)' },
    integrations: {
      razorpay: enabled('razorpay'),
      fcm: enabled('fcm'),
      sms: enabled('sms'),
      email: enabled('email'),
      maps: enabled('maps'),
      sentry: enabled('sentry'),
      posthog: enabled('posthog'),
    },
  });
});

module.exports = router;
