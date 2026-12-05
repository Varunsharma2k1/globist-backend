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

/** Community slugs for a region key, region-specific ones first. */
const slugsForRegion = (regionKey) =>
  Object.entries(CATALOG)
    .filter(([, c]) => c.regions.includes(regionKey))
    .map(([slug]) => slug);

module.exports = { CATALOG, SLUGS, slugsForRegion };
