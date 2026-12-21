/**
 * Who may post in a community. Joining lets anyone read and comment;
 * starting a post needs a little more, so a throwaway account can't flood
 * a community with fake posts:
 *
 *   1. You are a member of the community, and a moderator hasn't banned you.
 *   2. Your account is at least 3 days old, OR you have posted a tape.
 *   3. Accounts under 30 days old can post 3 times a day.
 *      (Turned OFF for now: RULES.dailyCapOn. Set it to true to bring it back.)
 *
 * (Email confirmation isn't part of this yet: accounts made with email +
 * password have no way to confirm it today. Add it here once they do.)
 */
const { CommunityMember, CommunityPost, CommunityBan } = require('./community.models');
const Reel = require('../reels/reel.model');

const DAY_MS = 24 * 60 * 60 * 1000;
const RULES = {
  minAccountDays: 3, // ...unless you have posted a tape
  newAccountDays: 30, // younger than this: the daily cap applies
  newAccountPostsPerDay: 3,
  dailyCapOn: false, // rule 3 is off for now: no daily limit for anyone
};

const accountAgeDays = (user) => (Date.now() - new Date(user.createdAt).getTime()) / DAY_MS;

/**
 * Can this user start a post in this community right now?
 * Never throws: the app asks first (GET /:slug/can-post), and createPost
 * turns a "no" into an error.
 *
 * @returns {{ canPost: true, postsLeftToday: number|null }}
 *        | {{ canPost: false, status: number, code: string, reason: string }}
 *   postsLeftToday is null when there is no daily cap (older accounts).
 */
async function checkCanPost(user, slug) {
  if (!(await CommunityMember.exists({ user: user._id, community: slug }))) {
    return no(403, 'NOT_MEMBER', 'Join the community to post');
  }
  if (await CommunityBan.exists({ user: user._id, community: slug })) {
    return no(403, 'BANNED', "You've been banned from this community, so you can't post here.");
  }

  const age = accountAgeDays(user);
  if (age < RULES.minAccountDays) {
    const hasTape = await Reel.exists({ user: user._id, status: 'ready' });
    if (!hasTape) {
      const daysLeft = Math.ceil(RULES.minAccountDays - age);
      return no(
        403,
        'ACCOUNT_TOO_NEW',
        `New accounts can comment right away. You can start posts in ${daysLeft} ${
          daysLeft === 1 ? 'day' : 'days'
        }, or as soon as you post a tape.`
      );
    }
  }

  if (!RULES.dailyCapOn || age >= RULES.newAccountDays) return { canPost: true, postsLeftToday: null };

  // Deleted posts count too, so deleting and reposting doesn't get around it.
  const postedToday = await CommunityPost.countDocuments({
    user: user._id,
    createdAt: { $gt: new Date(Date.now() - DAY_MS) },
  });
  const left = RULES.newAccountPostsPerDay - postedToday;
  if (left <= 0) {
    return no(
      429,
      'DAILY_POST_LIMIT',
      `New accounts can start ${RULES.newAccountPostsPerDay} posts a day. Try again tomorrow.`
    );
  }
  return { canPost: true, postsLeftToday: left };
}

function no(status, code, reason) {
  return { canPost: false, status, code, reason };
}

module.exports = { checkCanPost, RULES };
