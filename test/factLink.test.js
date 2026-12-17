// Shared "Did you know?" links: GET /api/facts/item/:key and the /f/:key page. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const { Fact } = require('../src/modules/daily/daily.models');

let server;
let base;
before(async () => {
  await connectDB();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
  await Fact.create([
    {
      key: 'baijnath-temple',
      category: 'History',
      hook: 'A 13th-century temple',
      title: 'Baijnath <b>temple</b>',
      place: 'Baijnath',
      where: 'Himachal Pradesh',
      regionKey: 'himachal-pradesh',
      story: ['Built in 1204.'],
    },
    {
      key: 'hidden-one',
      category: 'Nature',
      hook: 'Hidden',
      title: 'Hidden',
      place: 'X',
      where: 'Y',
      regionKey: 'y',
      active: false,
    },
  ]);
});
after(async () => {
  server.close();
  await disconnectDB();
});

test('fact by key: live facts only, bad keys 404', async () => {
  const ok = await fetch(`${base}/api/facts/item/baijnath-temple`).then((r) => r.json());
  assert.strictEqual(ok.fact.id, 'baijnath-temple');
  assert.strictEqual(ok.fact.place, 'Baijnath');
  assert.strictEqual((await fetch(`${base}/api/facts/item/hidden-one`)).status, 404);
  assert.strictEqual((await fetch(`${base}/api/facts/item/nope`)).status, 404);
  assert.strictEqual((await fetch(`${base}/api/facts/item/${encodeURIComponent('<x>')}`)).status, 404);
});

test('/f/:key page: escaped fact, app link, locked-down headers', async () => {
  const res = await fetch(`${base}/f/baijnath-temple`);
  const html = await res.text();
  assert.strictEqual(res.status, 200);
  assert.match(html, /Baijnath &lt;b&gt;temple&lt;\/b&gt;/);
  assert.ok(!html.includes('<b>temple'));
  assert.match(html, /triptape:\/\/facts\/baijnath-temple/);
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
  assert.strictEqual((await fetch(`${base}/f/hidden-one`)).status, 404);
});
