/**
 * Module registry — the HLD's "nine services as modules in one Node app".
 * Each entry is owned by one team/person (see docs/ARCHITECTURE.md). To add
 * a module: create src/modules/<name>/, export a router, add a line here.
 *
 * Rule: modules talk to each other through *.service.js exports, never by
 * reaching into another module's routes.
 */
module.exports = [
  // path                 router
  ['/api/health', require('./health/health.routes')],
  ['/api/auth', require('./auth/auth.routes')],
  ['/api/users', require('./users/users.routes')],
  ['/api/feed', require('./feed/feed.routes')],
  ['/api/reels', require('./reels/reels.routes')],
  ['/api/media', require('./media/media.routes')],
  ['/api/engagement', require('./engagement/engagement.routes')],
  ['/api/explore', require('./search/explore.routes')],
  ['/api/search', require('./search/places.routes')],
  ['/api/trips', require('./tripMatch/match.routes')], // GET /match (before /:id)
  ['/api/trips', require('./trips/trips.routes')],
  ['/api/agencies', require('./trips/agencies.routes')],
  ['/api/agency/stays', require('./stays/stays.routes').hosts], // before /api/agency
  ['/api/agency', require('./agencyPortal/agencyPortal.routes')],
  ['/api/stays', require('./stays/stays.routes').travellers],
  ['/api/home', require('./home/home.routes')], // GET / (one payload for Home)
  ['/api/happening', require('./home/happening.routes')], // GET /?cursor=&limit=
  ['/api/regions', require('./regionHub/hub.routes')], // /:id/hub, /:id/sections/:s, /:id/spots/:k
  ['/api/regions', require('./trips/regions.routes')],
  ['/api/bookings', require('./booking/booking.routes')],
  ['/api/passes', require('./booking/passes.routes')], // share a booking's pass with co-travellers
  ['/api/payments', require('./payments/payments.routes').router],
  ['/api/notifications', require('./notifications/notifications.routes')],
  ['/api/chat', require('./chat/chat.routes')],
  ['/api/reviews', require('./reviews/reviews.routes')],
  ['/api/places', require('./places/places.routes')],
  ['/api/support', require('./support/support.routes')],
  ['/api/partners', require('./partners/partners.routes')], // the website's partner form
  ['/api/admin', require('./admin/admin.routes')], // the website's admin area
  ['/api/communities', require('./communities/communities.routes')],
  ['/api/plans', require('./plans/plans.routes')],
  ['/api/facts', require('./daily/daily.routes').facts], // "Did you know?" on Home
  ['/api/questions', require('./daily/daily.routes').questions], // Question of the day
  ['/api/daily', require('./daily/daily.routes').daily], // admin: run the 6 AM AI job now
  ['/j', require('./plans/joinPage')], // invite link web fallback (not under /api)
  ['/p', require('./booking/passJoinPage')], // pass link web fallback
  ['/t', require('./reels/reelLinkPage').router], // tape link web fallback ("Copy link")
  ['/f', require('./daily/factPage')], // shared "Did you know?" link (web fallback)
];
