// The 6 AM AI job, with Claude stubbed out. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.ANTHROPIC_API_KEY = 'test-key'; // turns the job on; the client is stubbed below

const newsClient = require('../src/modules/regionHub/hubNews/newsClient');
let calls = 0;
let answer = null;
let lastPrompt = '';
newsClient.askClaude = async ({ prompt, system }) => {
  calls += 1;
  lastPrompt = `${system}\n${prompt}`;
  assert.match(prompt, /Do not repeat these recent facts/);
  return { text: JSON.stringify(answer), urls: new Set(['https://src.example/a']), usage: {} };
};

const { connectDB, disconnectDB } = require('../src/infra/mongo');
const { ensureDailyContent } = require('../src/modules/daily/daily.content');
const job = require('../src/modules/daily/ai/dailyJob');
const service = require('../src/modules/daily/daily.service');
const { contentDay } = require('../src/modules/daily/day');

before(async () => {
  await connectDB();
  await ensureDailyContent();
});
after(disconnectDB);

const fact = (place) => ({
  category: 'Season',
  hook: `${place} in December`,
  title: `${place} gets its first snow`,
  place,
  regionKey: 'himachal-pradesh',
  imageKey: 'manali',
  story: ['one', 'two', 'three'],
  quick: [{ label: 'Best time', value: 'Dec' }],
  sourceUrl: 'https://src.example/a',
});

test('writes five facts for today, once', async () => {
  answer = { facts: ['Manali', 'Sethan', 'Jibhi', 'Narkanda', 'Kufri'].map(fact) };
  assert.equal(await job.ensureToday(), 'generated');
  assert.equal(calls, 1);
  assert.equal(await job.ensureToday(), 'done');
  assert.equal(calls, 1, 'no second call the same day');

  const { facts } = await service.todaysFacts();
  assert.deepEqual(
    facts.map((f) => f.place),
    ['Manali', 'Sethan', 'Jibhi', 'Narkanda', 'Kufri']
  );
  assert.equal((await service.todaysFacts()).day, contentDay());
  assert.doesNotMatch(lastPrompt, /question/i, 'the prompt no longer asks for a question');
});

test('force regenerates; a bad answer keeps the rotation and retries later', async () => {
  answer = { facts: ['Chitkul', 'Rakchham', 'Sangla'].map(fact) };
  assert.equal(await job.ensureToday({ force: true }), 'generated');
  assert.equal((await service.todaysFacts()).facts[0].place, 'Chitkul');

  answer = { facts: [fact('Only one')] };
  assert.equal(await job.ensureToday({ force: true }), 'failed');
  const { facts } = await service.todaysFacts();
  assert.equal(facts.length, 5);
  assert.ok(
    facts.every((f) => !f.id.startsWith('ai-')),
    'too few valid facts: rotation only'
  );
});
