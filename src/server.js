/**
 * Long-running server: HTTP API + Socket.IO chat + (optionally) workers.
 * This is what runs in production (Render today; EC2/ECS later, same code).
 */
const http = require('http');
const env = require('./config/env');
const logger = require('./infra/logger');
const app = require('./app');
const { connectDB, disconnectDB } = require('./infra/mongo');
const { initObservability, close: closeObservability } = require('./infra/observability');
const postgres = require('./infra/postgres');
const redis = require('./infra/redis');
const queue = require('./infra/queue');
const { QUEUES } = queue;
const { attachSocket } = require('./modules/chat/chat.socket');
const workers = require('./workers');
const apiStats = require('./modules/admin/apiStats');
const { bootstrapData } = require('./seed/bootstrap');

async function start() {
  initObservability();
  await connectDB();
  await redis.whenReady(); // before any request or job can use the cache
  await bootstrapData();

  // Which background queues this process handles (see workers.queuesFor):
  // all of them without Redis or with RUN_WORKERS_IN_API=true; otherwise
  // none (the worker service does them), except transcoding when uploads
  // are on this server's disk because R2 isn't set up.
  const queues = workers.queuesFor('api');
  const running = workers.registerAll(queues);
  if (queues.includes(QUEUES.COUNTERS)) await workers.scheduleMaintenance();
  if (queues.length && env.features.redis) logger.info(`queues handled in the API: ${queues.join(', ')}`);

  apiStats.start();
  const server = http.createServer(app);
  attachSocket(server, { origins: env.corsOrigins });

  server.listen(env.port, () => {
    logger.info(`Triptape API on http://localhost:${env.port}  (deps: /api/health/deps)`);
    const on = Object.entries(env.features)
      .filter(([, v]) => v)
      .map(([k]) => k);
    logger.info(`connections enabled: ${on.length ? on.join(', ') : 'none — all dev fallbacks'}`);
    if (env.seedOnEmpty) logger.info('demo login: riya.kapoor@triptape.app / Triptape@123');
  });

  const shutdown = async (signal) => {
    logger.info(`${signal}: shutting down`);
    server.close();
    await Promise.allSettled([
      ...running.map((w) => w.close()),
      queue.close(),
      redis.close(),
      postgres.close(),
      closeObservability(),
      apiStats.stop(),
    ]);
    await disconnectDB().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

start().catch((err) => {
  logger.error('failed to start', { err: err.message, stack: err.stack });
  process.exit(1);
});
