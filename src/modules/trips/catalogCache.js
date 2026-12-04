/**
 * Redis cache for the public catalogue the app loads at launch (Home +
 * Explore): the trip list and regions. Public data only, the same for every
 * user, so one cached copy serves everyone.
 *
 * Kept short (30 s) so seats and new trips show up quickly, and cleared at
 * once whenever an agency changes its profile or a trip.
 */
const { cache, remember } = require('../../infra/redis');

const TTL_SEC = 30;
const PREFIX = 'catalog:v1:';

const cached = (key, compute) => remember(PREFIX + key, TTL_SEC, compute);

async function clear() {
  const keys = await cache.keys(`${PREFIX}*`);
  if (keys.length) await cache.del(...keys);
}

module.exports = { cached, clear };
