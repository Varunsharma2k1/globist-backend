// Which copy of TripTape a server is (APP_ENV): production, staging or
// development. Run: npm test
const { test } = require('node:test');
const assert = require('node:assert');

const ENV_FILE = require.resolve('../src/config/env');
const LINKS_FILE = require.resolve('../src/shared/publicLinks');

/**
 * Loads src/config/env.js fresh with the given variables, then puts
 * process.env back. A blank value counts as unset in env.js, and it also stops
 * dotenv from filling that variable in from a local .env file.
 */
function loadEnv(vars) {
  const saved = { ...process.env };
  Object.assign(process.env, vars);
  delete require.cache[ENV_FILE];
  delete require.cache[LINKS_FILE];
  try {
    return { env: require(ENV_FILE), links: require(LINKS_FILE) };
  } finally {
    process.env = saved;
    delete require.cache[ENV_FILE];
    delete require.cache[LINKS_FILE];
  }
}

// What a server running with NODE_ENV=production needs to boot.
const PROD_BASICS = {
  NODE_ENV: 'production',
  JWT_SECRET: 'x'.repeat(48),
  MONGO_URI: 'mongodb://localhost/triptape-test',
  SMTP_HOST: 'smtp.example.com',
  SMTP_USER: 'user',
  SMTP_PASS: 'pass',
};

test('production: demo tools and demo data stay off, links open the real app', () => {
  const { env, links } = loadEnv({ ...PROD_BASICS, APP_ENV: '', DEMO_TOOLS: 'true', SEED_ON_EMPTY: 'true' });
  assert.equal(env.APP_ENV, 'production');
  assert.equal(env.isStaging, false);
  assert.equal(env.demoTools, false);
  assert.equal(env.seedOnEmpty, false);
  assert.equal(links.appLink('plans/join/abc'), 'triptape://plans/join/abc');
});

test('staging: runs as production, allows demo tools, links open the Test app', () => {
  const { env, links } = loadEnv({ ...PROD_BASICS, APP_ENV: 'staging', DEMO_TOOLS: '', SEED_ON_EMPTY: 'true' });
  assert.equal(env.isProd, true); // same strict checks as production
  assert.equal(env.isStaging, true);
  assert.equal(env.demoTools, true); // on by default
  assert.equal(env.seedOnEmpty, true); // only because SEED_ON_EMPTY=true
  assert.equal(links.appLink('reels/1'), 'triptape-staging://reels/1');
  assert.equal(links.appLink(), 'triptape-staging://');
});

test('development is the default on your own computer', () => {
  const { env, links } = loadEnv({ NODE_ENV: '', APP_ENV: '' });
  assert.equal(env.APP_ENV, 'development');
  assert.equal(links.appLink('facts/x'), 'triptape://facts/x');
});

test('a mistyped APP_ENV stops the server at startup', () => {
  assert.throws(() => loadEnv({ ...PROD_BASICS, APP_ENV: 'test' }), /APP_ENV must be one of/);
});

test('live Razorpay keys are refused everywhere except the real production server', () => {
  const live = { RAZORPAY_KEY_ID: 'rzp_live_abc123', RAZORPAY_KEY_SECRET: 'secret' };
  assert.throws(() => loadEnv({ ...PROD_BASICS, ...live, APP_ENV: 'staging' }), /LIVE key, but this is staging/);
  assert.throws(() => loadEnv({ ...live, NODE_ENV: '', APP_ENV: '' }), /LIVE key, but this is development/);
  // The real server may take real money.
  const { env } = loadEnv({ ...PROD_BASICS, ...live, APP_ENV: '' });
  assert.equal(env.features.razorpay, true);
});

test('staging accepts Razorpay test keys', () => {
  const testKeys = { RAZORPAY_KEY_ID: 'rzp_test_abc123', RAZORPAY_KEY_SECRET: 'secret' };
  const { env } = loadEnv({ ...PROD_BASICS, ...testKeys, APP_ENV: 'staging' });
  assert.equal(env.features.razorpay, true);
});
