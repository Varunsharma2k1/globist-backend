/**
 * Worker heartbeat: the maintenance job (every 60 s) writes the time here,
 * and GET /api/health/deps reads it. If the worker service is down, uploads
 * stay "processing" and views stop being saved, all without any error
 * showing up in the API, so this is how you notice.
 */
const { cache } = require('../infra/redis');

const KEY = 'worker:heartbeat';
const STALE_AFTER_SEC = 150; // 2.5 missed runs

async function beat() {
  await cache.set(KEY, { at: Date.now(), pid: process.pid }, STALE_AFTER_SEC * 2);
}

async function status() {
  const last = await cache.get(KEY);
  if (!last) return 'no heartbeat yet (is the worker service running?)';
  const ago = Math.round((Date.now() - last.at) / 1000);
  return ago > STALE_AFTER_SEC ? `stale: last seen ${ago}s ago` : `ok (last seen ${ago}s ago)`;
}

module.exports = { beat, status };
