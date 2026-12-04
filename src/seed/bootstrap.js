/** Startup data steps run by the server before it accepts traffic. */
const env = require('../config/env');
const User = require('../modules/users/user.model');
const seedDatabase = require('./seed');
const { ensureDemoAccounts } = require('./demoAccounts');

async function bootstrapData() {
  await User.syncIndexes();
  if (env.isProd) return; // demo data and demo logins are dev-only
  if (env.seedOnEmpty && (await User.countDocuments()) === 0) await seedDatabase();
  await ensureDemoAccounts();
}

module.exports = { bootstrapData };
