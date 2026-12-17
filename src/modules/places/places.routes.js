const express = require('express');
const { asyncHandler } = require('../../shared/http');
const rateLimit = require('../../shared/middleware/rateLimit');
const places = require('./places.service');
const { suggest } = require('./suggest.service');

const router = express.Router();

// GET /api/places -> live map pins: [{ id, name, state, lat, lng, count }]
router.get(
  '/',
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'public, max-age=30');
    res.json(await places.livePlaces());
  })
);

// GET /api/places/suggest?q=man -> location suggestions while typing on Post Tape:
//   { suggestions: [{ label, name, subtitle, tapes }] }
// Empty q gives the most-tagged places (shown when the box is first tapped).
// The app asks on almost every keystroke (debounced), hence the higher limit.
router.get(
  '/suggest',
  rateLimit({ name: 'places-suggest', max: 120 }),
  asyncHandler(async (req, res) => {
    const q = String(req.query.q || '').slice(0, 100);
    res.set('Cache-Control', 'public, max-age=30');
    res.json({ suggestions: await suggest(q) });
  })
);

module.exports = router;
