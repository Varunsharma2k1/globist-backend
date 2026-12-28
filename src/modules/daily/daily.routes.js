/**
 * Daily content routes.
 *
 *   GET  /api/facts/today            { day, facts: Fact[5] }
 *   GET  /api/facts/item/:key        { fact } (shared links)
 *
 * Admin (X-Admin-Key: $ADMIN_API_KEY):
 *   GET/POST /api/facts, PATCH/DELETE /api/facts/:key
 *   POST /api/daily/admin/refresh[?force=1]   run today's AI job now
 *   POST /api/daily/admin/publish   { day, facts }: store a day's set written elsewhere
 *   GET  /api/daily/admin/recent    recent fact titles (to avoid repeats)
 */
const express = require('express');
const adminKey = require('../../shared/middleware/adminKey');
const rateLimit = require('../../shared/middleware/rateLimit');
const { asyncHandler, HttpError } = require('../../shared/http');
const env = require('../../config/env');
const service = require('./daily.service');
const admin = require('./daily.admin');
const job = require('./ai/dailyJob');
const { contentDay, dayNumber, isDay } = require('./day');

// Same content for everyone until the next refresh: let phones cache a minute.
const shortCache = (res) => res.set('Cache-Control', 'public, max-age=60');

function crudRoutes(router, crud) {
  router.get(
    '/',
    adminKey,
    asyncHandler(async (req, res) => res.json(await crud.list(req.query)))
  );
  router.post(
    '/',
    adminKey,
    asyncHandler(async (req, res) => res.status(201).json(await crud.create(req.body || {})))
  );
  router.patch(
    '/:key',
    adminKey,
    asyncHandler(async (req, res) => res.json(await crud.update(req.params.key, req.body || {})))
  );
  router.delete(
    '/:key',
    adminKey,
    asyncHandler(async (req, res) => res.json(await crud.remove(req.params.key)))
  );
}

// Fact keys are short slugs ("rishikesh-beatles").
const FACT_KEY = /^[a-z0-9][a-z0-9_-]{0,99}$/i;

const facts = express.Router();
facts.get(
  '/today',
  asyncHandler(async (req, res) => {
    job.kick();
    shortCache(res);
    res.json(await service.todaysFacts());
  })
);
// GET /api/facts/item/:key -> one fact (opened from a shared link)
facts.get(
  '/item/:key',
  rateLimit({ name: 'fact-item', max: 60, windowSec: 60 }),
  asyncHandler(async (req, res) => {
    const key = String(req.params.key);
    if (!FACT_KEY.test(key)) throw new HttpError(404, 'Fact not found');
    const fact = await service.factByKey(key);
    if (!fact) throw new HttpError(404, 'Fact not found');
    shortCache(res);
    res.json({ fact });
  })
);
crudRoutes(facts, admin.facts);

const daily = express.Router();
daily.get(
  '/admin/status',
  adminKey,
  asyncHandler(async (req, res) => {
    const f = await service.todaysFacts();
    res.json({ day: contentDay(), aiEnabled: env.features.dailyAi, facts: f.facts });
  })
);
daily.post(
  '/admin/refresh',
  adminKey,
  asyncHandler(async (req, res) => {
    const status = await job.ensureToday({ force: req.query.force === '1' });
    res.json({ status, ...(await service.todaysFacts()) });
  })
);

daily.post(
  '/admin/publish',
  adminKey,
  asyncHandler(async (req, res) => {
    const { facts: list } = req.body || {};
    const day = req.body?.day || contentDay();
    if (!isDay(day) || Math.abs(dayNumber(day) - dayNumber(contentDay())) > 2) {
      throw new HttpError(400, 'day must be YYYY-MM-DD within 2 days of today');
    }
    if (!Array.isArray(list)) throw new HttpError(400, 'send facts');
    const result = await job.publish({ day, facts: list });
    if (!result.facts.length)
      return res.status(422).json({ message: 'Nothing passed the checks', ...result });
    res.json(result);
  })
);
daily.get(
  '/admin/recent',
  adminKey,
  asyncHandler(async (req, res) => {
    const { recentFacts } = await job.recent();
    res.json({
      day: contentDay(),
      facts: recentFacts.map((f) => ({ day: f.day, place: f.place, title: f.title })),
    });
  })
);

module.exports = { facts, daily, FACT_KEY };
