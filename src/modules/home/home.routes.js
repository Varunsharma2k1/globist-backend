const express = require('express');
const { asyncHandler } = require('../../shared/http');
const { optionalAuth } = require('../../shared/middleware/auth');
const rateLimit = require('../../shared/middleware/rateLimit');
const { getHome } = require('./home.service');

const router = express.Router();
const limit = rateLimit({ name: 'home', max: 120 });

// GET /api/home: one payload for the Home screen. Public; adds your active
// plan when signed in (so it's private: no shared caching of the response).
router.get(
  '/',
  limit,
  optionalAuth,
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', req.user ? 'private, no-store' : 'public, max-age=60');
    res.json(await getHome(req.user));
  })
);

module.exports = router;
