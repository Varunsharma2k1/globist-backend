/**
 * Admin decisions on points (called from the admin module).
 *
 *   listAwaitingApproval({ skip, limit })  pending points with no passed check-in
 *   approve(id)                            unlocks on its normal date (now if already due)
 *   voidEntry(id, reason)                  never counts
 *   adjust(userId, points, reason)         a manual correction (available now)
 */
const mongoose = require('mongoose');
const PointsEntry = require('./points.model');
const { HttpError } = require('../../shared/http');

async function listAwaitingApproval({ skip = 0, limit = 25 } = {}) {
  const filter = { status: 'pending', needsApproval: true };
  const [items, total] = await Promise.all([
    PointsEntry.find(filter)
      .sort({ createdAt: 1 })
      .skip(skip)
      .limit(limit)
      .populate('user', 'name email')
      .populate({
        path: 'booking',
        select: 'code trip status checkIn checkOut',
        populate: { path: 'trip', select: 'name' },
      })
      .lean(),
    PointsEntry.countDocuments(filter),
  ]);
  return { items, total };
}

const reasonOf = (r) => (typeof r === 'string' ? r.trim().slice(0, 200) : '');

async function approve(entryId) {
  if (!mongoose.isValidObjectId(entryId)) throw new HttpError(404, 'Not found');
  const e = await PointsEntry.findOneAndUpdate(
    { _id: entryId, status: 'pending', needsApproval: true },
    { $set: { needsApproval: false, decidedAt: new Date() } }, // who: in the admin activity log
    { returnDocument: 'after' }
  ).populate('user', 'name');
  if (!e) throw new HttpError(404, 'Nothing waiting for approval here');
  return e; // the unlock job makes it available on (or after) its date
}

async function voidEntry(entryId, reason) {
  if (!mongoose.isValidObjectId(entryId)) throw new HttpError(404, 'Not found');
  const why = reasonOf(reason);
  if (!why) throw new HttpError(400, 'Give a reason');
  const e = await PointsEntry.findOneAndUpdate(
    { _id: entryId, status: 'pending' },
    { $set: { status: 'void', reason: why, needsApproval: false, decidedAt: new Date() } },
    { returnDocument: 'after' }
  ).populate('user', 'name');
  if (!e) throw new HttpError(404, 'Only pending points can be voided');
  return e;
}

async function adjust(userId, points, reason) {
  const n = Number(points); // whole points only: 2.5 is refused, not rounded
  const why = reasonOf(reason);
  if (!mongoose.isValidObjectId(userId)) throw new HttpError(404, 'User not found');
  if (!Number.isInteger(n) || n === 0 || Math.abs(n) > 100000)
    throw new HttpError(400, 'points must be a whole number');
  if (!why) throw new HttpError(400, 'Give a reason');
  return PointsEntry.create({ user: userId, type: 'adjust', points: n, status: 'available', reason: why });
}

module.exports = { listAwaitingApproval, approve, voidEntry, adjust };
