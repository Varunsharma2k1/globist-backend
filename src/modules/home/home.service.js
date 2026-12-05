/**
 * Home in one request: live-map numbers, "Happening now" across India, the
 * tape of the day and (signed in) your active plan. The public part is cached
 * 5 min for everyone; the plan is per user and never cached.
 */
const { remember } = require('../../infra/redis');
const Reel = require('../reels/reel.model');
const { tapeStats } = require('../reels/reels.service');
const { happeningForHome } = require('../regionHub/hub.happening');
const { Plan } = require('../plans/plan.models');

const TTL = 300;
const HOUR = 3600000;
// Finished, playable tapes only (same rule as the feed's "playable").
const PLAYABLE = { status: { $in: ['ready', null] }, mediaUrl: { $nin: [null, ''] } };

/** Most-engaged tape of the last 48 h; widens to 7 then 30 days when quiet. */
async function tapeOfDay(now = new Date()) {
  for (const hours of [48, 24 * 7, 24 * 30]) {
    const [top] = await Reel.aggregate([
      { $match: { ...PLAYABLE, createdAt: { $gte: new Date(now - hours * HOUR) } } },
      { $addFields: { score: { $add: ['$views', { $multiply: ['$likes', 5] }, { $multiply: ['$shares', 10] }] } } },
      { $sort: { score: -1, createdAt: -1 } },
      { $limit: 1 },
      {
        $lookup: {
          from: 'users',
          localField: 'user',
          foreignField: '_id',
          as: 'u',
          pipeline: [{ $project: { name: 1 } }],
        },
      },
    ]);
    if (top) {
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
        verified: Boolean(top.booking), // tagged to a real booking
        tripId: top.trip ? String(top.trip) : null,
      };
    }
  }
  return null;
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
