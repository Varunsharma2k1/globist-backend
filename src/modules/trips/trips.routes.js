const express = require('express');
const { PUBLIC_TRIP, PUBLIC_AGENCY, isPublicTrip, isPublicAgency, ownsAgency } = require('./trips.service');
const router = express.Router();
const env = require('../../config/env');
const { platformFeePercent } = require('../booking/pricing');
const Trip = require('./trip.model');
const catalog = require('./catalogCache');
const Agency = require('./agency.model');
const { optionalAuth } = require('../../shared/middleware/auth');

// GET /api/trips — List trips with optional filters
router.get('/', async (req, res, next) => {
  try {
    const { region, category, sort, limit } = req.query;
    const filter = { ...PUBLIC_TRIP };

    if (region) filter.region = region;

    // If category is provided, find agencies in that category first
    if (category) {
      const categoryMap = {
        Treks: 'Treks',
        'Luxury Stays': 'Luxury',
        'City Tours': 'City Tours',
        Adventure: 'Adventure',
      };
      const dbCategory = categoryMap[category] || category;
      const agencyIds = await Agency.find({ ...PUBLIC_AGENCY, categories: { $in: [dbCategory] } }).select('_id');
      filter.agency = { $in: agencyIds.map((a) => a._id) };
    }

    let sortOption = { isFeatured: -1, activeUsers: -1 };
    if (sort === 'price_low') sortOption = { pricePerPerson: 1 };
    if (sort === 'price_high') sortOption = { pricePerPerson: -1 };
    if (sort === 'duration') sortOption = { duration: 1 };

    const max = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
    const query = () =>
      Trip.find(filter)
        .populate('agency', 'name location rating reviewCount isVerified categories imageType startingPrice')
        .populate('region', 'name')
        .sort(sortOption)
        .limit(max);

    // The unfiltered list (what Home / Explore load at launch) is served from
    // Redis; filtered queries go straight to the database.
    const plain = !region && !category;
    res.json(plain ? await catalog.cached(`trips:${sort || 'default'}:${max}`, query) : await query());
  } catch (error) {
    next(error);
  }
});

// GET /api/trips/:id — Get single trip detail
router.get('/:id', optionalAuth, async (req, res, next) => {
  try {
    const trip = await Trip.findById(req.params.id)
      .populate(
        'agency',
        'name description location rating reviewCount isVerified categories imageType startingPrice owner phoneVerified'
      )
      .populate('region', 'name');

    // Drafts, paused trips and unverified agencies are visible only to their owner.
    const mine = ownsAgency(req.user, trip?.agency);
    if (!trip || !trip.agency || (!mine && (!isPublicTrip(trip) || !isPublicAgency(trip.agency)))) {
      return res.status(404).json({ message: 'Trip not found' });
    }

    // Also get other trips from the same agency
    const relatedTrips = await Trip.find({ agency: trip.agency._id, _id: { $ne: trip._id }, ...PUBLIC_TRIP })
      .populate('region', 'name')
      .limit(5);

    // The owner id is only needed for the check above.
    const out = trip.toObject();
    if (out.agency) delete out.agency.owner;
    // WhatsApp mode: the Book button works only once the agency's phone is verified.
    // (The number itself never leaves the server; see booking/requests.service.)
    out.bookingMode = env.booking.mode;
    out.bookingsOpen = env.booking.mode !== 'whatsapp' || Boolean(trip.agency.isVerified && trip.agency.phoneVerified);
    if (out.agency) delete out.agency.phoneVerified;
    out.platformFeePercent = platformFeePercent(); // so the app's price summary matches the server
    res.json({ trip: out, relatedTrips });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
