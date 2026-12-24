// The website's partner form. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.PARTNER_INBOX = 'team@t.dev';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const PartnerEnquiry = require('../src/modules/partners/partnerEnquiry.model');
const mailer = require('../src/integrations/email');

const sent = [];
mailer.sendEmail = async (mail) => {
  sent.push(mail);
  throw new Error('mail is down');
};

let server;
let url;
before(async () => {
  await connectDB();
  await PartnerEnquiry.syncIndexes();
  server = app.listen(0);
  url = `http://localhost:${server.address().port}/api/partners/enquiries`;
});
after(async () => {
  server.close();
  await disconnectDB();
});

let ip = 0;
const post = (body, from = `10.0.0.${ip++}`) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': from },
    body: JSON.stringify(body),
  });

test('saves an enquiry and emails the team, even when mail is down', async () => {
  const res = await post({ name: '  Peak  Stays ', email: ' Hello@Peak.dev ', phone: '+91 98765-43210' });
  assert.equal(res.status, 201);
  assert.equal(PartnerEnquiry.collection.name, 'website_enquiries');
  const [saved] = await PartnerEnquiry.find().lean();
  assert.equal(saved.name, 'Peak Stays');
  assert.equal(saved.email, 'hello@peak.dev');
  assert.equal(saved.phone, '+919876543210');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'team@t.dev');
  assert.match(sent[0].text, /Peak Stays\nhello@peak\.dev\n\+919876543210/);
});

test('the same email again changes nothing and sends nothing', async () => {
  const res = await post({ name: 'Someone Else', email: 'hello@peak.dev', phone: '9000000000' });
  assert.equal(res.status, 201);
  assert.deepEqual(
    (await PartnerEnquiry.find().lean()).map((e) => e.name),
    ['Peak Stays']
  );
  assert.equal(sent.length, 1);
});

test('rejects bad input', async () => {
  const good = { name: 'A', email: 'a@b.dev', phone: '9876543210' };
  const bad = [
    { name: '' },
    { name: 'x'.repeat(81) },
    { name: { $gt: '' } },
    { email: undefined },
    { email: 'nope' },
    { email: { $gt: '' } },
    { phone: undefined },
    { phone: '12345' },
    { phone: 'call me maybe' },
    { phone: 9876543210 },
  ];
  for (const change of bad) {
    assert.equal((await post({ ...good, ...change })).status, 400, JSON.stringify(change));
  }
  assert.equal(await PartnerEnquiry.countDocuments(), 1);
});

test('limits how often one visitor can send', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await post({}, '10.9.9.9')).status, 400);
  assert.equal((await post({}, '10.9.9.9')).status, 429);
});
