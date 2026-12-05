const mongoose = require('mongoose');

const itineraryItemSchema = new mongoose.Schema(
  {
    day: { type: Number, required: true },
    title: { type: String, required: true },
    description: { type: String, default: '' },
    activities: [{ type: String }],
    stay: { type: String, default: '' },
    meals: [{ type: String }],
  },
  { _id: false }
);

// One fixed departure ("batch"): its own dates, seats and booking state.
const departureSchema = new mongoose.Schema(
  {
    start: { type: Date, required: true },
    end: { type: Date, required: true },
    seatsLeft: { type: Number }, // optional; blank = not shown
    status: { type: String, enum: ['open', 'filling_fast', 'sold_out'], default: 'open' },
  },
  { _id: false }
);

const tripSchema = new mongoose.Schema(
  {
    agency: { type: mongoose.Schema.Types.ObjectId, ref: 'Agency', required: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    pricePerPerson: { type: Number, required: true },
    duration: { type: Number, required: true }, // days
    nights: { type: Number }, // "5 Days 4 Nights"; blank = days - 1
    // Strike-through "was" price, shown only when higher than the starting price.
    originalPrice: { type: Number },
    // Per-person price by room sharing, cheapest first; pricePerPerson = the cheapest.
    occupancyPricing: [
      {
        _id: false,
        occupancy: { type: String, enum: ['quad', 'triple', 'double', 'single'] },
        pricePerPerson: { type: Number },
      },
    ],
    gstPercent: { type: Number, enum: [0, 5, 12, 18], default: 0 }, // charged on top of the price
    difficulty: { type: String, enum: ['easy', 'moderate', 'hard'], default: 'moderate' },
    groupSize: {
      min: { type: Number, default: 2 },
      max: { type: Number, default: 15 },
    },
    nextSlot: { type: Date }, // the earliest open departure (kept in sync from departures)
    departures: [departureSchema],
    // Itinerary starts with an overnight "Day 0" journey (e.g. Delhi -> Manali bus).
    dayZero: { type: Boolean, default: false },
    itinerary: [itineraryItemSchema],
    // Trip page details (set by the agency).
    highlights: [{ type: String }],
    inclusions: [{ type: String }],
    exclusions: [{ type: String }],
    startPoint: { type: String, default: '' },
    pickupPoint: { type: String, default: '' }, // exact boarding spot, e.g. "Majnu Ka Tilla"
    endPoint: { type: String, default: '' },
    tags: [{ type: String }], // what's in it: Trekking, Camping, Hotel stay, ...
    packingList: [{ type: String }],
    notes: { type: String, default: '' }, // important notes (weather changes, fitness, ...)
    cancellationPolicy: { type: String, default: '' },
    places: [{ type: String }], // sub-locations for Explore (e.g. "Kaza", "Chandratal")
    // Agency's own photos (carousel on the trip page), first = cover. Max 10.
    photos: [{ type: String }],
    imageType: { type: String, default: 'mountain' },
    // All the landscapes it covers (agency picks several); imageType is the first.
    imageTypes: [{ type: String }],
    activeUsers: { type: Number, default: 0 },
    region: { type: mongoose.Schema.Types.ObjectId, ref: 'Region' },
    isFeatured: { type: Boolean, default: false },
    // Set by the agency in its portal. draft/paused trips are hidden from
    // travellers; trips without a status (seed data) count as live.
    status: { type: String, enum: ['draft', 'live', 'paused'], default: 'live', index: true },
  },
  { timestamps: true }
);
// Region Hub / trip match: trips in a region, or listing one of its places.
tripSchema.index({ region: 1, status: 1 });
tripSchema.index({ places: 1 });

module.exports = mongoose.model('Trip', tripSchema);
