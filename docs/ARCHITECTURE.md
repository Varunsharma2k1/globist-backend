# Triptape backend — how the code maps to the HLD

The HLD ([triptape-hld.html](triptape-hld.html)) calls for a **modular monolith**:
one Node.js app, with each service as a module behind clear boundaries, plus
background workers. This codebase follows that layout. Every external
connection in the HLD is wired in already and **switches on when its env vars are set**.
Until then it falls back to a local stand-in, so anyone can clone and run it
with zero accounts.

```
npm install
cp .env.example .env      # fill only what you have
npm run dev               # API + chat sockets on :5001
npm run check:env         # which connections are live
curl localhost:5001/api/health/deps
```

## Layout

```
server/
├── src/
│   ├── config/env.js        ← the ONLY file that reads process.env
│   ├── app.js               ← builds Express (gateway middleware + module routers)
│   ├── server.js            ← HTTP + Socket.IO + workers; what runs on EC2/ECS
│   ├── infra/               ← our own data plumbing (one file per store)
│   │   ├── mongo.js           current primary store
│   │   ├── postgres.js        HLD primary (bookings/payments first)
│   │   ├── redis.js           cache-aside, counters, SET NX holds
│   │   ├── queue.js           BullMQ jobs (inline without Redis)
│   │   ├── storage.js         R2 presigned uploads / CDN URLs
│   │   ├── observability.js   Sentry + PostHog
│   │   └── logger.js
│   ├── integrations/        ← third-party APIs (one file per vendor)
│   │   razorpay · push (FCM) · sms (MSG91) · email (SES) · maps (Google)
│   ├── shared/              ← used by every module
│   │   ├── http.js            HttpError, asyncHandler
│   │   ├── cursor.js          cursor paging helpers used by every list
│   │   └── middleware/        auth (JWT) · requestId · rateLimit · idempotency · errorHandler
│   ├── modules/             ← one folder per HLD service (see ownership below)
│   │   └── index.js           route registry: [mountPath, router]
│   ├── workers/index.js     ← queue processors + periodic maintenance
│   └── seed/                ← demo data
├── db/postgres/migrations/  ← SQL migrations (npm run db:migrate)
├── test/                    ← node:test (npm test)
└── docker-compose.yml       ← optional local Mongo/Postgres/Valkey/MinIO
```

## Modules and owners

Each module can be built by a different person at the same time. Fill in the owner column.

| Module | HLD service | Mount | Store today | Owner |
|---|---|---|---|---|
| `auth` | Auth & users | `/api/auth` | Mongo | |
| `users` | Auth & users (profiles, wallet, wishlist) | `/api/users` | Mongo | |
| `feed` | Feed | `/api/feed` | Mongo + Redis cache | |
| `reels` | Reels & media (metadata, likes) | `/api/reels` | Mongo | |
| `media` | Reels & media (uploads, transcode) | `/api/media` | R2 + queue | |
| `engagement` | Engagement (views → counters) | `/api/engagement` | Redis → Mongo | |
| `search` | Search & explore | `/api/explore`, `/api/search` | Mongo, Google Places | |
| `trips` | Trips & agencies (trips, agencies, regions) | `/api/trips`, `/api/agencies`, `/api/regions` | Mongo | |
| `booking` | Booking (holds, inventory) | `/api/bookings` | Mongo → **Postgres next** | |
| `payments` | Payments (Razorpay, webhooks) | `/api/payments` | Mongo → **Postgres next** | |
| `notifications` | Notifications (push/SMS/email; likes/follows grouped, see below) | `/api/notifications` | Mongo + Redis windows + queue | |
| `reviews` | Agency reviews (comments; verified-traveller badge from bookings) | `/api/reviews` | Mongo | |
| `places` | Live map pins (tape counts per location; geocode cache) | `/api/places` | Mongo + geocoder | |
| `support` | Problem reports from the app | `/api/support` | Mongo | |
| `partners` | Contact details from the website's partner form | `/api/partners` | Mongo | |
| `admin` | The website's admin area: reviews, numbers, API request counts | `/api/admin` | Mongo | |
| `chat` | Chat and reel sharing (Socket.IO) | `/api/chat` + `/socket.io` | Mongo | |
| `health` | Ops | `/api/health` | — | |

### Rules that keep parallel work conflict-free

1. **Stay inside your module.** Routes, models and services for a feature live in `src/modules/<name>/`.
2. **Talk to other modules through their `*.service.js`**, never through their routes or private helpers. For example, `booking` calls `payments.service`, and `chat` calls `notifications.service`.
3. **Never read `process.env` outside `config/env.js`.** A new secret means adding it to `env.js` and `.env.example` in the same PR.
4. **Never call a vendor SDK directly.** Go through `integrations/` or `infra/`, which handle "not configured" and keep keys out of modules.
5. **Slow work goes on a queue**: `enqueue(QUEUES.X, name, data)`. Register its processor in `workers/index.js`.
6. **A new module** means its folder, one line in `modules/index.js`, a test in `test/`, and a row in the table above.
7. The only shared files (`app.js`, `modules/index.js`, `env.js`, `workers/index.js`) are each touched by a one-line diff, so merge conflicts stay trivial.

## Connection matrix

| Connection | Env vars | Without it (dev fallback) |
|---|---|---|
| MongoDB | `MONGO_URI` | in-memory DB, reseeded every restart |
| PostgreSQL | `DATABASE_URL` | disabled; `postgres.query` throws (money code must not silently skip) |
| Redis / Valkey | `REDIS_URL` | in-process Map; jobs run inline; single server only |
| Cloudflare R2 + CDN | `R2_*`, `CDN_BASE_URL` | files in `./uploads`, served at `/uploads` |
| Razorpay | `RAZORPAY_KEY_ID/SECRET/WEBHOOK_SECRET` | mock orders + `POST /api/payments/mock/confirm` |
| FCM push | `FIREBASE_SERVICE_ACCOUNT_*` | pushes logged |
| MSG91 SMS | `MSG91_*` | OTP logged |
| Amazon SES | `AWS_*`, `EMAIL_FROM` | email logged |
| Google Maps | `GOOGLE_MAPS_API_KEY` | `/api/search/places` returns 503 |
| Sentry / PostHog | `SENTRY_DSN`, `POSTHOG_API_KEY` | errors/events to the console |

## The HLD flows in code

**A · Watch the feed**: `GET /api/feed?cursor=&limit=` (logic in `modules/feed/feed.service.js`; the older `GET /api/reels` serves the same pages).
- **Paging:** 10 reels per page (max 30). Each page returns `nextCursor` = `"<createdAt ISO>_<_id>"`, and the `_id` part keeps the order exact when reels share a timestamp. Only playable tapes are listed.
- **Redis, in three parts:** a like never invalidates anything.

  | Key | What | File |
  |---|---|---|
  | `feed:index:v1` | IDs of the newest 1000 playable reels in feed order (sorted set, entries `"<ms>:<id>"`) | `feed/feedIndex.js` |
  | `reel:card:v1:{id}` | caption, video URLs, creator, agency (1 h TTL, no counts) | `reels/reelCards.js` |
  | `reel:cnt:v1:{id}` | live `likes`, `comments`, `views` (hash) | `reels/counters.js` |

  A warm page costs 0 Mongo queries for a guest. A signed-in user adds one `$in` on `Like` for `likedByMe` (read from a replica).
- **Hot key:** each API server keeps a 1 s in-memory copy of index reads, so the first pages (the same for everyone) are read from Redis about once a second per server, not once per request. A tape posted through that server clears the copy at once; other servers show it within a second.
- **Falls back to Mongo** (index `{status, createdAt, _id}`, pages cached 60 s) for an agency's feed, pages older than the newest `FEED_INDEX_SIZE` reels, or while the index is being refilled.
- **Fail open (availability over consistency):** `likedByMe` is left out if its query fails (the app keeps its own liked list); if Mongo is down, cached cards are still served (a page may be shorter). `remember()` runs one compute per key per server at a time, so an expired popular key causes one database query per server, not one per request.
- **Replica reads:** busy lists (feed fallback pages, `likedByMe`, comments, profile and agency grids, trending, stats) use `.read(READ_REPLICA)` (`infra/mongo.js`): they go to a secondary when one is up, spreading the load and staying readable during a primary failover. Card fills stay on the primary, so a just-ready reel is never mistaken for a deleted one.
- **One tape:** `GET /api/reels/:id` (Tape of the day, shared links) is served from the cached card plus live counts.
- **Keeping it in step:**
  - The transcode job and the create route call `feed.onReelReady`. Account deletion and the cleanup script call `feed.onReelsRemoved`.
  - Every 10 min the index is refilled from Mongo, which repairs anything a hook missed.
  - If the feed finds a reel gone from Mongo, it drops it from the index.
- **Counts:** likes, comments and views go to Redis, never `$inc` on the reel document. The worker's flush runs every 60 s and writes them to Mongo.
  - A like is one Redis round trip: a Lua script adds 1 only if the tape's hash exists (`hincrbyIfExists`, `infra/redis.js`), sent together with "mark dirty". A missing hash is first filled from Mongo (`HSETNX`), never created from a single field.
  - The flush recounts likes and comments from the `Like`/`Comment` rows at most once an hour per tape (a tape with millions of likes is a big count); in between it saves Redis's numbers. The live hash is corrected by the difference, so likes landing meanwhile survive. If a flush fails, its tapes go back in the dirty set.
  - Views exist only in Redis until flushed, so a Redis restart can lose up to a minute of views. A batch counts at most 5 views per tape; ids with no tape create no Redis keys.
  - **Fail open:** if Redis is down, `counters.read()` serves the reel's Mongo counts and `counters.bump()` falls back to `$inc` on the reel, so a like never fails because of the counter. The next recount fixes any drift. Dropped view batches are only logged.
  - The like and comment routes find the tape's owner from its cached card, so a like costs no Mongo read for the tape.
  - A repeat like reports at least 1 (the person has liked it), even if a concurrent bump hasn't landed yet.
  - **App** (`features/reels/likeSync.js`): the heart and count change instantly. Taps within 400 ms merge into one request (like → unlike sends nothing), there's one request per tape at a time carrying the latest choice, and network/5xx failures retry at 2 s, 5 s, 15 s, 30 s, 60 s and on app foreground. The like is undone only on a 4xx or after ~2 min.
- **App:** a feed that fits in one page loops as before. A longer one loads the next page 3 reels before the end.
- **App playback** (`features/reels/hooks/useReelPlayerPool.js`, `useReelPlayback.js`): the screen owns 7 video players (1 behind, the one on screen, 5 ahead). The one on screen buffers 10 s; the others only their first ~2 s (≤ 1.5 MB). Swiping away pauses the reel and rewinds it to 0:00, so it restarts from the beginning like Instagram. Android uses `surfaceType="textureView"` to stop the black/old-frame flicker at the start.
- **App warm-up** (`features/reels/reelsWarmup.js`, started by `BottomTabNavigator` 1.5 s after the tabs appear): fetches feed page 1, prefetches 3 covers, and makes a paused player for reel 1 (first ~2 s). The Reels tab adopts the page (`useReelsFeed`) and the player (`useReelPlayerPool`), so it opens with no spinner and reel 1 plays at once. Expires after 5 min; skipped once the tab has opened; Data Saver skips the video.
- **Speed to do:** media is served from the `r2.dev` URL, which Cloudflare never caches (~0.7 s to first byte, rate-limited). Put a custom domain on the R2 media bucket and point the media base URL at it.
- **All reels changes with diagrams** (watching, posting, likes, comments, and the proposed For You order): [`docs/reels-recommendation.html`](reels-recommendation.html).
- **Views:** a tape on screen for 3 s is queued and sent in batches every 10 s to `POST /api/engagement/batch`.
- **Home map numbers** (`GET /api/reels/stats`): the worker recounts them every 5 min (`refreshTapeStats`), so no request waits on the full count.
- **Tests:** `npm test` runs on the in-memory fallback. CI also runs `test/feed*.test.js` on a real Valkey via `TEST_REDIS_URL` (`test/reelsScale.test.js` runs on it too when given the same variable).

**B · Upload a reel**:
1. `POST /api/media/upload-url` returns a presigned R2 PUT.
2. The app PUTs the bytes straight to that URL.
3. `POST /api/media/reels` creates the reel as `processing`. Safe to retry: one uploaded file makes at most one tape (unique index on `rawKey`), so a retry after a lost reply returns the same tape (200). The app retries this step with the same key (`api/media.js`).
4. The `transcode` job runs FFmpeg. It makes one 1080p MP4 (the file the app plays: the short side scaled to 1080, never upscaled, H.264 CRF 20 capped at 8 Mbit/s, ≤ 30 fps, HDR tone-mapped to SDR), HLS at 240/480/720/1080p, and a full-size first-frame thumbnail. Without FFmpeg (local dev) it passes the original through and logs a warning. The reel is then `ready`.
5. The app polls `GET /api/media/reels/:id/status` until it is ready.
   - Each transcode job has the id `transcode-<reelId>`. Every minute the worker re-queues reels still `processing` after 15 min (and under a day old), e.g. after a Redis restart emptied the queue (`requeueStuck`). A job that is only waiting keeps its id, so BullMQ skips the duplicate.
6. **App side** (`features/postReel/uploadQueue.js`, `components/UploadProgressBanner.js`): tapping Post goes straight back to Home. The upload runs in a small store outside any screen, and a banner at the top shows the thumbnail and "Posting… N%" (bytes sent / total), then "Finishing up…" while transcoding, then "Your tape is posted!". On failure it shows Retry and ✕. Tapes are queued: one uploads at a time, up to 5 wait. The same progress shows as a status-bar notification (`postReel/uploadNotification.js`, expo-notifications, local only so it works in Expo Go): one notification with a fixed id updated in place, throttled to 1 update/s and 5 % steps (Android drops apps that post more than ~5/s), on a quiet LOW-importance channel; a failed one says "Tap to try again" and the tap retries. The queue lives in memory, so closing the app mid-upload loses it.

The old `POST /api/reels/upload` (multer) still works until the app moves over.

**C · Book and pay**: `POST /api/bookings` with `pay: true` and an `Idempotency-Key` header.
1. A seat hold is taken with `SET NX EX 600`.
2. The booking is created as `pending`, and a Razorpay order is made from the server-side price.
3. The app opens Checkout.
4. `POST /api/payments/webhook` (HMAC-verified) or `POST /api/payments/verify` sets the booking to `confirmed`. This step is idempotent.
5. `BookingConfirmed` is enqueued and the user gets a push.
6. Expired holds are cancelled by the maintenance job.

Without `pay: true` the legacy instant-confirm flow still runs, so the current app keeps working.

**Auth sessions** (`modules/auth/session.service.js`):
- **Access token:** a JWT carrying `{userId, sid}`, valid 15 min (`ACCESS_TOKEN_TTL_SEC`). It is HS256 with the issuer and audience checked.
- **Refresh token:** an opaque `<sessionId>.<256-bit secret>`. It is stored as a SHA-256 hash in the `sessions` collection and **rotated on every use**.
- **Expiry:** sliding 90 days (`REFRESH_TOKEN_TTL_DAYS`), with a hard cap of 1 year (`SESSION_MAX_DAYS`).
- **Reuse detection:** replaying a refresh token that was already rotated (outside a 60 s grace window) revokes the session.
- **Revoking** a session (logout, logout-all, theft) writes `auth:revoked:<sid>` to the cache, so its access tokens die immediately, and disconnects its chat sockets.
- **Routes:** `POST /auth/refresh`, `POST /auth/logout`, `POST /auth/logout-all`, `GET /auth/sessions`, `DELETE /auth/sessions/:id`.
- **Rate limits:** login is limited per IP and per email; chat sends per user (see Chat).
- **App side:** tokens live only in SecureStore (`mobile/src/api/tokenStore.js`), and the API client refreshes them silently.
- **Rule:** any future password change must call `sessions.revokeAllForUser(userId, { exceptSid })`.

**Notifications (likes & follows grouped)** (`modules/notifications/grouped.js`). Availability over consistency: a like never fails because of its notification.
1. The like/follow request calls `groupEvent()`: one `SET NX EX` on `notif:window:<user>:<group>`. Only the first event in a window enqueues a `notify-groups` job, delayed `NOTIFY_BATCH_MS` (default 10 s). Errors are swallowed (fail open).
2. The job deletes the window key, reads the current state (the tape's live like count and newest 3 likers, or today's new followers), and upserts **one** row per `(user, groupKey)` (unique index). The row goes back to unread and to the top (`lastActivityAt`).
3. A push goes out only when a new threshold is reached: 1, 10, 25, 50, then doubling (100, 200, 400…). `pushedTier` is updated with `WHERE pushedTier < tier`, so a retried job never pushes twice.
4. Like milestones and "taking off 🔥" are checked here, once per batch, not on every like. Milestones are inbox-only; the grouped push covers that moment.
5. Groups: likes per tape (`like:<reelId>`), comment likes per comment (`clike:<commentId>`), follows per UTC day (`follow:<yyyy-mm-dd>`). Comments, replies, bookings and plans stay one row each (`record()`).

**Comments (Instagram-style)** (`modules/reels/engagement.service.js`, `comment.model.js`, `commentLike.model.js`). Availability over consistency again:
1. **Posting is idempotent.** The app makes a `clientId` before sending and shows the comment at once as "Posting…". Retries (2, 5, 15, 30, 60 s) reuse that id, and the unique index `{user, clientId}` makes sure a retry never creates a second comment.
2. **One level of replies**, like Instagram. A reply to a reply is attached to the top comment. `replyCount` on the parent is a `$inc`, so "View N replies" needs no count query.
3. **Comment likes** are one `CommentLike` row per (user, comment), a unique index, so a double tap can't count twice. `likes` on the comment is a `$inc`. Likes are grouped into one notification per comment.
4. **Paging uses a cursor** (`<createdAt>_<_id>`), not page numbers, so new comments arriving never shift or repeat a page. Top comments are newest first; replies oldest first. Every other list pages the same way (see *Paging* below).
5. **Deleting** removes the comment, its replies and their likes, and lowers the tape's count by the number removed.
6. **Routes:** `GET/POST /reels/:id/comments`, `GET /reels/comments/:id/replies`, `PUT/DELETE /reels/comments/:id/like`, `DELETE /reels/comments/:id`.

**Chat**: Socket.IO at `/socket.io`, with JWT in `auth.token` and per-user rooms. The Redis adapter switches on with `REDIS_URL`, so it works across many instances. Offline recipients get an FCM push.

- **Presence (online status):** stored in Redis when `REDIS_URL` is set (`presence:u:<userId>` hash per server, `presence:all` sorted set), renewed every 30 s and expiring after 90 s, so it is correct across instances and a crashed instance's users drop off on their own. Without Redis it is in memory on one server. Online/offline events and `presence:query` answers go only to people you have a 1:1 chat with.
- **Send rate limit:** at most `RATE_LIMIT_CHAT_MAX` (30) messages per `RATE_LIMIT_CHAT_WINDOW_SEC` (10 s) per user, shared by the socket and REST send paths; over it the send fails with 429 / "too fast". Sharing a tape to many chats is capped separately (max recipients).
- A reel card in a message carries `mediaUrl`, so the app can start downloading the video before you tap it.
- Share-sheet search (`GET /chat/share-targets?q=`) joins follows to users in the database (`$lookup`), so it finds anyone you follow, not only the first page.

**Paging (cursor)** (`shared/cursor.js`). Every list that can grow uses the same pattern:
1. The cursor is the date and `_id` of the last row the app has (`"<dateISO>_<id>"`). The next page is "rows after this one", which the index finds directly, so page 500 costs the same as page 1.
2. We fetch `limit + 1` rows. If the extra row exists there is another page, and the answer carries `nextCursor` (`null` means the end). No `COUNT` query.
3. Ties on the same millisecond are broken by `_id`, so no row is skipped or shown twice.

| List | Endpoint | Sorted by | Page |
|---|---|---|---|
| Reel comments · replies | `GET /reels/:id/comments?before=` · `/reels/comments/:id/replies?after=` | `createdAt` | 30 · 20 |
| Chat messages | `GET /chat/conversations/:id/messages?before=` | `createdAt`, newest first | 30 |
| Inbox chats | `GET /chat/conversations?cursor=&limit=` | `updatedAt` | 30 |
| Notifications | `GET /notifications?paged=1&cursor=` | `lastActivityAt` | 30 |
| Community posts | `GET /communities/:slug/posts?paged=1&sort=new\|trending&cursor=` | New: `createdAt` · Trending: `trendingAt` (posting time + vote boost, see `communities.trending.js`), newest first | 20 |
| Post comments | `GET /communities/posts/:id/comments?after=` | `createdAt`, oldest first | 30 |

- **Old app builds keep working:** without `paged=1` (or `cursor`/`limit` for chats) each endpoint answers in its old shape.
- **The app keeps a saved copy** of the first page of each inbox list (and the latest 30 messages of 25 chats) and shows it at once, then refreshes quietly. Saved copies are per account and are deleted on sign-out.
- **One-off repair:** old notifications without `lastActivityAt` sort wrongly. Run `node scripts/backfill-notification-activity.js --dry-run`, then without `--dry-run`.

## Running the pieces

| Command | What |
|---|---|
| `npm run dev` | API + sockets (+ jobs inline when there's no Redis) |
| `npm run worker` | separate worker process (needs `REDIS_URL`) |
| `RUN_WORKERS_IN_API=true npm start` | HLD Tier 1: API + worker on one box |

**Where background jobs run** (`workers.queuesFor` in `src/workers/index.js`):

| Setup | API process | Worker process |
|---|---|---|
| No `REDIS_URL` | every job, inline | — (refuses to start) |
| Redis + R2 | none | every queue |
| Redis, no R2 | `transcode` only (uploads are on the API's own disk) | every queue except `transcode` |
| `RUN_WORKERS_IN_API=true` | every queue | every queue it can (BullMQ hands each job to one of them) |

Check `GET /api/health/deps` → `workers.heartbeat`. The maintenance job writes the heartbeat every 60 s. If it says `stale` or `no heartbeat`, the worker service is down: uploads stay `processing` and views stop being saved. `workers.transcodeQueue` shows any backlog.
| `npm run db:migrate` | apply Postgres migrations |
| `npm test` | smoke tests |
| `docker compose up -d` | local Mongo/Postgres/Valkey/MinIO |

## Next steps (in HLD order)

1. **R2 for uploads.** Set `R2_*` and point the app's post-reel flow at `/api/media/*`.
2. **Hosting.** Runs on Render from `render.yaml`, which defines three services:
   - `triptape-api`: Docker web service.
   - `triptape-redis`: Key Value, `noeviction` so queued jobs are never dropped.
   - `triptape-worker`: the same image, running `node src/workers/index.js`. It copies its secrets from the API with `fromService`.

   Move to EC2/ECS (Tier 1) when traffic needs it; the image is the same.
3. **Bookings and payments to Postgres.** The schema is in `db/postgres/migrations/001_init.sql` (slots, bookings, payments, ledger, outbox). Swap the booking and payments services to `infra/postgres.tx` with `UPDATE trip_slots SET seats_left = seats_left - n WHERE seats_left >= n`.
4. **Redis in production** (done in `render.yaml`). It holds shared caches, rate limits, holds and BullMQ jobs. A Redis outage degrades gracefully: `remember()` falls back to the database, and rate limits fail open. Seat holds and idempotency still need Redis.
5. **Outbox relay worker**, then feed fan-out and the search indexer on the `events` queue.
