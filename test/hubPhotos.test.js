// Region Hub photos: every "Don't miss" card shows a photo of the right thing.
// Pure checks on the curated content, no database. Run: npm test
const { test } = require('node:test');
const assert = require('node:assert');

const ITEM_PHOTOS = require('../src/modules/regionHub/hubContent/itemPhotos');
const { photoForItem } = require('../src/modules/regionHub/hubContent/photos');

const SOURCES = [
  require('../src/modules/regionHub/hubContent/himachal'),
  require('../src/modules/regionHub/hubContent/uttarakhand'),
  require('../src/modules/regionHub/hubContent/india/north'),
  require('../src/modules/regionHub/hubContent/india/west'),
  require('../src/modules/regionHub/hubContent/india/south'),
  require('../src/modules/regionHub/hubContent/india/east'),
  require('../src/modules/regionHub/hubContent/india/northeast'),
];
const items = SOURCES.flatMap((s) => s.items);
const dontMiss = items.filter((i) => i.section === 'dontMiss');

test('food and stays have a photo of their own, not their spot’s landscape', () => {
  // A spot photo shows the place (a valley, a city): wrong for a dish or a homestay.
  const missing = dontMiss
    .filter((i) => i.kind === 'food' || i.kind === 'stay')
    .filter((i) => !ITEM_PHOTOS[i.slug])
    .map((i) => `${i.slug} (${i.title})`);
  assert.deepStrictEqual(missing, []);
});

// Himachal and Uttarakhand spots whose photos ship inside the app instead
// (the app's regionHub/utils/hubImages.js), so the server sends none for them.
const BUNDLED_IN_APP = new Set([
  'spiti-valley',
  'kasol',
  'bir-billing',
  'manali',
  'jibhi',
  'shimla',
  'kedarkantha',
  'rishikesh',
  'auli',
  'valley-of-flowers',
  'nainital',
]);

test('every Don’t miss item has a photo', () => {
  const missing = dontMiss
    .filter((i) => !photoForItem(i).url && !BUNDLED_IN_APP.has(i.place))
    .map((i) => `${i.slug} (${i.title})`);
  assert.deepStrictEqual(missing, []);
});

test('item photos are https links with a credit, for items that exist', () => {
  const slugs = new Set(items.map((i) => i.slug));
  for (const [slug, [url, credit]] of Object.entries(ITEM_PHOTOS)) {
    assert.ok(slugs.has(slug), `itemPhotos has "${slug}", which is not a hub item`);
    assert.match(url, /^https:\/\//, `${slug}: photo must be an https link`);
    assert.ok(credit && credit.includes('·'), `${slug}: credit should be "Author · Licence"`);
  }
});

test('an item’s own photo wins over its spot’s', () => {
  const item = dontMiss.find((i) => ITEM_PHOTOS[i.slug] && i.place);
  assert.ok(item, 'expected at least one item with both');
  assert.strictEqual(photoForItem(item).url, ITEM_PHOTOS[item.slug][0]);
});
