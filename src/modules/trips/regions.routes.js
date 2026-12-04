const express = require('express');
const { PUBLIC_TRIP, PUBLIC_AGENCY } = require('./trips.service');
const router = express.Router();
const Region = require('./region.model');
const Agency = require('./agency.model');
const Trip = require('./trip.model');
const catalog = require('./catalogCache');

// GET /api/regions — List all regions
router.get('/', async (req, res, next) => {
  try {
    res.json(await catalog.cached('regions', () => Region.find().sort({ spotCount: -1 })));
  } catch (error) {
    next(error);
  }
});

// GET /api/regions/featured — Featured regions for home
// Hard-capped to two curated regions (Himachal + Uttarakhand) regardless of
// what the database says, so the home feed stays predictable even if someone
// flips a row's `isFeatured` flag to true.
const FEATURED_REGION_ALLOWLIST = ['himachal', 'uttarakhand'];

router.get('/featured', async (req, res, next) => {
  try {
    const featured = await catalog.cached('featured', async () => {
      const regions = await Region.find({ isFeatured: true }).sort({ spotCount: -1 });
      return regions.filter((r) => {
        const haystack = `${r.name || ''}`.toLowerCase();
        return FEATURED_REGION_ALLOWLIST.some((slug) => haystack.includes(slug));
      });
    });
    res.json(featured);
  } catch (error) {
    next(error);
  }
});

// GET /api/regions/:id — Region detail with agencies and trips
router.get('/:id', async (req, res, next) => {
  try {
    const region = await Region.findById(req.params.id);
    if (!region) {
      return res.status(404).json({ message: 'Region not found' });
    }

    const { category } = req.query;
    const agencyFilter = { region: region._id, ...PUBLIC_AGENCY };

    // Map frontend category names to DB category values
    if (category && category !== 'All') {
      const categoryMap = {
        Treks: 'Treks',
        'Luxury Stays': 'Luxury',
        'City Tours': 'City Tours',
        Adventure: 'Adventure',
      };
      const dbCategory = categoryMap[category] || category;
      agencyFilter.categories = { $in: [dbCategory] };
    }

    const agencies = await Agency.find(agencyFilter).sort({ rating: -1 });

    const trips = await Trip.find({ region: region._id, ...PUBLIC_TRIP })
      .populate('agency', 'name location rating reviewCount isVerified categories imageType')
      .sort({ isFeatured: -1, activeUsers: -1 });

    res.json({ region, agencies, trips });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
