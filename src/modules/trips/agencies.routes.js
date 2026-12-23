const express = require('express');
const { PUBLIC_TRIP, PUBLIC_AGENCY, isPublicAgency, ownsAgency } = require('./trips.service');
const router = express.Router();
const Agency = require('./agency.model');
const Trip = require('./trip.model');
const { optionalAuth } = require('../../shared/middleware/auth');

// GET /api/agencies — List all agencies (with optional filters)
router.get('/', optionalAuth, async (req, res, next) => {
  try {
    const { region, category, sort, search, limit } = req.query;
    const filter = { ...PUBLIC_AGENCY };

    if (region) filter.region = region;
    if (category) filter.categories = { $in: [category] };
    if (search) {
      const q = String(search)
        .slice(0, 60)
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { name: { $regex: q, $options: 'i' } },
        { description: { $regex: q, $options: 'i' } },
        { location: { $regex: q, $options: 'i' } },
      ];
    }

    let sortOption = { rating: -1 }; // Default: by rating
    if (sort === 'price_low') sortOption = { startingPrice: 1 };
    if (sort === 'price_high') sortOption = { startingPrice: -1 };
    if (sort === 'reviews') sortOption = { reviewCount: -1 };

    const agencies = await Agency.find(filter)
      .populate('region', 'name')
      .sort(sortOption)
      .limit(parseInt(limit) || 20);

    res.json(agencies);
  } catch (error) {
    next(error);
  }
});

// GET /api/agencies/featured — Get featured/top-rated agencies
router.get('/featured', async (req, res, next) => {
  try {
    const agencies = await Agency.find({ ...PUBLIC_AGENCY, isVerified: true })
      .populate('region', 'name')
      .sort({ rating: -1 })
      .limit(6);
    res.json(agencies);
  } catch (error) {
    next(error);
  }
});

// GET /api/agencies/:id — Get agency detail with trips
router.get('/:id', optionalAuth, async (req, res, next) => {
  try {
    const agency = await Agency.findById(req.params.id).populate('region', 'name');
    const mine = ownsAgency(req.user, agency);
    if (!agency || (!mine && !isPublicAgency(agency))) {
      return res.status(404).json({ message: 'Agency not found' });
    }

    // The owner previews every trip (drafts too); travellers see live ones.
    const trips = await Trip.find({ agency: agency._id, ...(mine ? {} : PUBLIC_TRIP) }).populate('region', 'name');
    // A stays business: its property (photos lead its page's header).
    // Lazy require: the stays module depends on this one.
    const stays = (agency.kinds || []).includes('stays')
      ? await require('../stays/stays.public').forAgency(agency._id, { mine })
      : [];

    res.json({ agency, trips, stays });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
