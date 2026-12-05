/**
 * Curated Region Hub content for Himachal Pradesh. Editorial, not demo data:
 * upserted at startup by `slug`/`key` (see hubContent/index.js). Happening now / Don't miss
 * here are seasonal (they show by month); live news from the hub news job
 * replaces them when it has items.
 */
const R = 'himachal-pradesh';

const seasons = [
  { slug: 'hp-snow', region: R, months: [12, 1, 2], icon: '❄️', label: 'Snow season · Best till March' },
  { slug: 'hp-spring', region: R, months: [3, 4, 5], icon: '🌸', label: 'Apple blossom · Mild days' },
  { slug: 'hp-monsoon', region: R, months: [6, 7, 8, 9], icon: '🏔️', label: 'Spiti & Lahaul are open' },
  { slug: 'hp-autumn', region: R, months: [10, 11], icon: '🍂', label: 'Clear skies · Autumn colours' },
];

const spots = [
  {
    key: 'spiti-valley',
    region: R,
    name: 'Spiti Valley',
    places: ['spiti', 'kaza', 'chandratal', 'key monastery', 'langza', 'tabo'],
    blurb: 'High-altitude desert, monasteries and the clearest night skies in India.',
    rank: 1,
  },
  {
    key: 'kasol',
    region: R,
    name: 'Kasol',
    places: ['kasol', 'parvati valley', 'tosh', 'kheerganga', 'malana'],
    blurb: 'Riverside cafés and the trailhead for Kheerganga.',
    rank: 2,
  },
  {
    key: 'bir-billing',
    region: R,
    name: 'Bir Billing',
    places: ['bir', 'billing', 'bir billing'],
    blurb: 'Paragliding capital of India.',
    rank: 3,
  },
  {
    key: 'manali',
    region: R,
    name: 'Manali',
    places: ['manali', 'old manali', 'solang', 'solang valley', 'sethan', 'hampta'],
    blurb: 'Snow, cafés and the gateway to Lahaul.',
    rank: 4,
  },
  {
    key: 'jibhi',
    region: R,
    name: 'Jibhi',
    places: ['jibhi', 'tirthan', 'tirthan valley', 'jalori'],
    blurb: 'Quiet pine forests and wooden homestays.',
    rank: 5,
  },
  {
    key: 'shimla',
    region: R,
    name: 'Shimla',
    places: ['shimla', 'kufri', 'narkanda', 'mashobra'],
    blurb: 'Colonial hill town with year-round access.',
    rank: 6,
  },
];

const items = [
  // Happening now
  {
    slug: 'hp-snow-solang',
    section: 'happening',
    kind: 'weather',
    title: 'Fresh snowfall around Manali',
    meta: 'Solang slopes usually open · cold nights',
    body: 'Winter snow typically turns Solang and Sethan white from late December. Carry layers; nights drop well below zero.',
    place: 'manali',
    months: [12, 1, 2],
    priority: 10,
  },
  {
    slug: 'hp-shimla-carnival',
    section: 'happening',
    kind: 'event',
    title: 'Shimla Winter Carnival',
    meta: 'Late Dec – early Jan · The Ridge',
    body: 'Folk performances, food stalls and music on the Ridge around the new year.',
    place: 'shimla',
    months: [12, 1],
    priority: 8,
  },
  {
    slug: 'hp-kunzum-closed',
    section: 'happening',
    kind: 'road',
    title: 'Kunzum Pass closed for winter',
    meta: 'Reach Spiti via Shimla–Kinnaur instead',
    body: 'Kunzum (Manali–Kaza) usually stays snowbound from November to May. The lower Kinnaur route stays open most of winter.',
    place: 'spiti-valley',
    months: [11, 12, 1, 2, 3, 4, 5],
    priority: 9,
  },
  {
    slug: 'hp-losar',
    section: 'happening',
    kind: 'event',
    title: 'Losar in Spiti',
    meta: 'Tibetan new year · monastery celebrations',
    place: 'spiti-valley',
    months: [2],
    priority: 7,
  },
  {
    slug: 'hp-spiti-open',
    section: 'happening',
    kind: 'road',
    title: 'Manali–Kaza road open',
    meta: 'Full Spiti circuit is possible',
    place: 'spiti-valley',
    months: [6, 7, 8, 9, 10],
    priority: 9,
  },
  {
    slug: 'hp-kullu-dussehra',
    section: 'happening',
    kind: 'event',
    title: 'Kullu Dussehra',
    meta: 'Week-long fair in Dhalpur',
    months: [10],
    priority: 8,
  },
  {
    slug: 'hp-apple-harvest',
    section: 'happening',
    kind: 'event',
    title: 'Apple harvest season',
    meta: 'Orchards around Thanedar & Kotgarh',
    months: [8, 9],
    priority: 6,
  },
  // Don't miss
  {
    slug: 'hp-jibhi-waterfall',
    section: 'dontMiss',
    kind: 'gem',
    title: 'Jibhi waterfall',
    meta: 'A short forest walk most tourists skip',
    body: 'A ten-minute walk from Jibhi village through deodar forest. Go early for an empty pool.',
    place: 'jibhi',
    priority: 10,
  },
  {
    slug: 'hp-siddu',
    section: 'dontMiss',
    kind: 'food',
    title: 'Siddu at Kullu market',
    meta: 'Steamed bread with ghee, best at breakfast',
    body: 'Himachal’s comfort food: a steamed wheat bun stuffed with walnut or poppy-seed paste, eaten with ghee.',
    priority: 9,
  },
  {
    slug: 'hp-kaza-stars',
    section: 'dontMiss',
    kind: 'experience',
    title: 'Stargazing in Kaza',
    meta: 'One of India’s darkest skies',
    body: 'Spiti’s altitude and dry air make the Milky Way visible to the naked eye on moonless nights.',
    place: 'spiti-valley',
    priority: 8,
  },
  {
    slug: 'hp-orchard-stay',
    section: 'dontMiss',
    kind: 'stay',
    title: 'Apple-orchard homestay',
    meta: 'Sleep among orchards near Thanedar',
    body: 'Family homestays in the orchards above Narkanda. Best in late summer when the apples are ripe.',
    place: 'shimla',
    priority: 7,
  },
];

module.exports = { seasons, spots, items: items.map((i) => ({ ...i, region: R })) };
