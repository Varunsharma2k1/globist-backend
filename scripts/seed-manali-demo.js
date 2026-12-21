/**
 * Demo trips around Manali, to try a community's "Join my trip" → "Or find
 * another trip" search (type "Manali" in the place box).
 *
 *   node scripts/seed-manali-demo.js            # add / refresh them
 *   node scripts/seed-manali-demo.js --remove   # take them all away again
 *
 * Adds one agency, "Demo Manali Adventures", with 3 trips. Their dates are
 * counted from today (1 to 7 weeks ahead), so running it again later
 * refreshes them. Running it twice never makes copies: everything is found
 * by its name.
 */
const mongoose = require('mongoose');
const { connectDB } = require('../src/infra/mongo');
const Agency = require('../src/modules/trips/agency.model');
const Trip = require('../src/modules/trips/trip.model');
const Region = require('../src/modules/trips/region.model');

const AGENCY = 'Demo Manali Adventures';
const DAY_MS = 24 * 60 * 60 * 1000;

/** Midnight UTC, `days` from today: how departure days are stored. */
function dayFromNow(days) {
  const d = new Date(Date.now() + days * DAY_MS);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** Departure batches `duration` days long, starting on each of `starts` (days from today). */
const batches = (starts, duration, seatsLeft = 12) =>
  starts.map((s) => ({
    start: dayFromNow(s),
    end: dayFromNow(s + duration - 1),
    seatsLeft,
    status: 'open',
  }));

const TRIPS = [
  {
    name: 'Manali Snow Escape',
    description: 'Solang Valley snow day, Old Manali cafes and Hadimba temple. Easy pace.',
    duration: 4,
    pricePerPerson: 8999,
    difficulty: 'easy',
    places: ['Manali', 'Solang Valley', 'Old Manali'],
    imageType: 'mountain',
    departures: batches([7, 14, 21, 35], 4),
  },
  {
    name: 'Hampta Pass Trek from Manali',
    description: 'Cross from the green Kullu side to the bare Lahaul side. Chandratal on the last day.',
    duration: 5,
    pricePerPerson: 12499,
    difficulty: 'moderate',
    places: ['Manali', 'Hampta Pass', 'Chandratal'],
    imageType: 'mountain',
    departures: batches([10, 24, 38], 5, 8),
  },
  {
    name: 'Manali to Kasol Backpacking',
    description: 'Manali, Kasol and the Parvati valley villages, with a night by the river.',
    duration: 6,
    pricePerPerson: 10999,
    difficulty: 'easy',
    places: ['Manali', 'Kasol', 'Tosh'],
    imageType: 'mountain',
    departures: batches([12, 26, 49], 6),
  },
];

async function remove() {
  const agency = await Agency.findOne({ name: AGENCY }, '_id').lean();
  if (!agency) return console.log('Nothing to remove.');
  const { deletedCount } = await Trip.deleteMany({ agency: agency._id });
  await Agency.deleteOne({ _id: agency._id });
  console.log(`Removed "${AGENCY}" and its ${deletedCount} trips.`);
}

async function seed() {
  const region = await Region.findOne({ key: 'himachal-pradesh' }, '_id').lean();
  if (!region) throw new Error('No Himachal Pradesh region: seed the database first (npm run seed).');

  // No owner + verified: shown to travellers like the other listed agencies.
  const agency = await Agency.findOneAndUpdate(
    { name: AGENCY },
    {
      $set: {
        name: AGENCY,
        description: 'Demo agency for testing. Remove with: node scripts/seed-manali-demo.js --remove',
        location: 'Manali, Himachal Pradesh',
        isVerified: true,
        categories: ['Treks', 'Adventure'],
        imageType: 'mountain',
      },
    },
    { upsert: true, new: true }
  );

  for (const t of TRIPS) {
    const nextSlot = t.departures[0].start;
    await Trip.findOneAndUpdate(
      { agency: agency._id, name: t.name },
      { $set: { ...t, agency: agency._id, region: region._id, nextSlot, status: 'live' } },
      { upsert: true, new: true, runValidators: true }
    );
    const dates = t.departures.map((b) => b.start.toISOString().slice(0, 10)).join(', ');
    console.log(`✓ ${t.name}: ${dates}`);
  }
  console.log(`\n"${AGENCY}" is ready. In a community: New post → Join my trip → type "Manali".`);
}

(async () => {
  await connectDB();
  try {
    await (process.argv.includes('--remove') ? remove() : seed());
  } finally {
    await mongoose.disconnect();
  }
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
