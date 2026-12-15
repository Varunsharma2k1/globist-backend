/**
 * Admin edits for facts and questions (X-Admin-Key). Only known fields are
 * taken from the body; rows are matched by their `key`.
 */
const { HttpError } = require('../../shared/http');
const { Fact, Question } = require('./daily.models');
const { isDay } = require('./day');
const { slug } = require('./ai/dailyParse');

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);
const strList = (v, max, n) =>
  Array.isArray(v)
    ? v
        .map((s) => str(s, max))
        .filter(Boolean)
        .slice(0, n)
    : undefined;

function common(body) {
  const out = {};
  if (body.day !== undefined) {
    if (body.day !== null && !isDay(body.day)) throw new HttpError(400, 'day must be YYYY-MM-DD or null');
    out.day = body.day;
  }
  if (body.order !== undefined) out.order = Number(body.order) || 0;
  if (body.active !== undefined) out.active = Boolean(body.active);
  return out;
}

function factFields(body) {
  const out = common(body);
  for (const [k, max] of Object.entries({
    category: 30,
    hook: 80,
    title: 120,
    place: 60,
    where: 60,
    regionKey: 60,
    imageUrl: 500,
    imageKey: 60,
    sourceUrl: 500,
  })) {
    const v = str(body[k], max);
    if (v !== undefined) out[k] = v;
  }
  const story = strList(body.story, 600, 6);
  if (story) out.story = story;
  if (Array.isArray(body.quick)) {
    out.quick = body.quick
      .map((q) => ({ label: str(q?.label, 20), value: str(q?.value, 24) }))
      .filter((q) => q.label && q.value)
      .slice(0, 4);
  }
  return out;
}

function questionFields(body) {
  const out = common(body);
  const q = str(body.question, 120);
  if (q !== undefined) out.question = q;
  if (Array.isArray(body.options)) {
    out.options = body.options.slice(0, 4).map((o) => {
      const name = str(o?.name, 40);
      if (!name) throw new HttpError(400, 'every option needs a name');
      return {
        id: str(o.id, 40) || slug(name),
        name,
        where: str(o.where, 40) || '',
        regionKey: str(o.regionKey, 60) || '',
        imageUrl: str(o.imageUrl, 500) || '',
        imageKey: str(o.imageKey, 60) || '',
      };
    });
  }
  return out;
}

const listFilter = (query) => {
  const f = {};
  if (query.day === 'none') f.day = null;
  else if (isDay(query.day)) f.day = query.day;
  if (query.source) f.source = String(query.source);
  return f;
};

const makeCrud = (Model, fields, keyFrom) => ({
  list: (query) => Model.find(listFilter(query)).sort({ day: -1, order: 1, createdAt: -1 }).limit(500).lean(),
  async create(body) {
    const data = fields(body);
    const key = str(body.key, 80) || slug(keyFrom(data) || '');
    if (!key) throw new HttpError(400, 'key is required');
    return (await Model.create({ ...data, key, source: 'admin' })).toObject();
  },
  async update(key, body) {
    const doc = await Model.findOneAndUpdate(
      { key },
      { $set: fields(body) },
      { new: true, runValidators: true }
    ).lean();
    if (!doc) throw new HttpError(404, 'Not found');
    return doc;
  },
  async remove(key) {
    // Switched off rather than deleted, so votes and history stay intact.
    const doc = await Model.findOneAndUpdate({ key }, { $set: { active: false } }, { new: true }).lean();
    if (!doc) throw new HttpError(404, 'Not found');
    return doc;
  },
});

module.exports = {
  facts: makeCrud(Fact, factFields, (d) => d.title),
  questions: makeCrud(Question, questionFields, (d) => d.question),
};
