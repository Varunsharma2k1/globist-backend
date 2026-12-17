const mongoose = require('mongoose');

/**
 * Cursor pagination, shared by every list the app scrolls through (chats,
 * messages, notifications, comments, community posts…).
 *
 * Why cursors and not "page 2, page 3" (skip/offset)?
 *   - Offsets break when something new arrives: page 2 then repeats or
 *     skips rows. A cursor says "continue after THIS row", so it doesn't.
 *   - skip(5000) makes the database walk past 5,000 rows first. A cursor
 *     jumps straight there using the index, so page 500 is as fast as page 1.
 *
 * A cursor is "<date ISO>_<id>" of the last row the app has, e.g.
 *   "2026-12-17T10:00:00.000Z_6761a3f0c2b1e4a5d6f7a8b9"
 * The date is the column the list is sorted by (createdAt, updatedAt…);
 * the id breaks ties between rows saved in the same millisecond, so a page
 * never skips or repeats one. A bare ISO date (older app builds) still works.
 *
 * Every list returns { <items>, nextCursor }: nextCursor is null at the end.
 */

/** "<iso>_<id>" → { at, id } (id may be null). Unreadable → null = first page. */
function parseCursor(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  const [iso, id] = raw.split('_');
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  if (id && !mongoose.isValidObjectId(id)) return null;
  return { at, id: id || null };
}

/** The cursor that points at `row` (for the list sorted by `field`). */
function cursorOf(row, field = 'createdAt') {
  const at = row?.[field];
  if (!at || !row?._id) return null;
  return `${new Date(at).toISOString()}_${row._id}`;
}

/** Mongo filter: rows that come AFTER the cursor in a newest-first list. */
function olderThan(c, field = 'createdAt') {
  if (!c) return {};
  return c.id
    ? { $or: [{ [field]: { $lt: c.at } }, { [field]: c.at, _id: { $lt: c.id } }] }
    : { [field]: { $lt: c.at } };
}

/** Mongo filter: rows that come AFTER the cursor in an oldest-first list. */
function newerThan(c, field = 'createdAt') {
  if (!c) return {};
  return c.id
    ? { $or: [{ [field]: { $gt: c.at } }, { [field]: c.at, _id: { $gt: c.id } }] }
    : { [field]: { $gt: c.at } };
}

/** A safe page size from the query string: fallback when missing, never above max. */
function pageSize(raw, fallback, max = 50) {
  return Math.min(Math.max(parseInt(raw, 10) || fallback, 1), max);
}

/**
 * Runs a paged query. Asks for ONE extra row: if it comes back there's a
 * next page (no separate count query needed), and it's dropped.
 *
 * @param query  a Mongoose query, already filtered (with olderThan/newerThan)
 *               and sorted (by `field`, then _id, same direction)
 * @returns {{ rows: Array, nextCursor: string|null }}
 */
async function page(query, limit, field = 'createdAt') {
  const rows = await query.limit(limit + 1);
  const hasMore = rows.length > limit;
  const kept = hasMore ? rows.slice(0, limit) : rows;
  return { rows: kept, nextCursor: hasMore ? cursorOf(kept[kept.length - 1], field) : null };
}

module.exports = { parseCursor, cursorOf, olderThan, newerThan, pageSize, page };
