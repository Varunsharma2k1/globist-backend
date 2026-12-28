/**
 * Reels & media (HLD flow B): presigned direct upload -> reel PROCESSING ->
 * transcode worker -> READY.
 *
 *   1. POST /api/media/upload-url { contentType }      -> { uploadUrl, key, headers }
 *   2. PUT  <uploadUrl> (raw bytes, straight to R2; local disk in dev)
 *   3. POST /api/media/reels { key, caption, ... }     -> reel { status: 'processing' }
 *   4. worker transcodes; reel becomes 'ready' with hlsUrl/mediaUrl
 */
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const env = require('../../config/env');
const { auth } = require('../../shared/middleware/auth');
const rateLimit = require('../../shared/middleware/rateLimit');
const { asyncHandler, HttpError } = require('../../shared/http');
const storage = require('../../infra/storage');
const Reel = require('../reels/reel.model');
const { queueTranscode } = require('./transcode.job');
const { resolveAffiliation, afterTagged, releaseSlot, releaseStaySlot } = require('../reels/reels.service');
const places = require('../places/places.service');

const router = express.Router();
const ALLOWED = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'image/jpeg': 'jpg', 'image/png': 'png' };
const MAX_BYTES = 200 * 1024 * 1024;

router.post(
  '/upload-url',
  auth,
  rateLimit({ name: 'upload', max: 30 }),
  asyncHandler(async (req, res) => {
    if (req.user.role === 'agency') throw new HttpError(403, 'Agency accounts can’t post tapes', 'AGENCY_CANT_POST');
    const contentType = req.body?.contentType;
    const ext = ALLOWED[contentType];
    if (!ext) throw new HttpError(400, `contentType must be one of ${Object.keys(ALLOWED).join(', ')}`);
    const key = `reels/${req.user._id}/${crypto.randomBytes(12).toString('hex')}.${ext}`;
    res.json(await storage.createUploadUrl({ key, contentType, bucket: 'raw' }));
  })
);

const PHOTO_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/**
 * A presigned PUT for one photo in the PUBLIC media bucket (served by the
 * CDN), under `<folder>/<userId>/<random>.<ext>`. The size is signed into the
 * URL, so R2 refuses a bigger file. The photo never passes through this API.
 * Returns { uploadUrl, method, headers, key, publicUrl }.
 */
async function photoUploadTarget(req, folder, maxBytes, { bucket = 'media' } = {}) {
  const { contentType } = req.body || {};
  const size = Number(req.body?.size);
  const ext = PHOTO_TYPES[contentType];
  if (!ext) throw new HttpError(400, 'Photo must be JPEG, PNG or WebP');
  if (!Number.isInteger(size) || size <= 0) throw new HttpError(400, 'size (bytes) is required');
  if (size > maxBytes) throw new HttpError(413, `Photo is too large (max ${maxBytes / 1024 / 1024} MB)`);
  const key = `${folder}/${req.user._id}/${crypto.randomBytes(12).toString('hex')}.${ext}`;
  const target = await storage.createUploadUrl({
    key,
    contentType,
    bucket,
    contentLength: size,
    cacheControl: bucket === 'media' ? 'public, max-age=31536000, immutable' : 'private, max-age=86400', // a key never changes
  });
  // A private file has no public URL: the app sends the key with the message.
  return bucket === 'media' ? { ...target, publicUrl: storage.publicUrl(key) } : target;
}

// POST /api/media/avatar-upload-url { contentType, size } -> the profile photo
router.post(
  '/avatar-upload-url',
  auth,
  rateLimit({ name: 'avatar-upload', max: 10 }),
  asyncHandler(async (req, res) => {
    res.json(await photoUploadTarget(req, 'avatars', 5 * 1024 * 1024));
  })
);

// POST /api/media/trip-photo-upload-url { contentType, size } -> a photo on
// one of the agency's trips. The trip form only accepts URLs under its key.
router.post(
  '/trip-photo-upload-url',
  auth,
  rateLimit({ name: 'trip-photo-upload', max: 40 }),
  asyncHandler(async (req, res) => {
    if (req.user.role !== 'agency') throw new HttpError(403, 'Only agency accounts can add trip photos');
    res.json(await photoUploadTarget(req, 'trips', 8 * 1024 * 1024));
  })
);

// POST /api/media/post-photo-upload-url { contentType, size } -> a photo for a
// community post (up to 4 per post). A new post only accepts URLs under this
// account's key that were really uploaded (see communities.photos.js).
router.post(
  '/post-photo-upload-url',
  auth,
  rateLimit({ name: 'post-photo-upload', max: 40 }),
  asyncHandler(async (req, res) => {
    res.json(await photoUploadTarget(req, 'posts', 8 * 1024 * 1024));
  })
);

// POST /api/media/chat-photo-upload-url { contentType, size } -> a photo for a
// chat. PRIVATE bucket (never on the public CDN); the message carries the key
// and everyone in the chat gets an expiring signed link (see chat.service).
router.post(
  '/chat-photo-upload-url',
  auth,
  rateLimit({ name: 'chat-photo-upload', max: 60 }),
  asyncHandler(async (req, res) => {
    res.json(await photoUploadTarget(req, 'chat', 10 * 1024 * 1024, { bucket: 'raw' }));
  })
);

// POST /api/media/payment-proof-upload-url { contentType, size } -> the
// traveller's "I've paid" screenshot. PRIVATE bucket; only the booker and that
// agency ever get a signed link (booking/requests.review.js).
router.post(
  '/payment-proof-upload-url',
  auth,
  rateLimit({ name: 'payproof-upload', max: 20 }),
  asyncHandler(async (req, res) => {
    res.json(await photoUploadTarget(req, 'payproof', 8 * 1024 * 1024, { bucket: 'raw' }));
  })
);

// Dev-only: opens a private file through a signed, expiring link (the local
// stand-in for an R2 presigned GET; disabled once R2 is configured).
router.get(
  '/local-file/:bucket/*',
  asyncHandler(async (req, res) => {
    if (env.features.storage) throw new HttpError(404, 'Not found');
    const bucket = req.params.bucket === 'raw' ? 'raw' : 'media';
    const key = decodeURIComponent(req.params[0]);
    const exp = Number(req.query.exp);
    const sig = String(req.query.sig || '');
    const expected = storage.localFileSignature(bucket, key, exp);
    const valid =
      Number.isInteger(exp) &&
      exp > Date.now() / 1000 &&
      sig.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
    if (!valid) throw new HttpError(403, 'Link expired');
    const file = storage.localPath(bucket, key);
    if (!fs.existsSync(file)) throw new HttpError(404, 'Not found');
    res.set('Cache-Control', 'private, max-age=86400');
    res.sendFile(file);
  })
);

// Dev-only stand-in for the R2 presigned PUT (disabled once R2 is configured).
router.put(
  '/local-upload/:bucket/*',
  asyncHandler(async (req, res) => {
    if (env.features.storage || env.isProd) throw new HttpError(404, 'Not found');
    const key = decodeURIComponent(req.params[0]);
    if (!/^(reels|avatars|trips|posts|chat|payproof)\/[a-f0-9]{24}\/[a-f0-9]{24}\.\w+$/.test(key))
      throw new HttpError(400, 'Bad key');
    if (Number(req.headers['content-length'] || 0) > MAX_BYTES) throw new HttpError(413, 'File too large');
    const file = storage.localPath(req.params.bucket, key);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await pipeline(req, fs.createWriteStream(file));
    res.status(200).json({ key });
  })
);

// POST /api/media/reels { key, caption, … } -> the new reel, status 'processing'.
//
// Safe to retry: one upload makes at most one tape. If the app's request
// timed out after the server had saved the tape (bad signal), the app sends
// the same key again and gets the SAME tape back (200) instead of a
// duplicate post and a second transcode. A unique index on rawKey makes this
// hold even when two copies of the request arrive at the same moment.
router.post(
  '/reels',
  auth,
  rateLimit({ name: 'post-reel', max: 20 }),
  asyncHandler(async (req, res) => {
    // agencyId / isAffiliate from the client are ignored: tagging comes only from a verified booking.
    const { key, caption, tags, location, bookingId, stayBookingId, imageType, musicTitle, muted } = req.body || {};
    if (typeof key !== 'string' || !key.startsWith(`reels/${req.user._id}/`))
      throw new HttpError(400, 'Invalid upload key');

    const already = await Reel.findOne({ rawKey: key, user: req.user._id });
    if (already) return res.status(200).json(already);

    if (!(await storage.exists({ key, bucket: 'raw' })))
      throw new HttpError(400, 'Upload not found — PUT the file first');
    const affiliation = await resolveAffiliation(req.user, bookingId, stayBookingId);

    let reel;
    try {
      reel = await Reel.create({
        user: req.user._id,
        ...affiliation,
        caption: typeof caption === 'string' ? caption.slice(0, 2200) : '',
        tags: Array.isArray(tags) ? tags.filter((t) => typeof t === 'string').slice(0, 30) : [],
        location: typeof location === 'string' ? location.slice(0, 200) : '',
        imageType: imageType || 'mountain',
        musicTitle: musicTitle || '',
        muted: muted === true, // "Sound off" on Post Tape: the transcoder removes the audio
        creatorHandle: `@${req.user.name.toLowerCase().replace(/\s+/g, '_')}`,
        creatorTier: req.user.explorerTier || 'bronze',
        status: 'processing',
        rawKey: key,
      });
    } catch (err) {
      // Two copies of the same retry raced each other: the other one won. Return its tape.
      if (err.code !== 11000) {
        if (affiliation.booking) await releaseSlot(affiliation.booking, req.user._id); // slot back
        if (affiliation.stayBooking) await releaseStaySlot(affiliation.stayBooking);
        throw err;
      }
      return res.status(200).json(await Reel.findOne({ rawKey: key, user: req.user._id }));
    }
    places.warm(reel.location); // map pin for this location (background)
    await afterTagged(reel); // tagged to a trip: slot noted + pending points
    await queueTranscode(reel);
    res.status(201).json(reel);
  })
);

// GET /api/media/reels/:id/status — app polls until 'ready'
router.get(
  '/reels/:id/status',
  auth,
  asyncHandler(async (req, res) => {
    const reel = await Reel.findOne({ _id: req.params.id, user: req.user._id }).select(
      'status mediaUrl hlsUrl thumbnailUrl'
    );
    if (!reel) throw new HttpError(404, 'Tape not found');
    res.json(reel);
  })
);

module.exports = router;
