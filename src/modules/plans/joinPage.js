/**
 * GET /j/:token: the web fallback for a plan invite link. Tries to open the
 * app (triptape://plans/join/<token>) and otherwise explains how to join.
 * Shows only the plan's name and owner's first name, never members. The
 * token is regex-checked (base64url) by the service before it's ever used.
 */
const express = require('express');
const rateLimit = require('../../shared/middleware/rateLimit');
const { esc, sendLinkPage } = require('../../shared/linkPage');
const { appLink } = require('../../shared/publicLinks');
const invites = require('./plans.invites');

const router = express.Router();

router.get('/:token', rateLimit({ name: 'plan-join-page', max: 30, windowSec: 600 }), async (req, res) => {
  try {
    const info = await invites.preview(req.params.token);
    const owner = esc(String(info.ownerName).split(' ')[0]);
    sendLinkPage(res, {
      title: info.title,
      deepLink: appLink(`plans/join/${req.params.token}`),
      body: `<h1>${esc(info.title)}</h1><p>${owner} invited you to plan this trip together on TripTape${
        info.full ? ', but the group is full' : ''
      }. Open the link on your phone with TripTape installed.</p>`,
    });
  } catch (err) {
    sendLinkPage(res, {
      status: err.status || 500,
      title: 'Invite',
      body: `<h1>Invite unavailable</h1><p>${esc(err.status ? err.message : 'Something went wrong')}</p>`,
    });
  }
});

module.exports = router;
