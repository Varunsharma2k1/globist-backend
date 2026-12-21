/**
 * The communities that exist (the app holds their names and covers; see
 * mobile/src/data/communities.js) and the regions each belongs to, by
 * region key. Add a community here and in the app's list together.
 */
const CATALOG = {
  'kedarkantha-club': { regions: ['uttarakhand'] },
  'offbeat-himalaya': { regions: ['himachal-pradesh', 'uttarakhand', 'ladakh'] },
  'solo-trippies': { regions: [] }, // everywhere: not region-specific
  'spiti-riders': { regions: ['himachal-pradesh'] },
  'homestay-hunters': { regions: ['himachal-pradesh', 'uttarakhand'] },
  'monsoon-trails': { regions: ['kerala', 'meghalaya', 'goa'] },
  'frames-himalaya': { regions: ['himachal-pradesh', 'uttarakhand', 'ladakh'] },
};

const SLUGS = new Set(Object.keys(CATALOG));

/**
 * Community rules, shown pinned at the top of every community (GET /:slug/info).
 * Every community has the base rules; add a community's own under EXTRA_RULES.
 */
const BASE_RULES = [
  'Share first-hand information only. No made-up trip reports or conditions.',
  'Be kind. No harassment, hate or personal attacks.',
  'No spam, ads or selling followers. Operators: answer questions, do not cold-sell.',
  'Safety first: never post advice that puts people at risk.',
];
const EXTRA_RULES = {
  'spiti-riders': ['Riding conditions posts must say the date.'],
  'homestay-hunters': ['Recommend stays you have stayed at yourself.'],
};
const rulesFor = (slug) => [...BASE_RULES, ...(EXTRA_RULES[slug] || [])];

/** Community slugs for a region key, region-specific ones first. */
const slugsForRegion = (regionKey) =>
  Object.entries(CATALOG)
    .filter(([, c]) => c.regions.includes(regionKey))
    .map(([slug]) => slug);

module.exports = { CATALOG, SLUGS, slugsForRegion, rulesFor };
