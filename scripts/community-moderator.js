/**
 * Make someone a community moderator, or take it away. There is no admin
 * screen for this yet, so the first moderators are added from here.
 *
 *   node scripts/community-moderator.js add    someone@example.com spiti-riders
 *   node scripts/community-moderator.js add    someone@example.com all      # every community
 *   node scripts/community-moderator.js remove someone@example.com spiti-riders
 *   node scripts/community-moderator.js list                                 # who moderates what
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../src/infra/mongo');
const User = require('../src/modules/users/user.model');
const { CommunityModerator } = require('../src/modules/communities/community.models');
const { SLUGS } = require('../src/modules/communities/communities.catalog');

const usage = () => {
  console.log('Usage: node scripts/community-moderator.js add|remove <email> <community-slug|all>');
  console.log('       node scripts/community-moderator.js list');
  console.log(`Communities: ${[...SLUGS].join(', ')}`);
};

(async () => {
  const [action, email, which] = process.argv.slice(2);
  if (!['add', 'remove', 'list'].includes(action) || (action !== 'list' && (!email || !which))) {
    usage();
    process.exit(1);
  }
  await connectDB();

  if (action === 'list') {
    const rows = await CommunityModerator.find().populate('user', 'name email').sort({ community: 1 }).lean();
    if (!rows.length) console.log('No moderators yet.');
    for (const r of rows) console.log(`${r.community.padEnd(20)} ${r.user?.name || '?'} <${r.user?.email || '?'}>`);
  } else {
    const slugs = which === 'all' ? [...SLUGS] : [which];
    const unknown = slugs.filter((s) => !SLUGS.has(s));
    if (unknown.length) {
      console.log(`Unknown community: ${unknown.join(', ')}`);
      usage();
      process.exit(1);
    }
    const user = await User.findOne({ email: email.toLowerCase().trim() }, '_id name');
    if (!user) {
      console.log(`No account with the email ${email}`);
      process.exit(1);
    }
    for (const community of slugs) {
      if (action === 'add') {
        await CommunityModerator.updateOne(
          { user: user._id, community },
          { $set: { user: user._id, community } },
          { upsert: true }
        );
      } else {
        await CommunityModerator.deleteOne({ user: user._id, community });
      }
    }
    console.log(`${action === 'add' ? 'Added' : 'Removed'} ${user.name} as moderator of: ${slugs.join(', ')}`);
  }
  await mongoose.disconnect();
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
