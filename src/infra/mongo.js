/**
 * MongoDB (today's primary store for users, reels, trips, chat). The HLD
 * moves bookings/payments to Postgres first, then the rest in stages.
 * Without MONGO_URI an in-memory server is used (dev only; resets on restart).
 */
const mongoose = require('mongoose');
const env = require('../config/env');
const logger = require('./logger');

let mongod = null;

/**
 * Read preference for busy lists where a copy a moment old is fine (the
 * feed, profile grids, comments, stats): `.read(READ_REPLICA)` on a query.
 *
 * MongoDB in production is a replica set: one primary (takes the writes)
 * and secondaries (copies, usually under a second behind). This sends the
 * read to a secondary when one is up, else to the primary. Two wins:
 *  - reads are spread over every copy instead of all landing on one server;
 *  - when the primary dies, electing a new one takes ~10-30 s. Writes wait
 *    for it, but these reads keep working (availability over consistency).
 * On a single server (dev, tests) it simply reads from that server.
 *
 * Don't use it when the read must see a write that just happened (e.g.
 * deciding whether a reel still exists right after changing it).
 */
const READ_REPLICA = 'secondaryPreferred';

async function connectDB() {
  if (mongoose.connection.readyState === 1) return;
  if (env.mongo.uri) {
    await mongoose.connect(env.mongo.uri);
    logger.info('MongoDB connected (MONGO_URI)');
    return;
  }
  const { MongoMemoryServer } = require('mongodb-memory-server');
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  logger.warn('MongoDB in-memory (data resets on restart) — set MONGO_URI to persist');
}

async function health() {
  return mongoose.connection.readyState === 1 ? 'ok' : 'down';
}

async function disconnectDB() {
  await mongoose.connection.close();
  if (mongod) await mongod.stop();
  mongod = null;
}

module.exports = { connectDB, disconnectDB, health, READ_REPLICA };
