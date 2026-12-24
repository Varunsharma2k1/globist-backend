/**
 * Counts API requests for the admin area: one row per route per hour, kept 31
 * days. Counted in memory and saved every 30 seconds, so a request never waits
 * for it (a crash can lose up to 30 seconds of counts).
 */
const mongoose = require('mongoose');
const logger = require('../../infra/logger');

const HOUR_MS = 3600 * 1000;
const FLUSH_MS = 30 * 1000;

const schema = new mongoose.Schema(
  {
    hour: { type: Date, required: true },
    route: { type: String, required: true }, // "GET /api/trips/:id"
    count: { type: Number, default: 0 },
    clientErrors: { type: Number, default: 0 }, // 4xx
    serverErrors: { type: Number, default: 0 }, // 5xx
    ms: { type: Number, default: 0 }, // total, for the average
  },
  { collection: 'api_stats' }
);
schema.index({ hour: 1, route: 1 }, { unique: true });
schema.index({ hour: 1 }, { expireAfterSeconds: 31 * 24 * 3600, name: 'expire' });
const ApiStat = mongoose.model('ApiStat', schema);

let counts = new Map();
let timer = null;

/**
 * The route's pattern, never the address itself: ids and invite tokens must not
 * be stored, and made-up addresses must not create rows.
 */
function routeOf(req) {
  const pattern = req.route?.path;
  if (typeof pattern !== 'string') return 'Other (blocked or not found)';
  const parts = (path) => path.split('/').filter(Boolean);
  const address = parts(req.originalUrl.split('?')[0]);
  const tail = parts(pattern);
  return `${req.method} /${[...address.slice(0, address.length - tail.length), ...tail].join('/')}`;
}

function middleware(req, res, next) {
  // Render's own health checks and the admin area itself would drown the real numbers.
  if (req.method === 'OPTIONS' || /^\/(health|admin)(\/|$|\?)/.test(req.url)) return next();
  const began = Date.now();
  res.on('finish', () => {
    const hour = Math.floor(began / HOUR_MS) * HOUR_MS;
    const route = routeOf(req);
    const key = `${hour} ${route}`;
    const row = counts.get(key) || { hour, route, count: 0, clientErrors: 0, serverErrors: 0, ms: 0 };
    row.count += 1;
    row.ms += Date.now() - began;
    if (res.statusCode >= 500) row.serverErrors += 1;
    else if (res.statusCode >= 400) row.clientErrors += 1;
    counts.set(key, row);
  });
  next();
}

async function flush() {
  if (!counts.size) return;
  const rows = [...counts.values()];
  counts = new Map();
  try {
    await ApiStat.bulkWrite(
      rows.map(({ hour, route, ...n }) => ({
        updateOne: { filter: { hour: new Date(hour), route }, update: { $inc: n }, upsert: true },
      })),
      { ordered: false }
    );
  } catch (err) {
    logger.warn(`[apiStats] not saved: ${err.message}`);
  }
}

function start() {
  timer ||= setInterval(flush, FLUSH_MS).unref();
}

async function stop() {
  clearInterval(timer);
  timer = null;
  await flush();
}

module.exports = { ApiStat, middleware, flush, start, stop };
