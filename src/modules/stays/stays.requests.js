/**
 * Stays booked through WhatsApp (BOOKING_MODE=whatsapp): the same lifecycle
 * as trips (see booking/requests.service.js), for hostel/homestay bookings.
 *
 *   prepare(user, stay)                 can this host take bookings? + open-request cap
 *   finish(booking, stay)               code + WhatsApp link after the beds are held
 *   linkFor(user, id)                   the WhatsApp link again
 *   markPaid(user, id, { proofKey })    "I've paid" -> confirmed, host told
 *   expireRequests(now)                 worker: unpaid holds -> expired, beds back
 *   dispute(owner, id, { reason })      host objects (until 7 days after checkout)
 *   proofLink(viewer, id, { asHost })   expiring link to the screenshot
 *   publicView(b)                       never the screenshot key or a position
 */
const mongoose = require('mongoose');
const env = require('../../config/env');
const { StayBooking } = require('./stay.models');
const Agency = require('../trips/agency.model');
const stock = require('./stays.stock');
const storage = require('../../infra/storage');
const notifications = require('../notifications/notifications.service');
const requests = require('../booking/requests.service');
const { HttpError } = require('../../shared/http');

const DAY = 86400000;
const PROOF_KEY = /^payproof\/([a-f0-9]{24})\/[a-f0-9]{24}\.(jpg|png|webp)$/;
const fmt = (ymd) => requests.fmtDay(`${ymd}T12:00:00+05:30`);

function publicView(b) {
  if (!b) return b;
  const { paymentProof, checkins, ...rest } = b;
  return {
    ...rest,
    paymentProof: { attached: Boolean(paymentProof?.key) },
    checkins: (checkins || []).map(({ user, at, passed }) => ({ user, at, passed })),
  };
}

function whatsappUrl(b, { host, stayName }) {
  const text =
    `Hi ${host.name}, I found you on TripTape 👋\n` +
    `${stayName} · ${fmt(b.checkIn)} – ${fmt(b.checkOut)} · ${b.guests} ${b.guests === 1 ? 'guest' : 'guests'}` +
    `${b.roomName ? ` · ${b.roomName}` : ''} · Ref ${b.code}`;
  return `https://wa.me/${String(host.phone).replace(/[^\d]/g, '')}?text=${encodeURIComponent(text)}`;
}

const hostWithPhone = (agencyId) =>
  Agency.findById(agencyId).select('+phone name isVerified phoneVerified owner').lean();

/** Before holding beds: the host can take bookings, and the guest isn't over the open-request cap. */
async function prepare(user, stay) {
  if (env.booking.mode !== 'whatsapp') return;
  const host = await hostWithPhone(stay.agency._id || stay.agency);
  if (!requests.canTakeBookings(host))
    throw new HttpError(409, 'Bookings open soon for this stay', 'BOOKINGS_NOT_OPEN');
  const Booking = require('../booking/booking.model');
  const [trips, stays] = await Promise.all([
    Booking.countDocuments({ user: user._id, status: 'requested' }),
    StayBooking.countDocuments({ user: user._id, status: 'requested' }),
  ]);
  if (trips + stays >= env.booking.maxOpenRequests) {
    throw new HttpError(
      409,
      `You have ${trips + stays} bookings waiting for payment. Finish or cancel one first.`,
      'TOO_MANY_OPEN_REQUESTS'
    );
  }
}

/** After create: stamp a code (retry on a clash) and build the WhatsApp link. */
async function finish(b, stay) {
  if (b.status !== 'requested') return publicView(b);
  let code = b.code;
  for (let i = 0; !code && i < 5; i++) {
    try {
      const next = requests.newCode();
      const r = await StayBooking.updateOne({ _id: b._id, code: { $exists: false } }, { $set: { code: next } });
      if (r.modifiedCount) code = next;
    } catch (err) {
      if (err.code !== 11000) throw err;
    }
  }
  const host = await hostWithPhone(b.agency);
  const out = { ...b, code };
  return { ...publicView(out), whatsappUrl: whatsappUrl(out, { host, stayName: stay.name }) };
}

async function mineFor(user, id) {
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'Booking not found');
  const b = await StayBooking.findOne({ _id: id, user: user._id }).populate('stay', 'name').lean();
  if (!b) throw new HttpError(404, 'Booking not found');
  return b;
}

async function linkFor(user, id) {
  const b = await mineFor(user, id);
  if (b.status !== 'requested' && b.status !== 'confirmed')
    throw new HttpError(409, 'This booking is closed', 'CLOSED');
  return {
    whatsappUrl: whatsappUrl(b, { host: await hostWithPhone(b.agency), stayName: b.stay?.name || 'your stay' }),
  };
}

async function expireOne(b) {
  const done = await StayBooking.updateOne(
    { _id: b._id, status: 'requested' },
    { $set: { status: 'expired' }, $unset: { holdExpiresAt: 1 } }
  );
  if (done.modifiedCount)
    await stock.release(b.stay?._id || b.stay, b.room, stock.nightsBetween(b.checkIn, b.checkOut), b.units);
  return done.modifiedCount;
}

async function expireRequests(now = new Date()) {
  const due = await StayBooking.find({ status: 'requested', holdExpiresAt: { $lte: now } })
    .limit(200)
    .lean();
  let n = 0;
  for (const b of due) n += await expireOne(b);
  return n;
}

async function markPaid(user, id, { proofKey } = {}) {
  const b = await mineFor(user, id);
  if (b.status === 'confirmed') return publicView(b);
  if (b.status !== 'requested') throw new HttpError(409, 'This booking can’t be marked as paid', 'NOT_REQUESTED');
  if (b.holdExpiresAt && b.holdExpiresAt < new Date()) {
    await expireOne(b);
    throw new HttpError(409, 'This request expired. Book again to hold your beds.', 'REQUEST_EXPIRED');
  }
  let proof;
  if (proofKey) {
    const m = PROOF_KEY.exec(typeof proofKey === 'string' ? proofKey : '');
    if (!m || m[1] !== String(user._id)) throw new HttpError(400, 'Add the screenshot from the app', 'BAD_PROOF');
    if (!(await storage.exists({ key: proofKey, bucket: 'raw' }))) {
      throw new HttpError(400, 'The screenshot did not finish uploading. Try again.', 'PROOF_NOT_UPLOADED');
    }
    proof = { key: proofKey, uploadedAt: new Date() };
  }
  const done = await StayBooking.findOneAndUpdate(
    { _id: b._id, user: user._id, status: 'requested' },
    {
      $set: {
        status: 'confirmed',
        confirmedBy: 'traveller',
        confirmedAt: new Date(),
        ...(proof ? { paymentProof: proof } : {}),
      },
      $unset: { holdExpiresAt: 1 },
    },
    { returnDocument: 'after' }
  ).lean();
  if (!done) return publicView(await StayBooking.findById(b._id).lean());
  const owner = (await Agency.findById(b.agency).select('owner').lean())?.owner;
  if (owner) {
    notifications.record({
      user: owner,
      actor: user._id,
      type: 'booking_paid',
      text: `${b.stay?.name || 'a stay'}, ${fmt(b.checkIn)}`,
    });
  }
  return publicView(done);
}

async function dispute(owner, id, { reason } = {}, { cancelBooking }) {
  if (!['not_my_customer', 'not_paid', 'cancelled'].includes(reason))
    throw new HttpError(400, 'Pick a reason', 'BAD_REASON');
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'Booking not found');
  const host = await Agency.findOne({ owner: owner._id }).select('_id').lean();
  const b = host && (await StayBooking.findOne({ _id: id, agency: host._id }).lean());
  if (!b) throw new HttpError(404, 'Booking not found');
  if (!['requested', 'confirmed', 'completed'].includes(b.status))
    throw new HttpError(409, 'This booking can’t be disputed', 'NOT_DISPUTABLE');
  const end = new Date(`${b.checkOut}T23:59:59+05:30`).getTime();
  if (Date.now() > end + env.booking.disputeDays * DAY) {
    throw new HttpError(409, `Disputes close ${env.booking.disputeDays} days after checkout`, 'DISPUTE_CLOSED');
  }
  if (reason === 'cancelled' && b.checkIn > stock.todayIST())
    return { booking: await cancelBooking(owner, b._id), cancelled: true };
  const updated = await StayBooking.findOneAndUpdate(
    { _id: b._id, status: b.status },
    { $set: { status: 'disputed', dispute: { reason, by: owner._id, at: new Date() } }, $unset: { holdExpiresAt: 1 } },
    { returnDocument: 'after' }
  ).lean();
  if (!updated) throw new HttpError(409, 'This booking just changed. Refresh and try again.', 'CHANGED');
  if (b.status === 'requested')
    await stock.release(b.stay, b.room, stock.nightsBetween(b.checkIn, b.checkOut), b.units);
  return { booking: publicView(updated), cancelled: false };
}

async function proofLink(viewer, id, { asHost = false } = {}) {
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'Booking not found');
  let filter = { _id: id, user: viewer._id };
  if (asHost) {
    const host = await Agency.findOne({ owner: viewer._id }).select('_id').lean();
    if (!host) throw new HttpError(404, 'Booking not found');
    filter = { _id: id, agency: host._id };
  }
  const b = await StayBooking.findOne(filter).select('paymentProof').lean();
  if (!b) throw new HttpError(404, 'Booking not found');
  if (!b.paymentProof?.key) throw new HttpError(404, 'No screenshot on this booking', 'NO_PROOF');
  return { url: await storage.signedGetUrl({ key: b.paymentProof.key, bucket: 'raw', expiresIn: 3600 }) };
}

module.exports = { prepare, finish, linkFor, markPaid, expireRequests, dispute, proofLink, publicView, whatsappUrl };
