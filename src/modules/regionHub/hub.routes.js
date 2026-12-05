/**
 * Region Hub API, mounted at /api/regions ahead of the regions router (its
 * paths all have a second segment, so GET /api/regions/:id is untouched;
 * /directory is the one single-segment path and is not a valid region id).
 * Public, read-only and cached; rate-limited per user or IP so a scraper
 * can't force cache misses at will.
 */
const express = require('express');
const rateLimit = require('../../shared/middleware/rateLimit');
const { asyncHandler } = require('../../shared/http');
const hub = require('./hub.service');
const sections = require('./hub.sections');
const { getDirectory } = require('./hub.directory');

const router = express.Router();
const limit = rateLimit({ name: 'region-hub', max: 120 });
const publicCache = (res) => res.set('Cache-Control', 'public, max-age=60');

// GET /api/regions/directory: every state/UT for Explore (live flag, tape counts)
router.get(
  '/directory',
  limit,
  asyncHandler(async (req, res) => {
    publicCache(res);
    res.json(await getDirectory());
  })
);

// GET /api/regions/:id/hub (id = Mongo id or key, e.g. "himachal-pradesh")
router.get(
  '/:id/hub',
  limit,
  asyncHandler(async (req, res) => {
    publicCache(res);
    res.json(await hub.getHub(req.params.id));
  })
);

// GET /api/regions/:id/sections/:section?limit&offset|before
router.get(
  '/:id/sections/:section',
  limit,
  asyncHandler(async (req, res) => {
    publicCache(res);
    res.json(await sections.getSection(req.params.id, req.params.section, req.query));
  })
);

// GET /api/regions/:id/spots/:spotKey
router.get(
  '/:id/spots/:spotKey',
  limit,
  asyncHandler(async (req, res) => {
    publicCache(res);
    res.json(await sections.getSpot(req.params.id, req.params.spotKey));
  })
);

module.exports = router;
