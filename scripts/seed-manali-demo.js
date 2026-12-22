/**
 * Demo trips around Manali, to try a community's "Join my trip" → "Or find
 * another trip" search (type "Manali" in the place box).
 *
 *   node scripts/seed-manali-demo.js                   # add / refresh them
 *   node scripts/seed-manali-demo.js --itinerary-only  # only update the day-by-day plans
 *   node scripts/seed-manali-demo.js --remove          # take them all away again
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
    itinerary: [
      {
        day: 1,
        title: 'Arrive in Manali',
        description: 'Check in by noon. Evening walk on Mall Road and dinner together.',
        stay: 'Hotel, Manali',
        meals: ['dinner'],
      },
      {
        day: 2,
        title: 'Solang Valley snow day',
        description: 'Drive to Solang Valley for snow play, with an optional ropeway ride or ski lesson.',
        stay: 'Hotel, Manali',
        meals: ['breakfast', 'dinner'],
      },
      {
        day: 3,
        title: 'Hadimba temple and Old Manali',
        description: 'Hadimba temple in the cedar forest, Vashisht hot springs, then cafes in Old Manali.',
        stay: 'Hotel, Manali',
        meals: ['breakfast', 'dinner'],
      },
      {
        day: 4,
        title: 'Departure',
        description: 'Breakfast and check out. Trip ends at the hotel.',
        meals: ['breakfast'],
      },
    ],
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
    itinerary: [
      {
        day: 1,
        title: 'Manali to Jobra, trek to Chika',
        description:
          'Morning drive up the Hamta road to Jobra, then an easy 2–3 km walk through pine and maple forest to camp at Chika (3,100 m).',
        stay: 'Tents, Chika',
        meals: ['lunch', 'dinner'],
      },
      {
        day: 2,
        title: 'Chika to Balu ka Ghera',
        description:
          'About 9 km along the river through open meadows, with a few stream crossings. Camp below the pass (3,600 m).',
        stay: 'Tents, Balu ka Ghera',
        meals: ['breakfast', 'lunch', 'dinner'],
      },
      {
        day: 3,
        title: 'Cross Hampta Pass to Shea Goru',
        description:
          'The longest day: an early start, a steep climb to Hampta Pass (4,270 m), then down into the bare Lahaul side to camp at Shea Goru.',
        stay: 'Tents, Shea Goru',
        meals: ['breakfast', 'lunch', 'dinner'],
      },
      {
        day: 4,
        title: 'Shea Goru to Chhatru',
        description: 'About 8 km downhill along the valley to Chhatru on the Chandra river.',
        stay: 'Tents, Chhatru',
        meals: ['breakfast', 'lunch', 'dinner'],
      },
      {
        day: 5,
        title: 'Chandratal, then back to Manali',
        description:
          'Drive to Chandratal lake for the morning (road permitting), then back to Manali through the Atal Tunnel by evening.',
        meals: ['breakfast', 'lunch'],
      },
    ],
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
    itinerary: [
      {
        day: 1,
        title: 'Arrive in Manali',
        description: 'Check in to the hostel, then an evening walk around Old Manali.',
        stay: 'Hostel, Old Manali',
        meals: ['dinner'],
      },
      {
        day: 2,
        title: 'Jogini Falls and Vashisht',
        description: 'Short hike to Jogini Falls, a dip in the Vashisht hot springs and Hadimba temple.',
        stay: 'Hostel, Old Manali',
        meals: ['breakfast', 'dinner'],
      },
      {
        day: 3,
        title: 'Manali to Kasol, night by the river',
        description: 'Drive down to the Parvati valley (about 4 hours). Evening bonfire at a riverside camp.',
        stay: 'Riverside camp, Kasol',
        meals: ['breakfast', 'dinner'],
      },
      {
        day: 4,
        title: 'Chalal and Manikaran',
        description: 'Walk along the river to Chalal village, then the hot springs and gurudwara at Manikaran.',
        stay: 'Guesthouse, Kasol',
        meals: ['breakfast', 'dinner'],
      },
      {
        day: 5,
        title: 'Hike to Tosh',
        description: 'Drive to Barshaini and hike up to Tosh village for valley views.',
        stay: 'Homestay, Tosh',
        meals: ['breakfast', 'dinner'],
      },
      {
        day: 6,
        title: 'Departure',
        description: 'Walk down to Barshaini after breakfast. Drop at Bhuntar by afternoon.',
        meals: ['breakfast'],
      },
    ],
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

/**
 * Writes only each trip's day-by-day plan. Departure dates are left as they
 * are, so bookings already made on them still match a batch.
 */
async function updateItineraries() {
  const agency = await Agency.findOne({ name: AGENCY }, '_id').lean();
  if (!agency) return console.log(`No "${AGENCY}" yet: run the script without flags first.`);
  for (const t of TRIPS) {
    const { matchedCount } = await Trip.updateOne(
      { agency: agency._id, name: t.name },
      { $set: { itinerary: t.itinerary } },
      { runValidators: true }
    );
    console.log(`${matchedCount ? '✓' : 'skip (not found)'} ${t.name}: ${t.itinerary.length} days`);
  }
}

(async () => {
  await connectDB();
  const flags = process.argv;
  const run = flags.includes('--remove') ? remove : flags.includes('--itinerary-only') ? updateItineraries : seed;
  try {
    await run();
  } finally {
    await mongoose.disconnect();
  }
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
