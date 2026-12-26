/**
 * GET /f/:key: the web page behind a shared "Did you know?" link. Shows the
 * fact (title, place, story) and tries to open it in the app
 * (triptape://facts/<key>). Public content only; everything is escaped.
 */
const express = require('express');
const rateLimit = require('../../shared/middleware/rateLimit');
const { esc, sendLinkPage } = require('../../shared/linkPage');
const { appLink } = require('../../shared/publicLinks');
const service = require('./daily.service');
const { FACT_KEY } = require('./daily.routes');

const router = express.Router();

router.get('/:key', rateLimit({ name: 'fact-page', max: 60, windowSec: 600 }), async (req, res) => {
  const key = String(req.params.key);
  try {
    const fact = FACT_KEY.test(key) ? await service.factByKey(key) : null;
    if (!fact) {
      return sendLinkPage(res, {
        status: 404,
        title: 'Did you know?',
        body: '<h1>Did you know?</h1><p>This fact isn’t available anymore. Open TripTape for today’s facts.</p>',
        deepLink: appLink(),
      });
    }
    const story = (fact.story || [])
      .slice(0, 2)
      .map((p) => `<p>${esc(p)}</p>`)
      .join('');
    sendLinkPage(res, {
      title: fact.title || fact.hook,
      deepLink: appLink(`facts/${key}`),
      body: `<p>Did you know? · ${esc(fact.place)}</p><h1>${esc(fact.title || fact.hook)}</h1>${story}`,
    });
  } catch {
    sendLinkPage(res, {
      status: 500,
      title: 'Did you know?',
      body: '<h1>Something went wrong</h1><p>Try again in a bit.</p>',
    });
  }
});

module.exports = router;
