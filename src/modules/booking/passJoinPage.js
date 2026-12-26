/**
 * GET /p/:token: web fallback for a pass link shared on WhatsApp. Tries to
 * open the app (triptape://passes/join/<token>), else explains. Shows only
 * the trip name and the booker's first name.
 */
const express = require('express');
const rateLimit = require('../../shared/middleware/rateLimit');
const { esc, sendLinkPage } = require('../../shared/linkPage');
const { appLink } = require('../../shared/publicLinks');
const passes = require('./passes.service');

const router = express.Router();

router.get('/:token', rateLimit({ name: 'pass-join-page', max: 30, windowSec: 600 }), async (req, res) => {
  try {
    const info = await passes.preview(req.params.token);
    sendLinkPage(res, {
      title: info.tripTitle,
      deepLink: appLink(`passes/join/${req.params.token}`),
      body: `<h1>${esc(info.tripTitle)}</h1><p>${esc(info.owner?.name || 'A friend')} added you to this trip on TripTape${
        info.seatsLeft ? '' : ', but everyone has already joined'
      }. Open the link on your phone with TripTape installed to get your pass.</p>`,
    });
  } catch (err) {
    sendLinkPage(res, {
      status: err.status || 500,
      title: 'Pass',
      body: `<h1>Pass unavailable</h1><p>${esc(err.status ? err.message : 'Something went wrong')}</p>`,
    });
  }
});

module.exports = router;
