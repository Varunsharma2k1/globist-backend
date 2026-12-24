/** Startup data steps run by the server before it accepts traffic. */
const env = require('../config/env');
const User = require('../modules/users/user.model');
const Message = require('../modules/chat/message.model');
const seedDatabase = require('./seed');
const { ensureDemoAccounts } = require('./demoAccounts');
const { ensureHubContent } = require('../modules/regionHub/hubContent');
const { ensureDailyContent } = require('../modules/daily/daily.content');
const { ensureStarterPosts } = require('../modules/communities/communities.starter');
const { ensureTrendingTimes } = require('../modules/communities/communities.trending');
const { syncAllAgencyRatings } = require('../modules/reviews/ratings.service');
const logger = require('../infra/logger');

async function bootstrapData() {
  await User.syncIndexes();
  // Swaps the old chat retry index for the fixed one (drops indexes no
  // longer in the schema, builds new ones). Not fatal: chat still works.
  await Message.syncIndexes().catch((err) => logger.warn('[chat] index sync failed', { err: err.message }));
  if (!env.isProd) {
    // Demo data and demo logins are dev-only.
    // Demo data and demo logins only when explicitly asked (SEED_ON_EMPTY=true).
    if (env.seedOnEmpty) {
      if ((await User.countDocuments()) === 0) await seedDatabase();
      await ensureDemoAccounts();
    }
  }
  // Curated Region Hub content, every environment (after the seed, so it can
  // backfill the seeded regions and tapes).
  await ensureHubContent();
  // Starter facts + questions (insert-only: admin edits are never overwritten).
  await ensureDailyContent();
  // Communities' first posts, every environment (insert-only: votes,
  // comments and moderation on them are never overwritten).
  await ensureStarterPosts();
  // Posts saved before the Trending feed existed get their trending time.
  await ensureTrendingTimes();
  // Ratings shown anywhere come only from real travellers (no seeded numbers).
  await syncAllAgencyRatings().catch((err) => logger.warn('[ratings] sync failed', { err: err.message }));
}

module.exports = { bootstrapData };
