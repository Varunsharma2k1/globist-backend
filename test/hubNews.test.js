// Hub news parser: the model's answer is untrusted. Run: npm test
const { test } = require('node:test');
const assert = require('node:assert');
const { parseNews } = require('../src/modules/regionHub/hubNews/newsParse');

const now = new Date('2026-12-05T06:00:00Z');
const ctx = {
  regionKey: 'himachal-pradesh',
  stateCode: 'HP',
  spotKeys: new Set(['manali', 'spiti-valley']),
  searched: new Set(['https://news.example/snow', 'https://events.example/carnival/', 'http://plain.example/x']),
  now,
};
const item = (extra) => ({
  title: 'Fresh snowfall around Manali',
  meta: 'Manali · 4 Dec',
  body: 'Solang got 20 cm overnight.',
  kind: 'weather',
  place: 'manali',
  date: '2026-12-04',
  sourceUrl: 'https://news.example/snow',
  sourceName: 'Example',
  ...extra,
});
const parse = (obj, prose = '') => parseNews(`${prose}${JSON.stringify(obj)}`, ctx);

test('keeps a valid, sourced item and shapes it', () => {
  const out = parse({ happening: [item()], dontMiss: [] }, 'Here you go: ');
  assert.equal(out.happening.length, 1);
  const [i] = out.happening;
  assert.equal(i.source, 'news');
  assert.equal(i.place, 'manali');
  assert.equal(i.region, 'himachal-pradesh');
  assert.ok(i.endsAt > now, 'news expires in a few days');
});

test('drops items whose source was not in the search results, or is not https', () => {
  const out = parse({
    happening: [
      item({ sourceUrl: 'https://made-up.example/story' }),
      item({ sourceUrl: 'http://plain.example/x' }),
      item({ sourceUrl: 'javascript:alert(1)' }),
    ],
  });
  assert.equal(out.happening.length, 0);
});

test('drops stale news and past or far-off events; matches URL with trailing slash', () => {
  const ev = (date, endDate = null) =>
    item({ kind: 'event', title: `Fest ${date}`, date, endDate, sourceUrl: 'https://events.example/carnival' });
  const out = parse({
    happening: [item({ date: '2026-10-01' })],
    dontMiss: [ev('2026-11-01'), ev('2027-06-01'), ev('2026-12-28', '2027-01-02'), ev('2026-12-01', '2026-12-06')],
  });
  assert.equal(out.happening.length, 0);
  assert.deepEqual(
    out.dontMiss.map((i) => i.reportedAt.toISOString().slice(0, 10)),
    ['2026-12-27', '2026-11-30'] // IST midnight, still running or upcoming
  );
});

test('cleans text, caps lengths and counts, whitelists kind and place', () => {
  const many = Array.from({ length: 6 }, (_, n) =>
    item({ title: `<b>Item ${n}</b>\n${'x'.repeat(200)}`, kind: 'rumour', place: 'goa' })
  );
  const out = parse({ happening: many.map((m) => ({ ...m, kind: 'road' })), dontMiss: [] });
  assert.equal(out.happening.length, 3);
  const [i] = out.happening;
  assert.ok(!/[<>\n]/.test(i.title));
  assert.ok(i.title.length <= 70);
  assert.equal(i.place, '');
  assert.equal(parse({ happening: [item({ kind: 'rumour' })] }).happening.length, 0);
});

test('unreadable answers return null so the old items stay', () => {
  assert.equal(parseNews('I could not find anything.', ctx), null);
  assert.equal(parseNews('{"happening": [', ctx), null);
});

test('spots: sourced, keyed by state, aliases cleaned', () => {
  const out = parse({
    happening: [],
    dontMiss: [],
    spots: [
      {
        name: 'Tirthan Valley',
        reason: 'Quiet trout streams',
        places: ['Tirthan', '<b>gushaini</b>'],
        sourceUrl: 'https://news.example/snow',
      },
      { name: 'Tirthan Valley', reason: 'dupe', places: [], sourceUrl: 'https://news.example/snow' },
      { name: 'Nowhere', reason: 'x', places: [], sourceUrl: 'https://made-up.example' },
    ],
  });
  assert.equal(out.spots.length, 1);
  assert.equal(out.spots[0].key, 'hp-tirthan-valley');
  assert.deepEqual(out.spots[0].places.slice(0, 2), ['tirthan valley', 'tirthan']);
  assert.equal(out.spots[0].region, 'himachal-pradesh');
  assert.equal(out.spots[0].source, 'news');
  assert.ok(!/[<>]/.test(out.spots[0].places.join('')));
});
