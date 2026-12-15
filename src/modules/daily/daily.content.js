/**
 * Starter content: the 10 facts and 4 questions the app shipped with.
 * Runs at startup and only ever INSERTS rows that are missing (by key), so
 * anything edited or switched off through the admin API stays as it is.
 */
const { Fact, Question } = require('./daily.models');
const FACTS = require('./content/facts.json');
const QUESTIONS = require('./content/questions.json');

async function ensureDailyContent() {
  const ops = (rows) =>
    rows.map((row, order) => ({
      updateOne: {
        filter: { key: row.key },
        update: { $setOnInsert: { ...row, order, day: null, active: true, source: 'seed' } },
        upsert: true,
      },
    }));
  await Fact.bulkWrite(ops(FACTS), { ordered: false });
  await Question.bulkWrite(ops(QUESTIONS), { ordered: false });
}

module.exports = { ensureDailyContent };
