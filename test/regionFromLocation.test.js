const { test } = require('node:test');
const assert = require('node:assert');
const { matchRegion } = require('../src/modules/agencyPortal/regionFromLocation');

const REGIONS = [
  {
    _id: 'hp',
    name: 'Himachal Pradesh',
    key: 'himachal-pradesh',
    subLocations: ['Manali', 'Kasol', 'Shimla', 'Spiti'],
  },
  { _id: 'uk', name: 'Uttarakhand', key: 'uttarakhand', subLocations: ['Rishikesh', 'Auli', 'Nainital', 'Mussoorie'] },
  { _id: 'goa', name: 'Goa', key: 'goa', subLocations: ['North Goa', 'Panjim'] },
];

test('region from city text: names, places and small typos', () => {
  assert.equal(matchRegion('Mussorie Uttrakhand', REGIONS), 'uk'); // both misspelt
  assert.equal(matchRegion('Manali', REGIONS), 'hp');
  assert.equal(matchRegion('Manali, Himachal Pradesh', REGIONS), 'hp');
  assert.equal(matchRegion('Rishikesh', REGIONS), 'uk');
  assert.equal(matchRegion('Panjim', REGIONS), 'goa');
});

test('region from city text: unknown, empty or ambiguous stays unset', () => {
  assert.equal(matchRegion('Faridabad', REGIONS), null);
  assert.equal(matchRegion('', REGIONS), null);
  assert.equal(matchRegion('Himachal Pradesh and Uttarakhand', REGIONS), null);
  assert.equal(matchRegion('Gao', REGIONS), null); // short words need an exact match
});
