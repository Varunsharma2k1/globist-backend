/**
 * Public links for a tape, so it can be shared outside the app
 * ("Copy link", Gmail, Telegram…):
 *
 *   GET /t/:id            → web page that opens the tape in the app
 *                           (triptape://reels/<id>), else explains.
 *   linksFor(reelId, req) → { webUrl, appUrl } for the app to copy/share.
 *
 * The page shows only what the feed already shows publicly: the place and
 * the caption. Same locked-down page as the plan/pass invite links.
 */
const express = require('express');
const mongoose = require('mongoose');
const rateLimit = require('../../shared/middleware/rateLimit');
const { esc, sendLinkPage } = require('../../shared/linkPage');
const { publicBase, appLink } = require('../../shared/publicLinks');
const Reel = require('./reel.model');
const { PLAYABLE } = require('./reels.service');

/** webUrl is null when the server has no address other phones can reach (local dev). */
const linksFor = (reelId, req) => {
  const base = publicBase(req);
  return { appUrl: appLink(`reels/${reelId}`), webUrl: base ? `${base}/t/${reelId}` : null };
};

const router = express.Router();

router.get('/:id', rateLimit({ name: 'reel-link-page', max: 60, windowSec: 600 }), async (req, res) => {
  const unavailable = () =>
    sendLinkPage(res, {
      status: 404,
      title: 'Tape',
      body: '<h1>Tape unavailable</h1><p>This tape was removed or the link is wrong.</p>',
    });
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return unavailable();
    const reel = await Reel.findOne({ _id: req.params.id, ...PLAYABLE })
      .select('caption location')
      .lean();
    if (!reel) return unavailable();
    const place = reel.location || 'a trip';
    return sendLinkPage(res, {
      title: `Tape from ${place}`,
      deepLink: linksFor(reel._id, req).appUrl,
      body: `<h1>🎥 A tape from ${esc(place)}</h1>${
        reel.caption ? `<p>“${esc(reel.caption.slice(0, 200))}”</p>` : ''
      }<p>Open this link on your phone with TripTape installed to watch it.</p>`,
    });
  } catch {
    return sendLinkPage(res, { status: 500, title: 'Tape', body: '<h1>Something went wrong</h1>' });
  }
});

module.exports = { router, linksFor };
