/**
 * Daily content routes.
 *
 *   GET  /api/facts/today            { day, facts: Fact[5] }
 *   GET  /api/questions/today        Question + { streak } (signed in)
 *   POST /api/questions/:id/vote     { optionId } -> Question + { streak }
 *
 * Admin (X-Admin-Key: $ADMIN_API_KEY):
 *   GET/POST /api/facts, PATCH/DELETE /api/facts/:key        (same for /api/questions)
 *   POST /api/daily/admin/refresh[?force=1]   run today's AI job now
 *   POST /api/daily/admin/publish   { day, facts, question }: store a day's set written elsewhere
 *   GET  /api/daily/admin/recent    recent fact titles and questions (to avoid repeats)
 */
const express = require('express');
const { auth, optionalAuth } = require('../../shared/middleware/auth');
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

const facts = express.Router();
facts.get(
  '/today',
  asyncHandler(async (req, res) => {
    job.kick();
    shortCache(res);
    res.json(await service.todaysFacts());
  })
);
crudRoutes(facts, admin.facts);

const questions = express.Router();
questions.get(
  '/today',
  optionalAuth,
  asyncHandler(async (req, res) => {
    job.kick();
    res.set('Cache-Control', 'private, no-cache'); // carries your vote and streak
    res.json(await service.todaysQuestion(req.user));
  })
);
questions.post(
  '/:id/vote',
  auth,
  rateLimit({ name: 'qotd-vote', max: 20 }),
  asyncHandler(async (req, res) => {
    const optionId = typeof req.body?.optionId === 'string' ? req.body.optionId : null;
    if (!optionId) throw new HttpError(400, 'optionId is required');
    res.json(await service.vote(req.user, req.params.id, optionId));
  })
);
crudRoutes(questions, admin.questions);

const daily = express.Router();
daily.get(
  '/admin/status',
  adminKey,
  asyncHandler(async (req, res) => {
    const [f, q] = await Promise.all([service.todaysFacts(), service.questionFor(contentDay())]);
    res.json({ day: contentDay(), aiEnabled: env.features.dailyAi, facts: f.facts, question: q });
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
    const { facts: list, question } = req.body || {};
    const day = req.body?.day || contentDay();
    if (!isDay(day) || Math.abs(dayNumber(day) - dayNumber(contentDay())) > 2) {
      throw new HttpError(400, 'day must be YYYY-MM-DD within 2 days of today');
    }
    if (!Array.isArray(list) && !question) throw new HttpError(400, 'send facts and/or question');
    const result = await job.publish({ day, facts: list, question });
    if (!result.facts.length && !result.question)
      return res.status(422).json({ message: 'Nothing passed the checks', ...result });
    res.json(result);
  })
);
daily.get(
  '/admin/recent',
  adminKey,
  asyncHandler(async (req, res) => {
    const { recentFacts, recentQuestions } = await job.recent();
    res.json({
      day: contentDay(),
      facts: recentFacts.map((f) => ({ day: f.day, place: f.place, title: f.title })),
      questions: recentQuestions.map((q) => ({ day: q.day, question: q.question })),
    });
  })
);

module.exports = { facts, questions, daily };
