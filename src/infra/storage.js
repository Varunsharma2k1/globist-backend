/**
 * Object storage (HLD: Cloudflare R2, S3 API). Two buckets:
 *   raw   — private, direct uploads from the app via presigned PUT
 *   media — public behind the CDN (HLS renditions, thumbnails, avatars)
 *
 * Without R2 credentials, presigned uploads point at this API's local
 * PUT endpoint (/api/media/local-upload/...) and files land in ./uploads,
 * so the app's upload flow is identical in dev.
 */
const path = require('path');
const fs = require('fs');
const env = require('../config/env');

const LOCAL_ROOT = path.join(__dirname, '..', '..', 'uploads');
let s3 = null;

function getS3() {
  if (!env.features.storage) return null;
  if (!s3) {
    const { S3Client } = require('@aws-sdk/client-s3');
    const cfg = env.storage;
    s3 = new S3Client({
      region: 'auto',
      endpoint: cfg.endpoint || `https://${cfg.accountId}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
      forcePathStyle: Boolean(cfg.endpoint),
    });
  }
  return s3;
}

const bucketName = (kind) => (kind === 'raw' ? env.storage.rawBucket : env.storage.mediaBucket);

/** Presigned PUT the app uploads to directly (bytes never hit the API). */
async function createUploadUrl({ key, contentType, bucket = 'raw', contentLength, cacheControl }) {
  const client = getS3();
  if (!client) {
    // A path, not a full URL: the app adds the address it already uses to
    // reach this server, so nothing here depends on this machine's IP.
    return {
      uploadUrl: `/api/media/local-upload/${bucket}/${encodeURIComponent(key)}`,
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      key,
    };
  }
  const { PutObjectCommand } = require('@aws-sdk/client-s3');
  const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
  const uploadUrl = await getSignedUrl(
    client,
    new PutObjectCommand({
      Bucket: bucketName(bucket),
      Key: key,
      ContentType: contentType,
      // Signed into the URL: R2 rejects an upload whose size differs.
      ...(contentLength ? { ContentLength: contentLength } : {}),
      ...(cacheControl ? { CacheControl: cacheControl } : {}),
    }),
    { expiresIn: env.storage.uploadUrlTtlSec }
  );
  const headers = { 'Content-Type': contentType, ...(cacheControl ? { 'Cache-Control': cacheControl } : {}) };
  return { uploadUrl, method: 'PUT', headers, key };
}

async function putObject({ key, body, contentType, bucket = 'media', cacheControl }) {
  const client = getS3();
  if (!client) {
    const file = path.join(LOCAL_ROOT, bucket, key);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, body);
    return { key };
  }
  const { PutObjectCommand } = require('@aws-sdk/client-s3');
  await client.send(
    new PutObjectCommand({
      Bucket: bucketName(bucket),
      Key: key,
      Body: body,
      ContentType: contentType,
      CacheControl: cacheControl || 'public, max-age=31536000, immutable',
    })
  );
  return { key };
}

async function getObjectStream({ key, bucket = 'raw' }) {
  const client = getS3();
  if (!client) return fs.createReadStream(path.join(LOCAL_ROOT, bucket, key));
  const { GetObjectCommand } = require('@aws-sdk/client-s3');
  const out = await client.send(new GetObjectCommand({ Bucket: bucketName(bucket), Key: key }));
  return out.Body;
}

async function exists({ key, bucket = 'raw' }) {
  const client = getS3();
  if (!client) return fs.existsSync(path.join(LOCAL_ROOT, bucket, key));
  const { HeadObjectCommand } = require('@aws-sdk/client-s3');
  try {
    await client.send(new HeadObjectCommand({ Bucket: bucketName(bucket), Key: key }));
    return true;
  } catch {
    return false;
  }
}

/** Every key that starts with `prefix` (e.g. all files of one reel). */
async function listKeys({ prefix, bucket = 'media' }) {
  const client = getS3();
  if (!client) {
    const root = path.join(LOCAL_ROOT, bucket);
    const dir = path.join(root, prefix);
    if (!fs.existsSync(dir)) return [];
    const files = await fs.promises.readdir(dir, { recursive: true, withFileTypes: true });
    return files
      .filter((f) => f.isFile())
      .map((f) =>
        path
          .relative(root, path.join(f.parentPath || f.path, f.name))
          .split(path.sep)
          .join('/')
      );
  }
  const { ListObjectsV2Command } = require('@aws-sdk/client-s3');
  const keys = [];
  let token;
  do {
    const out = await client.send(
      new ListObjectsV2Command({ Bucket: bucketName(bucket), Prefix: prefix, ContinuationToken: token })
    );
    (out.Contents || []).forEach((o) => keys.push(o.Key));
    token = out.IsTruncated ? out.NextContinuationToken : undefined;
  } while (token);
  return keys;
}

/** Delete these keys (up to 1000 per request; missing keys are fine). */
async function deleteKeys({ keys, bucket = 'media' }) {
  if (!keys.length) return;
  const client = getS3();
  if (!client) {
    await Promise.all(keys.map((k) => fs.promises.rm(path.join(LOCAL_ROOT, bucket, k), { force: true })));
    return;
  }
  const { DeleteObjectsCommand } = require('@aws-sdk/client-s3');
  for (let i = 0; i < keys.length; i += 1000) {
    await client.send(
      new DeleteObjectsCommand({
        Bucket: bucketName(bucket),
        Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
      })
    );
  }
}

/**
 * A link that opens one PRIVATE file (raw bucket) for a limited time, e.g.
 * a chat photo. R2: a presigned GET. Local disk: this API's own route with
 * an HMAC signature (see /api/media/local-file). Forwarded or leaked links
 * stop working once they expire.
 */
async function signedGetUrl({ key, bucket = 'raw', expiresIn = 24 * 3600 }) {
  const client = getS3();
  if (!client) {
    const exp = Math.floor(Date.now() / 1000) + expiresIn;
    const sig = localFileSignature(bucket, key, exp);
    return `/api/media/local-file/${bucket}/${encodeURIComponent(key)}?exp=${exp}&sig=${sig}`;
  }
  const { GetObjectCommand } = require('@aws-sdk/client-s3');
  const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
  return getSignedUrl(client, new GetObjectCommand({ Bucket: bucketName(bucket), Key: key }), { expiresIn });
}

/** HMAC for local signed links (keyed by the server's secret, so links can't be forged). */
function localFileSignature(bucket, key, exp) {
  return require('crypto').createHmac('sha256', env.auth.jwtSecret).update(`${bucket}:${key}:${exp}`).digest('hex');
}

/** Public URL for something in the media bucket. */
function publicUrl(key) {
  if (env.features.storage && env.storage.cdnBaseUrl) return `${env.storage.cdnBaseUrl.replace(/\/$/, '')}/${key}`;
  return `/uploads/media/${key}`;
}

/** Local-dev only: resolve where a local-upload PUT should be written. */
function localPath(bucket, key) {
  const safe = path.normalize(key).replace(/^(\.\.(\/|\\|$))+/, '');
  return path.join(LOCAL_ROOT, bucket === 'raw' ? 'raw' : 'media', safe);
}

async function health() {
  if (!env.features.storage) return 'disabled (local disk)';
  const { HeadBucketCommand } = require('@aws-sdk/client-s3');
  await getS3().send(new HeadBucketCommand({ Bucket: env.storage.mediaBucket }));
  return 'ok';
}

module.exports = {
  createUploadUrl,
  putObject,
  getObjectStream,
  exists,
  listKeys,
  deleteKeys,
  publicUrl,
  signedGetUrl,
  localFileSignature,
  localPath,
  health,
  getS3,
  bucketName,
  LOCAL_ROOT,
};
