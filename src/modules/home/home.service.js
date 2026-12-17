/**
 * Home in one request: live-map numbers, "Happening now" across India, the
 * tape of the day (most liked today) and (signed in) your active plan. The public part is cached
 * 5 min for everyone; the plan is per user and never cached.
 */
const { remember } = require('../../infra/redis');
const Reel = require('../reels/reel.model');
const Like = require('../reels/like.model');
const { tapeStats } = require('../reels/reels.service');
const { happeningForHome } = require('../regionHub/hub.happening');
const { Plan } = require('../plans/plan.models');

const TTL = 300;
const HOUR = 3600000;
// Finished, playable tapes only (same rule as the feed's "playable").
const PLAYABLE = { status: { $in: ['ready', null] }, mediaUrl: { $nin: [null, ''] } };

const IST = 5.5 * HOUR; // the "day" is India's calendar day

/** Midnight today, India time, as a UTC instant. */
function startOfDayIST(now) {
  const d = new Date(now.getTime() + IST);
  d.setUTCHours(0, 0, 0, 0);
  return new Date(d.getTime() - IST);
}

const withCreator = {
  $lookup: { from: 'users', localField: 'user', foreignField: '_id', as: 'u', pipeline: [{ $project: { name: 1 } }] },
};

/**
 * The playable tape that got the most likes today (likes given since
 * midnight IST; an unlike removes its row, so this is the net count).
 * Ties go to the tape with more likes overall. Uses Like's createdAt index.
 */
async function mostLikedToday(now) {
  const [top] = await Like.aggregate([
    { $match: { createdAt: { $gte: startOfDayIST(now) } } },
    { $group: { _id: '$reel', today: { $sum: 1 } } },
    { $sort: { today: -1 } },
    { $limit: 25 }, // a few spares in case the leaders aren't playable
    {
      $lookup: {
        from: Reel.collection.name,
        localField: '_id',
        foreignField: '_id',
        as: 'r',
        pipeline: [{ $match: PLAYABLE }],
      },
    },
    { $unwind: '$r' },
    { $replaceRoot: { newRoot: { $mergeObjects: ['$r', { likesToday: '$today' }] } } },
    { $sort: { likesToday: -1, likes: -1, createdAt: -1 } },
    { $limit: 1 },
    withCreator,
  ]);
  return top || null;
}

/** Before anyone likes anything today: most-engaged tape of the last 48 h, then 7, then 30 days. */
async function mostEngagedRecent(now) {
  for (const hours of [48, 24 * 7, 24 * 30]) {
    const [top] = await Reel.aggregate([
      { $match: { ...PLAYABLE, createdAt: { $gte: new Date(now - hours * HOUR) } } },
      { $addFields: { score: { $add: ['$views', { $multiply: ['$likes', 5] }, { $multiply: ['$shares', 10] }] } } },
      { $sort: { score: -1, createdAt: -1 } },
      { $limit: 1 },
      withCreator,
    ]);
    if (top) return top;
  }
  return null;
}

/** Tape of the day: most liked today; falls back when today has no likes yet. */
async function tapeOfDay(now = new Date()) {
  const top = (await mostLikedToday(now)) || (await mostEngagedRecent(now));
  if (!top) return null;
  return {
    id: String(top._id),
    thumbnailUrl: top.thumbnailUrl || '',
    hlsUrl: top.hlsUrl || '',
    mediaUrl: top.mediaUrl || '',
    durationSec: null, // not stored yet; the app reads it from the video
    place: top.location || '',
    caption: top.caption || '',
    handle: top.creatorHandle || top.u?.[0]?.name || '',
    views: top.views || 0,
    likesToday: top.likesToday || 0,
    verified: Boolean(top.booking), // tagged to a real booking
    tripId: top.trip ? String(top.trip) : null,
  };
}

const publicPart = () =>
  remember('home:v1:public', TTL, async () => {
    const [mapStats, happening, tape] = await Promise.all([tapeStats(), happeningForHome(8), tapeOfDay()]);
    return { mapStats, happening, tapeOfDay: tape };
  });

/** The signed-in user's most recently active plan (not archived), or null. */
async function activePlan(userId) {
  if (!userId) return null;
  const p = await Plan.findOne({ 'members.user': userId, status: { $ne: 'archived' } })
    .sort({ updatedAt: -1 })
    .select('title status members')
    .populate('members.user', 'name avatar')
    .lean();
  if (!p) return null;
  return {
    id: String(p._id),
    title: p.title,
    status: p.status,
    memberCount: p.members.length,
    members: p.members.slice(0, 3).map((m) => ({ name: m.user?.name || '', avatar: m.user?.avatar || '' })),
  };
}

async function getHome(user) {
  const [pub, plan] = await Promise.all([publicPart(), activePlan(user?._id)]);
  return { ...pub, activePlan: plan };
}

module.exports = { getHome, tapeOfDay, activePlan };
