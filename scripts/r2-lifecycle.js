/**
 * Set how long R2 keeps original uploads (the private raw bucket).
 *
 * Originals used to be deleted after 1 day, so a better encoder could never
 * be re-run on older reels (scripts/retranscode.js needs the original).
 * Keeping them R2_RAW_RETENTION_DAYS (default 30) costs little: ~100 MB per
 * upload at $0.015/GB-month is ~$1.50 a month per 1,000 uploads.
 *
 * Rules written to the raw bucket (they REPLACE whatever rules it has):
 *   - delete originals after R2_RAW_RETENTION_DAYS days
 *   - delete half-finished multipart uploads after 1 day
 *
 *   node scripts/r2-lifecycle.js           # show the current rules
 *   node scripts/r2-lifecycle.js --apply   # write the rules above
 */
const env = require('../src/config/env');
const storage = require('../src/infra/storage');

(async () => {
  const client = storage.getS3();
  if (!client) {
    console.log('R2 is not configured (R2_* env vars), nothing to do.');
    return;
  }
  const {
    GetBucketLifecycleConfigurationCommand,
    PutBucketLifecycleConfigurationCommand,
  } = require('@aws-sdk/client-s3');
  const Bucket = storage.bucketName('raw');
  const days = env.storage.rawRetentionDays;

  let current = [];
  try {
    current = (await client.send(new GetBucketLifecycleConfigurationCommand({ Bucket }))).Rules || [];
  } catch (err) {
    if (err.name === 'AccessDenied') {
      console.log(
        'This R2 API token may only read/write files, not bucket settings. Either set the rule in the\n' +
          `Cloudflare dashboard (R2 → ${Bucket} → Settings → Object lifecycle rules) or run this with an\n` +
          'Admin Read & Write token in R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY.'
      );
      process.exit(1);
    }
    if (err.name !== 'NoSuchLifecycleConfiguration') throw err;
  }
  console.log(`${Bucket}: current rules`, JSON.stringify(current, null, 2));

  if (!process.argv.includes('--apply')) {
    console.log(`\nWould set: delete originals after ${days} days, abort unfinished uploads after 1 day. Add --apply.`);
    return;
  }
  await client.send(
    new PutBucketLifecycleConfigurationCommand({
      Bucket,
      LifecycleConfiguration: {
        Rules: [
          {
            ID: 'delete-originals',
            Status: 'Enabled',
            Filter: { Prefix: 'reels/' }, // tape originals only: chat photos (chat/) are kept
            Expiration: { Days: days },
          },
          {
            ID: 'abort-unfinished-uploads',
            Status: 'Enabled',
            Filter: { Prefix: '' },
            AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
          },
        ],
      },
    })
  );
  console.log(`Done: originals in ${Bucket} are now kept ${days} days.`);
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
