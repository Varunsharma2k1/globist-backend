/**
 * Question-of-the-day discussion: travellers say why they picked what they
 * picked. One thread per question per day; only today's question is open.
 *
 *   list(questionId, { before, pick }, viewerId)  newest first, 20 a page
 *   post(user, questionId, { text, clientId, mentions })  tags the author's vote;
 *       @mentions (people already in today's thread) are notified
 *   remove(user, commentId)                       your own comments only
 *
 * Authors show as first name (+ @username if set) and avatar only.
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const User = require('../users/user.model');
const { Question, QuestionVote, QuestionComment } = require('./daily.models');
const { questionFor } = require('./daily.service');
const { contentDay } = require('./day');
const notifications = require('../notifications/notifications.service');

const PAGE = 20;
const MAX_LEN = 500;
const MAX_MENTIONS = 5;
const USER_FIELDS = 'name avatar username';

/** Today's question if `questionId` is it; else a clear "closed" error. */
async function openQuestion(questionId) {
  if (!mongoose.isValidObjectId(questionId)) throw new HttpError(404, 'Question not found');
  const day = contentDay();
  const q = await questionFor(day);
  if (!q || String(q._id) !== String(questionId)) {
    const exists = await Question.exists({ _id: questionId });
    if (!exists) throw new HttpError(404, 'Question not found');
    throw new HttpError(409, 'That question has closed. Pull to refresh for today’s.', 'QUESTION_CLOSED');
  }
  return { q, day };
}

const firstName = (name) =>
  String(name || 'Traveller')
    .trim()
    .split(/\s+/)[0];

/** How a person is written after "@": their username, else their first name. */
const labelFor = (u) => (u.username ? u.username : firstName(u.name));

function shape(c, q, viewerId) {
  const opt = c.pick ? q.options.find((o) => o.id === c.pick) : null;
  return {
    id: String(c._id),
    text: c.text,
    createdAt: c.createdAt,
    user: c.user
      ? {
          _id: String(c.user._id),
          name: firstName(c.user.name),
          avatar: c.user.avatar || '',
          handle: labelFor(c.user),
        }
      : null,
    pick: opt ? { id: opt.id, name: opt.name } : null,
    mentions: (c.mentions || []).map((m) => ({ _id: String(m.user), label: m.label })),
    mine: Boolean(viewerId && c.user && String(c.user._id) === String(viewerId)),
  };
}

/** Comment count for today's thread (shown on Home). */
const countFor = (questionId, day) => QuestionComment.countDocuments({ question: questionId, day });

async function list(questionId, { before, pick } = {}, viewerId) {
  const { q, day } = await openQuestion(questionId);
  const filter = { question: q._id, day };
  if (pick && q.options.some((o) => o.id === pick)) filter.pick = pick;
  if (before && mongoose.isValidObjectId(before)) filter._id = { $lt: new mongoose.Types.ObjectId(before) };
  const [rows, total] = await Promise.all([
    QuestionComment.find(filter)
      .sort({ _id: -1 })
      .limit(PAGE + 1)
      .populate('user', USER_FIELDS)
      .lean(),
    before ? null : countFor(q._id, day),
  ]);
  const more = rows.length > PAGE;
  const items = rows.slice(0, PAGE).map((c) => shape(c, q, viewerId));
  return { items, nextCursor: more ? items[items.length - 1].id : null, total };
}

/**
 * The mentions to keep: ids sent by the app, limited to people who have
 * already commented in today's thread (no tagging strangers), not yourself,
 * and only if "@label" is really in the text.
 */
async function resolveMentions(ids, text, q, day, me) {
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).map(String))]
    .filter((id) => mongoose.isValidObjectId(id) && id !== String(me))
    .slice(0, MAX_MENTIONS);
  if (!wanted.length) return [];
  const inThread = await QuestionComment.distinct('user', { question: q._id, day, user: { $in: wanted } });
  if (!inThread.length) return [];
  const people = await User.find({ _id: { $in: inThread } })
    .select('name username')
    .lean();
  const lower = text.toLowerCase();
  return people
    .map((u) => ({ user: u._id, label: labelFor(u) }))
    .filter((m) => lower.includes(`@${m.label.toLowerCase()}`));
}

async function post(user, questionId, { text, clientId, mentions } = {}) {
  const clean = String(text || '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '') // control chars (keep newlines)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!clean) throw new HttpError(400, 'Write something first');
  if (clean.length > MAX_LEN) throw new HttpError(400, `Keep it under ${MAX_LEN} characters`);
  const cid = typeof clientId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(clientId) ? clientId : null;

  const { q, day } = await openQuestion(questionId);
  if (cid) {
    const again = await QuestionComment.findOne({ user: user._id, clientId: cid }).populate('user', USER_FIELDS).lean();
    if (again) return shape(again, q, user._id);
  }
  const [vote, tagged] = await Promise.all([
    QuestionVote.findOne({ question: q._id, day, user: user._id }).select('option').lean(),
    resolveMentions(mentions, clean, q, day, user._id),
  ]);
  let doc;
  let fresh = true;
  try {
    doc = await QuestionComment.create({
      question: q._id,
      day,
      user: user._id,
      text: clean,
      pick: vote?.option || null,
      mentions: tagged,
      clientId: cid,
    });
  } catch (err) {
    if (err.code !== 11000) throw err; // a retry raced the first post
    doc = await QuestionComment.findOne({ user: user._id, clientId: cid });
    fresh = false;
  }
  if (fresh) {
    const preview = clean.length > 120 ? `${clean.slice(0, 117)}…` : clean;
    for (const m of tagged) {
      notifications.record({ user: m.user, actor: user._id, type: 'qotd_mention', question: q._id, text: preview });
    }
  }
  const c = await QuestionComment.findById(doc._id).populate('user', USER_FIELDS).lean();
  return shape(c, q, user._id);
}

async function remove(user, commentId) {
  if (!mongoose.isValidObjectId(commentId)) throw new HttpError(404, 'Comment not found');
  const res = await QuestionComment.deleteOne({ _id: commentId, user: user._id });
  if (!res.deletedCount) throw new HttpError(404, 'Comment not found');
  return { deleted: true };
}

module.exports = { list, post, remove, countFor, MAX_LEN };
