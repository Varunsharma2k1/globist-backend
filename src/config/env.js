/**
 * The ONLY place that reads process.env. Everything else imports `env`.
 *
 * Every external connection in the HLD has a block here. A connection is
 * "enabled" when its required vars are set; when it isn't, the matching
 * infra/integration module degrades to a safe local fallback (in-memory,
 * local disk, console log) so the app always boots. `env.features` shows
 * what's live; GET /api/health/deps reports the same.
 */
require('dotenv').config();

// Blank values (`KEY=` in .env) count as unset so fallbacks apply.
const str = (name, fallback = '') => (process.env[name] || '').trim() || fallback;
const num = (name, fallback) => {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`[env] ${name} must be a number, got "${v}"`);
  return n;
};
const bool = (name, fallback = false) => {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
};
/** A JSON object from the environment (e.g. policy overrides); {} when unset. Bad JSON stops the boot. */
const json = (name) => {
  const v = str(name);
  if (!v) return {};
  try {
    const parsed = JSON.parse(v);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed;
  } catch (err) {
    throw new Error(`[env] ${name} must be a JSON object: ${err.message}`);
  }
};
const list = (name, fallback = []) => {
  const v = str(name);
  return v
    ? v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : fallback;
};

const NODE_ENV = str('NODE_ENV', 'development');
const isProd = NODE_ENV === 'production';

// Which copy of TripTape this server is. NODE_ENV says HOW the server runs
// (the staging server runs as 'production', with the same strict checks);
// APP_ENV says WHICH copy it is:
//   production   the real app's server
//   staging      the test copy, used by the "TripTape Test" app
//   development  your own computer
const APP_ENVS = ['production', 'staging', 'development'];
const APP_ENV = str('APP_ENV', isProd ? 'production' : 'development');
if (!APP_ENVS.includes(APP_ENV)) {
  throw new Error(`[env] APP_ENV must be one of ${APP_ENVS.join(', ')}, got "${APP_ENV}"`);
}
const isStaging = APP_ENV === 'staging';

const env = {
  NODE_ENV,
  isProd,
  APP_ENV,
  isStaging,
  // Links that open the app ("triptape://plans/join/…"). The Test app answers
  // to its own scheme, so links from the staging server open the Test app,
  // never the real one. Must match the app's app.config.js.
  appScheme: isStaging ? 'triptape-staging' : 'triptape',
  port: num('PORT', 5001),
  corsOrigins: list('CLIENT_ORIGIN', ['http://localhost:5173', 'http://localhost:3000']),

  // TripTape's fee on each booking, as a % of the trip price. 0 while we launch
  // (no commission); raise it later with PLATFORM_FEE_PERCENT, no code change.
  pricing: { platformFeePercent: Math.min(Math.max(num('PLATFORM_FEE_PERCENT', 0), 0), 30) },
  // Traveller rewards (% of the trip price). Server-only: the app only ever
  // sees the rupee amount on each booking, never these rates.
  rewards: {
    tapePercent: Math.min(Math.max(num('TAPE_REWARD_PERCENT', 2), 0), 10),
    tapeCap: Math.max(num('TAPE_REWARD_CAP', 500), 0),
    referralPercent: Math.min(Math.max(num('REFERRAL_REWARD_PERCENT', 0.5), 0), 10),
  },

  auth: {
    jwtSecret: str('JWT_SECRET', 'triptape-dev-secret'),
    // Access tokens are short; the app renews them silently with the refresh token.
    accessTtlSec: num('ACCESS_TOKEN_TTL_SEC', 15 * 60),
    // Refresh tokens: sliding window (renewed on use) + an absolute cap.
    refreshTtlDays: num('REFRESH_TOKEN_TTL_DAYS', 90),
    sessionMaxDays: num('SESSION_MAX_DAYS', 365),
    bcryptRounds: num('BCRYPT_ROUNDS', 12),
    googleClientIds: list('GOOGLE_OAUTH_CLIENT_IDS'),
  },

  // ── Data stores ──────────────────────────────────────────────
  mongo: { uri: str('MONGO_URI') }, // current primary store; in-memory if unset
  postgres: {
    url: str('DATABASE_URL'), // HLD primary (Neon/RDS). Bookings + payments move here first.
    poolMax: num('PG_POOL_MAX', 10),
    ssl: bool('PG_SSL', true),
  },
  redis: { url: str('REDIS_URL') }, // cache, rate limits, seat holds, BullMQ, socket adapter
  // With Redis, background jobs run in the separate worker service (npm run worker).
  // true = also run them inside the API (one-box setup, no worker service).
  workers: { inApi: bool('RUN_WORKERS_IN_API', false) },
  // How many of the newest reels the Redis feed index holds; older pages come
  // from Mongo. (Tests set it small to exercise the hand-over.)
  feed: { indexSize: Math.max(num('FEED_INDEX_SIZE', 1000), 1) },

  // ── Media (Cloudflare R2, S3-compatible) ─────────────────────
  storage: {
    accountId: str('R2_ACCOUNT_ID'),
    accessKeyId: str('R2_ACCESS_KEY_ID'),
    secretAccessKey: str('R2_SECRET_ACCESS_KEY'),
    endpoint: str('R2_ENDPOINT'), // optional override, e.g. MinIO locally
    rawBucket: str('R2_RAW_BUCKET', 'triptape-raw'),
    mediaBucket: str('R2_MEDIA_BUCKET', 'triptape-media'),
    cdnBaseUrl: str('CDN_BASE_URL'), // public URL in front of the media bucket
    uploadUrlTtlSec: num('UPLOAD_URL_TTL_SEC', 900),
    // Days to keep original uploads in the raw bucket (applied to R2 by
    // scripts/r2-lifecycle.js). Lets a better encoder be re-run on old reels.
    rawRetentionDays: num('R2_RAW_RETENTION_DAYS', 30),
  },
  // Also make HLS (adaptive streaming) copies of each reel. Off: the app
  // plays the one MP4, and HLS would store every reel ~2.5 times over.
  transcodeHls: bool('TRANSCODE_HLS', false),

  // ── Third-party ──────────────────────────────────────────────
  // Online payment (docs/payment-system.md). The app reads these from GET /api/payments/config.
  payments: {
    // Stays whose host hasn't picked a payment mode: off = pay at the property
    // (nothing charged online), on = full payment online.
    staysOnline: bool('STAYS_PAY_ONLINE', false),
    // Trips: on = every booking is paid online (the server decides, never the
    // app). Off = bookings are confirmed with nothing charged, except when the
    // app asks to pay (`pay: true`), for testing the payment flow.
    tripsOnline: bool('TRIPS_PAY_ONLINE', false),
    holdMinutes: Math.min(Math.max(num('PAYMENT_HOLD_MINUTES', 10), 2), 60), // seats held while paying
    balanceWindowMinutes: Math.min(Math.max(num('BALANCE_PAYMENT_WINDOW_MINUTES', 30), 5), 24 * 60),
    // Platform-wide overrides of the trip payment defaults (tripPaymentPolicy.DEFAULTS), as JSON,
    // e.g. {"minAdvancePerSeat":1500,"balanceDueDays":10}.
    tripDefaults: json('TRIP_PAYMENT_DEFAULTS'),
  },
  razorpay: {
    keyId: str('RAZORPAY_KEY_ID'),
    keySecret: str('RAZORPAY_KEY_SECRET'),
    webhookSecret: str('RAZORPAY_WEBHOOK_SECRET'),
  },
  fcm: {
    // Either a path to the service-account JSON, or the JSON itself (base64).
    serviceAccountPath: str('FIREBASE_SERVICE_ACCOUNT_PATH'),
    serviceAccountBase64: str('FIREBASE_SERVICE_ACCOUNT_BASE64'),
  },
  sms: {
    msg91AuthKey: str('MSG91_AUTH_KEY'),
    msg91OtpTemplateId: str('MSG91_OTP_TEMPLATE_ID'),
    senderId: str('MSG91_SENDER_ID', 'TRPTPE'),
  },
  // Business partner payout KYC (PAN + bank account checks) via Cashfree
  // Secure ID. Unset = no checks: details are saved for a manual review.
  kyc: {
    cashfreeClientId: str('CASHFREE_CLIENT_ID'),
    cashfreeClientSecret: str('CASHFREE_CLIENT_SECRET'),
    cashfreeEnv: str('CASHFREE_ENV', 'sandbox'), // sandbox | production
    // Keys the PAN/account hashes. Set once and never change it.
    hashSecret: str('KYC_HASH_SECRET'),
  },
  email: {
    // Free option first: any SMTP server (Gmail app password, Brevo, …).
    smtpHost: str('SMTP_HOST'),
    smtpPort: num('SMTP_PORT', 587),
    smtpUser: str('SMTP_USER'),
    smtpPass: str('SMTP_PASS'),
    // Amazon SES (optional, used only when SMTP isn't set).
    sesRegion: str('SES_REGION', 'ap-south-1'),
    accessKeyId: str('AWS_ACCESS_KEY_ID'),
    secretAccessKey: str('AWS_SECRET_ACCESS_KEY'),
    from: str('EMAIL_FROM', 'TripTape <no-reply@triptape.app>'),
    partnerInbox: str('PARTNER_INBOX'), // where new partner enquiries are emailed (optional)
  },
  maps: { googleApiKey: str('GOOGLE_MAPS_API_KEY') },

  // ── Ops ──────────────────────────────────────────────────────
  sentry: { dsn: str('SENTRY_DSN'), tracesSampleRate: num('SENTRY_TRACES_SAMPLE_RATE', 0.1) },
  posthog: { apiKey: str('POSTHOG_API_KEY'), host: str('POSTHOG_HOST', 'https://us.i.posthog.com') },
  logLevel: str('LOG_LEVEL', isProd ? 'info' : 'debug'),

  rateLimit: {
    windowSec: num('RATE_LIMIT_WINDOW_SEC', 60),
    max: num('RATE_LIMIT_MAX', 300),
    authMax: num('RATE_LIMIT_AUTH_MAX', 20),
    // Chat: messages one user may send per window (socket + REST together).
    chatMax: num('RATE_LIMIT_CHAT_MAX', 30),
    chatWindowSec: num('RATE_LIMIT_CHAT_WINDOW_SEC', 10),
  },
  // Region Hub page cache (public payload, one copy for everyone). 30 s – 1 h.
  // Group trip plans. PUBLIC_BASE_URL = this API's public origin, used for
  // invite links (https://<host>/j/<token>); falls back to the request host.
  plans: { publicBaseUrl: str('PUBLIC_BASE_URL').replace(/\/+$/, '') },
  hub: {
    cacheTtlSec: Math.min(Math.max(num('HUB_CACHE_TTL_SEC', 300), 30), 3600),
    // Regions where trips and operators are live; every other state shows its
    // guide with trips "launching soon".
    liveRegions: list('HUB_LIVE_REGIONS', ['himachal-pradesh', 'uttarakhand']),
  },
  // Live "Happening now" / "Don't miss" per region: Claude + web search on a
  // schedule (off the request path). Off without ANTHROPIC_API_KEY; the
  // sections then simply hide. Refresh every 3-48 h; each run is capped at 6 web searches per region.
  hubNews: {
    apiKey: str('ANTHROPIC_API_KEY'),
    model: str('HUB_NEWS_MODEL', 'claude-opus-5-5'),
    refreshHours: Math.min(Math.max(num('HUB_NEWS_REFRESH_HOURS', 12), 3), 48),
    // Also keep every non-live state's guide warm (else: filled when first opened).
    prewarmAll: bool('HUB_NEWS_PREWARM_ALL', false),
  },
  // Daily "Did you know?" facts + Question of the day: Claude (with web
  // search) writes a new set every day at 6 AM IST, using ANTHROPIC_API_KEY.
  // Off without the key, or with DAILY_AI_ENABLED=false: the app then shows
  // the evergreen rotation. ~1 Claude call a day.
  daily: {
    aiEnabled: bool('DAILY_AI_ENABLED', true),
    model: str('DAILY_AI_MODEL', 'claude-opus-5-5'),
  },
  // Admin-only content routes (add/edit facts and questions) take this in the
  // X-Admin-Key header. Unset = those routes are closed.
  admin: { apiKey: str('ADMIN_API_KEY') },
  // Demo data (fake agencies/trips + demo logins). Never on the real
  // production server; allowed on your computer and on staging.
  // Off by default: no demo data unless someone sets SEED_ON_EMPTY=true.
  seedOnEmpty: (!isProd || isStaging) && bool('SEED_ON_EMPTY', false),
  // Demo tools for showcasing the app (e.g. "Mark trip as completed").
  // Always off on the real production server, whatever the setting says.
  demoTools: (!isProd || isStaging) && bool('DEMO_TOOLS', true),
};

env.auth.accessTtl = env.auth.accessTtlSec; // jsonwebtoken takes seconds

const s = env.storage;
env.features = {
  hubNews: Boolean(env.hubNews.apiKey) && bool('HUB_NEWS_ENABLED', true),
  dailyAi: Boolean(env.hubNews.apiKey) && env.daily.aiEnabled,
  adminApi: env.admin.apiKey.length >= 16,
  googleSignIn: env.auth.googleClientIds.length > 0,
  jwtSecret: env.auth.jwtSecret !== 'triptape-dev-secret',
  mongo: Boolean(env.mongo.uri),
  postgres: Boolean(env.postgres.url),
  redis: Boolean(env.redis.url),
  storage: Boolean((s.accountId || s.endpoint) && s.accessKeyId && s.secretAccessKey),
  razorpay: Boolean(env.razorpay.keyId && env.razorpay.keySecret),
  fcm: Boolean(env.fcm.serviceAccountPath || env.fcm.serviceAccountBase64),
  sms: Boolean(env.sms.msg91AuthKey),
  kyc: Boolean(env.kyc.cashfreeClientId && env.kyc.cashfreeClientSecret),
  email: Boolean(
    (env.email.smtpHost && env.email.smtpUser && env.email.smtpPass) ||
    (env.email.accessKeyId && env.email.secretAccessKey)
  ),
  maps: Boolean(env.maps.googleApiKey),
  sentry: Boolean(env.sentry.dsn),
  posthog: Boolean(env.posthog.apiKey),
};

// Live Razorpay keys (rzp_live_…) take real money. Only the real production
// server may use them. On your computer and on staging, refuse to start, so a
// test booking can never charge a real card by mistake.
const realProduction = isProd && !isStaging;
if (!realProduction && env.razorpay.keyId.startsWith('rzp_live_')) {
  throw new Error(`[env] RAZORPAY_KEY_ID is a LIVE key, but this is ${APP_ENV}. Use test keys (rzp_test_…) here.`);
}

if (isProd) {
  const problems = [];
  if (env.auth.jwtSecret === 'triptape-dev-secret') problems.push('JWT_SECRET must be set');
  else if (env.auth.jwtSecret.length < 32) problems.push('JWT_SECRET must be at least 32 characters');
  if (!env.mongo.uri) problems.push('MONGO_URI must be set (in-memory DB is dev-only)');
  if (problems.length) throw new Error(`[env] Production misconfigured:\n - ${problems.join('\n - ')}`);
  // Not fatal (the app runs), but password reset codes can't be delivered.
  if (!env.features.email) {
    console.warn('[env] Email is not configured (SMTP_* or SES): password reset and email codes will fail');
  }
}

module.exports = env;
