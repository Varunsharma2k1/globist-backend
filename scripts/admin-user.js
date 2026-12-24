/**
 * The people who can open the website's admin area.
 *
 *   node scripts/admin-user.js                      # list them
 *   node scripts/admin-user.js <username>           # add one, or change their password
 *   node scripts/admin-user.js <username> --remove
 *
 * Asks for the password without showing it; only a hash of it is saved.
 */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const { connectDB } = require('../src/infra/mongo');
const { setPassword, usernameOf } = require('../src/modules/admin/admin.auth');
const { AdminUser, AdminSession } = require('../src/modules/admin/admin.models');

/** Reads one line from the terminal without printing it. */
function askHidden(question) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) throw new Error('Run this in a terminal, so the password can be typed in');
  stdout.write(question);
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.resume();
  return new Promise((resolve) => {
    let typed = '';
    const read = (chunk) => {
      for (const key of chunk) {
        if (key === '\u0003') process.exit(130); // Ctrl+C
        if (key === '\r' || key === '\n') {
          stdin.off('data', read);
          stdin.setRawMode(false);
          stdin.pause();
          stdout.write('\n');
          return resolve(typed);
        }
        if (key === '\u007f' || key === '\b') typed = typed.slice(0, -1);
        else if (key >= ' ') typed += key;
      }
    };
    stdin.on('data', read);
  });
}

(async () => {
  if (!env.mongo.uri) throw new Error('Set MONGO_URI in .env first');
  const username = usernameOf(process.argv.slice(2).find((a) => !a.startsWith('--')));
  const remove = process.argv.includes('--remove');
  let password;
  if (username && !remove) {
    password = await askHidden(`New password for "${username}" (12 characters or more): `);
    if (password !== (await askHidden('Type it again: '))) throw new Error('The two passwords are different');
  }
  await connectDB();
  if (!username) {
    const admins = await AdminUser.find().sort({ username: 1 }).lean();
    if (!admins.length) console.log('No admins yet. Add one: node scripts/admin-user.js <username>');
    for (const a of admins) console.log(`${a.username}  last sign-in: ${a.lastLoginAt?.toISOString() || 'never'}`);
  } else if (remove) {
    const admin = await AdminUser.findOneAndDelete({ username });
    if (admin) await AdminSession.deleteMany({ admin: admin._id });
    console.log(admin ? `✓ Removed "${username}" and signed them out.` : `No admin called "${username}".`);
  } else {
    await setPassword(username, password);
    console.log(`✓ "${username}" can sign in at /admin (database: ${mongoose.connection.name}).`);
  }
})()
  .catch((err) => {
    console.error(`✗ ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
