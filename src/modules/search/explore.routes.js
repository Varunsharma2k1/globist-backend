const express = require('express');
const { PUBLIC_TRIP, PUBLIC_AGENCY } = require('../trips/trips.service');
const router = express.Router();
const Region = require('../trips/region.model');
const Agency = require('../trips/agency.model');
const Trip = require('../trips/trip.model');
const Reel = require('../reels/reel.model');

// GET /api/explore/home-feed — Aggregated home feed data
router.get('/home-feed', async (req, res, next) => {
  try {
    const [featuredRegions, trendingReels, popularAgencies, trendingTopics] = await Promise.all([
      Region.find({ isFeatured: true }).sort({ spotCount: -1 }).limit(4),
      Reel.find()
        .populate('user', 'name explorerTier avatar')
        .populate('agency', 'name location startingPrice rating imageType')
        .sort({ likes: -1 })
        .limit(6),
      Agency.find({ ...PUBLIC_AGENCY, isVerified: true })
        .populate('region', 'name')
        .sort({ rating: -1 })
        .limit(6),
      // Static trending topics (could be a collection in production)
      Promise.resolve([
        { name: 'Local Hidden Gems', icon: '📍', count: '2.1M active explorers', bgColor: '#E6F1FB' },
        { name: 'Historic Expeditions', icon: '🏛️', count: '1.5M active explorers', bgColor: '#FEF0F0' },
        { name: 'Luxury Stays', icon: '⭐', count: '750K active explorers', bgColor: '#FFF3DC' },
        { name: 'Treks', icon: '🥾', count: '750K active explorers', bgColor: '#EEEDFE' },
      ]),
    ]);

    res.json({
      featuredRegions,
      trendingReels,
      popularAgencies,
      trendingTopics,
    });
  } catch (error) {
    next(error);
  }
});

// GET /api/explore/search — Search agencies, regions, trips
router.get('/search', async (req, res, next) => {
  try {
    const { q, category } = req.query;
    if (!q) {
      return res.json({ regions: [], agencies: [], trips: [] });
    }

    // Escaped and capped: raw user text in a regex can be made to run very slowly.
    const safe = String(q)
      .slice(0, 60)
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const searchRegex = { $regex: safe, $options: 'i' };
    const filter = category ? { categories: { $in: [category] } } : {};

    const [regions, agencies, trips] = await Promise.all([
      Region.find({ name: searchRegex }).limit(5),
      Agency.find({
        ...filter,
        ...PUBLIC_AGENCY,
        $or: [{ name: searchRegex }, { description: searchRegex }, { location: searchRegex }],
      })
        .populate('region', 'name')
        .limit(10),
      Trip.find({ ...PUBLIC_TRIP, $or: [{ name: searchRegex }, { description: searchRegex }] })
        .populate('agency', 'name location')
        .populate('region', 'name')
        .limit(10),
    ]);

    res.json({ regions, agencies, trips });
  } catch (error) {
    next(error);
  }
});

// GET /api/explore/trending-topics
router.get('/trending-topics', async (req, res, next) => {
  try {
    res.json([
      { name: 'Local Hidden Gems', icon: '📍', count: '2.1M active explorers', bgColor: '#E6F1FB' },
      { name: 'Historic Expeditions', icon: '🏛️', count: '1.5M active explorers', bgColor: '#FEF0F0' },
      { name: 'Luxury Stays', icon: '⭐', count: '750K active explorers', bgColor: '#FFF3DC' },
      { name: 'Treks', icon: '🥾', count: '750K active explorers', bgColor: '#EEEDFE' },
    ]);
  } catch (error) {
    next(error);
  }
});

module.exports = router;
