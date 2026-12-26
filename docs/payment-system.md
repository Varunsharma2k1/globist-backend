# Payment system

How TripTape takes money with Razorpay, holds seats while people pay, and
refunds. Read this before you change anything under `src/modules/payments`,
`src/modules/booking/trip*.js` or `src/modules/stays/stays.pay*.js`.

There are two booking flows, kept separate:

| Flow | What is booked | How it can be paid |
|---|---|---|
| **Trips** (`booking/`) | seats on an agency trip's departure | in full now, or a minimum now and the balance later |
| **Stays** (`stays/`, the "Booking.com" flow) | beds/rooms for some nights | pay at property (nothing online), in full online, or a deposit online + the rest at the property |

Both flows share one payment engine (`payments/`). Each flow decides **what**
to charge. The engine handles **how** the money moves and what happens when
things go wrong.

The rules that everything else follows:

1. **Money only counts once Razorpay has it.** A success screen in the app
   proves nothing. A booking is confirmed only when a capture is recorded,
   from the signed checkout callback (which we re-check with Razorpay), a
   signed webhook, or reconciliation.
2. **Every amount is worked out on the server, in integer paise.** The app
   never sends a price, and there is no floating-point money.
3. **Every step can run twice.** Double taps, duplicate webhooks and retries
   after a crash change nothing the second time.
4. **Nothing is lost if a server dies.** Each step leaves a record that a
   background job can pick up and finish.

---

## 1. Overall architecture

```mermaid
flowchart LR
  App["Mobile app<br/>(Razorpay Checkout)"] -->|book / pay / cancel| API
  RZP["Razorpay"] -->|signed webhooks| API
  API -->|orders, captures, refunds| RZP

  subgraph API["API (stateless, any number of copies)"]
    BookingCode["Trips: booking.create, tripPayments<br/>Stays: stays.public, stays.payments"]
    Engine["payments.service<br/>refunds.service<br/>webhooks.service"]
    Gateway["integrations/razorpay<br/>(circuit breaker)"]
    BookingCode -->|open a payment| Engine
    Engine -->|apply captured money| BookingCode
    Engine --> Gateway
  end

  API --> DB[("MongoDB<br/>bookings, payments, refunds,<br/>webhook events, ledger")]
  Worker["Worker (every minute)<br/>reconcile.service"] --> DB
  Worker --> RZP
```

### Who owns what

| Module | Owns |
|---|---|
| `integrations/razorpay.js` | The only code that talks to Razorpay: orders, fetches, capture, refunds, signature checks, and the circuit breaker. Mock mode when there are no keys. |
| `payments/payment.models.js` | `Payment`, `PaymentAttempt`, `Refund`, `WebhookEvent`, `LedgerEntry`. |
| `payments/payment.states.js` | The payment state machine and the only function that changes a payment's status (`move`). |
| `payments/payments.service.js` | Opening payments and Razorpay orders, handling a gateway payment from any source (`recordGatewayPayment`), handing captured money to the booking, and refunding what the booking can't use. |
| `payments/refunds.service.js` | Every refund: idempotency, reserving the amount, sending, retrying, and adopting a refund Razorpay already has. |
| `payments/webhooks.service.js` | Checking, storing, processing and retrying webhooks. |
| `payments/reconcile.service.js` | The background jobs (`runJobs`) and the books check (`audit`). |
| `payments/adapters.js` | Routes captured money and refund updates to the right flow (trip or stay). |
| `booking/tripPaymentPolicy.js` | Trip payment terms: minimum, balance due date, cancellation refund. Pure functions, unit-tested. |
| `booking/tripPayments.js` | The trip side: plans, checkout, applying money, cancelling, holds, balance reminders, overdue balances. |
| `booking/booking.create.js` | Making a trip booking: price, points, seats, hold. |
| `booking/seats.js` | Taking and returning seats atomically. |
| `stays/stays.paymentPolicy.js` | Stay payment modes and deposit maths. |
| `stays/stays.payments.js` | The stay side: plans, checkout, applying money, expiry, refunds. |
| `admin/admin.payments.js` | The reconciliation report, failed refunds and dead webhooks (with retry), and admin refunds. |

---

## 2. Trip payment terms (`tripPaymentPolicy.js`)

The **minimum upfront per seat** is the strictest of these:

| Rule | Default |
|---|---|
| Price slab (per-seat price) | up to ₹5,000: 40% · ₹5,001–8,000: 30% · ₹8,001–12,000: 20% · above: 20% |
| Days to departure | more than 30: the slab only · 15–30: 50% · 7–14: 80% · 0–6: 100% |
| Agency minimum % | the trip's `paymentPolicy.minUpfrontPercent` |

The minimum is then raised to at least the fixed advance per seat,
`max(₹2,000 platform floor, agency supplierAdvancePerSeat)`, and capped at
the seat's total. It is rounded **up** to a whole rupee, then multiplied by the
number of seats.

Only **full payment** is offered when partial payment is off, the trip
requires full payment, any rule asks for 100%, or the balance would be due in
less than 24 hours.

- **Balance due:** `balanceDueDays` (default 7) before departure, at 23:59:59 IST.
- **Cancellation refund:** from the cancellation tiers (default 30+ days: 100%,
  15–29: 50%, 7–14: 25%, under 7: 0%). The fee is
  `ceil(payable × (100 − refund%) / 100)` and the refund is
  `max(0, paid − already refunded − fee)`. If the agency cancels, everything
  paid is refunded.
- **Overdue balance:** after `graceHours` (default 24), the booking's own rule
  applies. `cancel` cancels it **with** the cancellation tiers; `notify` only
  tells the traveller.

Agencies set their rules per trip (`trip.paymentPolicy`, validated in
`agencyPortal.validate.js`). Departure rules can only make the minimum
stricter, never looser. Platform defaults can be changed with the
`TRIP_PAYMENT_DEFAULTS` environment variable (JSON).

**Snapshot:** every booking stores the resolved rules and the quote in
`paymentPlan.policy`. Later changes by the agency or the platform never touch
existing bookings.

---

## 3. Trip booking, paid in full

```mermaid
sequenceDiagram
  participant App
  participant API
  participant DB as MongoDB
  participant RZP as Razorpay

  App->>API: POST /bookings {tripId, checkIn, adults, paymentOption: "full"}
  API->>DB: take seats (one atomic update, only if enough are left)
  API->>DB: save booking: pending, holdExpiresAt = now + 10 min, paymentPlan
  API->>DB: Payment (created)
  API->>RZP: create order (amount in paise)
  API-->>App: booking + checkout {orderId, amount, keyId}
  App->>RZP: Razorpay Checkout (UPI / card)
  RZP-->>App: {payment_id, order_id, signature}
  App->>API: POST /payments/verify
  API->>API: check the signature (HMAC)
  API->>RZP: fetch the payment (what really happened?)
  API->>DB: Payment captured + ledger entry
  API->>DB: booking confirmed, paid = payable, outstanding = 0
  API-->>App: confirmed
  RZP-->>API: webhook payment.captured (later, maybe twice)
  API->>DB: already done: nothing changes
```

If the app never calls `/verify` (it crashed, or the phone lost signal), the
webhook does the same work. If the webhook is lost too, the hold-expiry job
asks Razorpay before it releases the seats (see section 10).

---

## 4. Trip booking, part payment now + balance later

```mermaid
sequenceDiagram
  participant App
  participant API
  participant RZP as Razorpay

  App->>API: POST /bookings/quote
  API-->>App: minimum, full amount, balance due date, options
  App->>API: POST /bookings {paymentOption: "minimum"}
  API-->>App: checkout for the minimum
  App->>RZP: pays the minimum
  RZP-->>API: captured (callback / webhook)
  API->>API: booking confirmed, outstanding = payable − minimum
  Note over API: reminders 3 days and 1 day before the due date
  App->>API: POST /bookings/:id/checkout {amountPaise?}
  API->>API: between ₹500 and what is outstanding, never more
  API-->>App: checkout for the balance (window: 30 min)
  App->>RZP: pays
  RZP-->>API: captured
  API->>API: outstanding goes down; at 0 the booking is "paid"
  Note over API: if two payments together overshoot, the extra is refunded automatically
```

---

## 5. Booking with nothing paid upfront (stays)

```mermaid
sequenceDiagram
  participant App
  participant API
  participant RZP as Razorpay

  App->>API: POST /stays/:id/book
  alt pay at property
    API->>API: beds taken, booking confirmed, nothing charged
    API-->>App: confirmed (pay the host on arrival)
  else deposit or full online
    API->>API: beds held, booking pending, Payment opened
    API-->>App: checkout (deposit % or full amount)
    App->>RZP: pays
    RZP-->>API: captured
    API->>API: confirmed; deposit: payAtProperty = the rest
  end
```

Stays never use card pre-authorisations. A Razorpay authorisation lapses
after a few days, far too soon for a stay booked weeks ahead. A deposit
protects the host instead.

---

## 6. Seat reservation and expiry

The pending booking **is** the reservation. It records the seats it took
(`seatsReserved`, `departureStart`) and when its hold ends (`holdExpiresAt`).
There is no separate hold collection to keep in sync.

```mermaid
stateDiagram-v2
  [*] --> pending: seats taken atomically
  pending --> confirmed: minimum captured
  pending --> cancelled: hold ran out (no money found at Razorpay)
  pending --> cancelled: traveller gave up
  cancelled --> confirmed: money arrived late AND seats still free
  confirmed --> cancelled: traveller / agency / overdue balance
  confirmed --> completed: trip ended
  note right of cancelled
    Seats go back exactly once: the booking's
    seatsReserved is zeroed in the same guarded
    write that claims them.
  end note
```

**Taking seats.** This is one MongoDB update:
`{ departures: { $elemMatch: { start, seatsLeft: { $gte: n } } } } → $inc: { seatsLeft: -n }`.
MongoDB runs it atomically on the trip document, so two people can never take
the last seat. It is the MongoDB version of `SELECT … FOR UPDATE` +
`UPDATE`, with no lock held between them. The test suite races 2,000 travellers
for 100 seats: exactly 100 holds are made.

**Releasing seats.** The worker runs `tripPayments.expireHolds` every minute.
For each pending booking past its hold, it first asks Razorpay whether any
payment on its order succeeded (a missed webhook). Only then does it cancel
the booking (`hold_expired`) and return the seats and referral points.

**Money after expiry.** If a capture arrives for an expired hold, the booking
is revived when the seats are still free (taken again with the same atomic
update). Otherwise the whole amount is refunded (`unapplied`).

---

## 7. Razorpay payment lifecycle (`Payment.status`)

```mermaid
stateDiagram-v2
  [*] --> created: Payment saved
  created --> pending: Razorpay order made
  pending --> failed: attempt failed
  failed --> pending: retry on the same order
  pending --> authorized: bank approved
  authorized --> captured: we capture (or auto-capture)
  pending --> captured
  failed --> captured: a later attempt worked
  pending --> expired: window over (after asking Razorpay)
  expired --> captured: money arrived late (applied or refunded)
  captured --> refund_pending: refund asked
  refund_pending --> partially_refunded
  refund_pending --> refunded
  partially_refunded --> refund_pending
  refund_pending --> captured: refund failed for good
  refunded --> [*]
```

`payment.states.move()` is the only code that changes a status. It is a
compare-and-set (`{ _id, status: <what we read> }`), so a move that is not in
the table, or one that loses a race, writes nothing. Every move is appended to
`history` (who, when, and from what source: api, checkout, webhook,
reconcile or expiry).

Each attempt (each Razorpay `pay_…` id) is its own `PaymentAttempt` with its
own status and error. A booking can have many attempts, and only the first
capture counts. A second successful payment on the same order is refunded in
full (`duplicate`).

---

## 8. Webhook processing

```mermaid
flowchart TD
  A["POST /api/payments/webhook<br/>(raw body, before the JSON parser)"] --> B{"HMAC of the raw body<br/>= x-razorpay-signature?"}
  B -- no --> X["400, nothing stored"]
  B -- yes --> C["Store WebhookEvent<br/>unique eventId"]
  C -- "duplicate eventId" --> D["200 {duplicate: true}<br/>nothing else"]
  C -- new --> E["Process now<br/>(claim: lockedUntil)"]
  E -- ok --> F["status processed<br/>200"]
  E -- error --> G["status failed, retry with backoff<br/>(still 200: the event is ours now)"]
  G --> H["Worker retries due events"]
  H -- "10 failures" --> I["status dead:<br/>admin sees it, can retry"]
```

- **Duplicates:** the unique `eventId` drops repeat deliveries. Even a "new"
  event about something already handled is harmless, because every handler is
  idempotent.
- **Out of order:** a `payment.failed` that arrives after `payment.captured`
  cannot move a captured payment back (state machine). A refund event that
  arrives before we saved the refund id is matched by `notes.refundId`.
- **Payment events:** `payment.authorized`, `payment.captured`,
  `payment.failed` and `order.paid` all go to `recordGatewayPayment`, the same
  function the checkout callback and reconciliation use.
- **Refund events:** `refund.created`, `refund.processed` and `refund.failed`
  go to `refunds.onGatewayRefund`.

---

## 9. Refund lifecycle (`Refund.status`)

Retries wait 2, 4, 8 … minutes (at most 6 hours between tries).

```mermaid
stateDiagram-v2
  [*] --> pending: recorded, amount reserved
  pending --> processing: Razorpay accepted it
  pending --> processed: Razorpay processed it at once
  processing --> processed: refund.processed or hourly check
  pending --> pending: error, retry with backoff
  processing --> pending: Razorpay says failed: send again
  pending --> failed: 8 attempts used up
  failed --> processed: processed late, counted once
  processed --> [*]
  failed --> [*]: admin retry makes a new refund
```

A refund is **never** marked done because Razorpay accepted it. Only
`refund.processed`, or polling Razorpay, does that.

Double refunds are blocked three ways:

1. **Idempotency key, unique in the database.** For example
   `cancel:<booking>:<payment>`, `apply:<payment>`, `duplicate:<pay_id>`,
   `admin:<payment>:<key>` or `retry:<refund>`. Asking twice returns the
   first refund.
2. **A reservation on the payment.** One guarded update adds the amount to
   `amountRefundPending`, and only while
   `captured − refunded − pending ≥ amount`. The total can never exceed what
   was captured.
3. **Adopting before re-sending.** Before sending (or re-sending after a
   crash), we list the payment's refunds at Razorpay and adopt the one that
   carries our refund id instead of creating a second.

Reasons: `cancellation` and `admin` are money the booking used. `excess`
(overpaid), `unapplied` (booking gone) and `duplicate` (paid twice) are money
it never used.

---

## 10. Failure recovery and reconciliation

```mermaid
flowchart TD
  W["Worker: reconcile.runJobs() every minute"] --> J1["Webhooks: retry failed,<br/>pick up any a crash left"]
  W --> J2["Apply: captured payments whose<br/>booking update didn't finish (needsApply)"]
  W --> J3["Holds: ask Razorpay about the order,<br/>then release seats"]
  W --> J4["Payment windows: ask Razorpay,<br/>then expire"]
  W --> J5["Refunds: send due ones,<br/>poll processing ones"]
  W --> J6["Cancelled bookings whose refund<br/>was never asked for"]
  W --> J7["Balance reminders, overdue balances"]
  A["Hourly: reconcile.audit()"] --> M{"ledger = payments = bookings?<br/>safety indexes present?"}
  M -- no --> L["error log + admin report<br/>GET /api/admin/payments/reconciliation"]
```

Every job is a series of guarded updates, so several workers (or a worker and
the API) can run them at the same time.

### What happens when the server crashes

| Crash point | What's left behind | Who finishes it |
|---|---|---|
| After seats were taken, before the booking was saved | seats taken by nobody: undersold, never oversold | a known limitation (section 14) |
| After the booking was saved, before the order was made | pending booking without an order | `POST /bookings/:id/checkout` makes it, or the hold expires |
| After Razorpay captured, before we heard | nothing on our side | the webhook, or the hold/window job asking Razorpay |
| After the capture was recorded, before the booking was updated | `Payment.needsApply = true` | the apply job (every minute) |
| While processing a webhook | `WebhookEvent` failed or received | the webhook job |
| After the refund was recorded, before Razorpay was asked | `Refund` pending | the refund job |
| After Razorpay made the refund, before we saved the answer | `Refund` pending | the refund job adopts the Razorpay refund (no second refund) |
| After a cancel, before its refund was recorded | `booking.refund.status = pending` without a Refund | the cancellation-refunds job |

### Delayed or missing webhooks

The checkout callback (`/verify`) is the fast path, and the webhook is the
authority. If both are missing, the jobs that close windows and release holds
**first ask Razorpay for every attempt on the order**. If Razorpay can't be
reached, they wait (up to 15 minutes past the window) instead of releasing
seats that may have been paid for. Money that still arrives later is applied
or refunded, never lost.

---

## 11. Transactions and locking

**No multi-document transactions, by design.** Each step changes one
document, atomically and conditionally. The steps are ordered so that a crash
between two of them leaves a state a job can finish. Why:

- Every booking for a departure updates the same trip document. A
  transaction around "take seats + save booking + make an order" would hold
  that hot document while we wait on Razorpay over the network.
- Each single-document update is atomic in MongoDB without a transaction.
- It works the same on a standalone MongoDB (tests, local development) and a
  replica set (production).

| Where | Kind | How |
|---|---|---|
| Taking seats (`seats.reserve`) | pessimistic, the database's own row lock for one update | `$elemMatch seatsLeft ≥ n` + `$inc` in one update |
| Returning seats (`seats.release`) | claim first | zero `booking.seatsReserved` only if it still has the count, then `$inc` |
| Payment status (`states.move`) | optimistic | compare-and-set on `status`, `version` incremented, retried if it changed |
| Applying money to a booking | optimistic | the update matches the `status` and `outstandingPaise` just read, and `applied.payment ≠ this payment` |
| Cancelling | optimistic | matches `status: confirmed` and the `amountPaidPaise` the refund was based on |
| Refund amount | guarded reservation | `$expr: captured − refunded − pending ≥ amount` |
| Webhooks, refunds | claim with a lease | `lockedUntil` so two workers never process one at once |
| Side effects of confirming | claim once | `confirmedEffectsAt` set only if missing |

No Redis locks are used for money. The old Redis "one hold per user" lock was
replaced by a unique index (`one_pending_hold`), because the database enforces
it even when Redis is down or empty.

**Concurrent payments on one booking.** The `one_open_payment` index allows
only one open payment per booking and stage. Two "pay balance" taps get the
same order. A changed amount closes the old payment first. If two payments
are captured anyway (an old order paid late), the second one only applies up
to what's outstanding, and the rest is refunded automatically (`excess`).

---

## 12. Idempotency at every level

| Level | Guard |
|---|---|
| `POST /bookings` | `Idempotency-Key` header (or `clientKey`), stored on the booking under the unique index `client_key_unique`, plus the cached response |
| One unpaid hold per departure | unique partial index `one_pending_hold` (user, trip, date, pending) → 409 `HOLD_EXISTS` |
| Opening a payment | unique partial index `one_open_payment`. A balance payment also takes `Idempotency-Key` (unique per user). |
| Razorpay order | made once per payment (`razorpayOrderId` saved by compare-and-set) |
| Gateway payment | `PaymentAttempt.razorpayPaymentId` unique. A capture is recorded once (`Payment.razorpayPaymentId` set by compare-and-set). |
| Applying money | `paymentPlan.applied` holds the payment id, written in the same update as the money |
| Webhook | `WebhookEvent.eventId` unique |
| Refund | `Refund.idempotencyKey` unique, reservation once per refund, adopted at Razorpay by `notes.refundId` |
| Ledger | `LedgerEntry (type, ref)` unique: a capture or refund is written once |

---

## 13. Data model (MongoDB)

All amounts are integer paise.

- **Booking** (trips) gets `paymentPlan`.
  - Frozen when the booking is made: `option`, `payablePaise`, `minimumPaise`,
    `dueNowPaise`, `balanceDueAt`, and `policy` (the snapshot).
  - Running totals: `amountPaidPaise`, `outstandingPaise`,
    `amountRefundedPaise`, `applied[]`.
  - Also: `refund` (the cancellation refund summary), `clientKey`,
    `confirmedEffectsAt`.
- **StayBooking** gets `paymentPlan`: `mode`, `depositPercent`, `totalPaise`,
  `dueNowPaise`, `payAtPropertyPaise`, `amountPaidPaise`,
  `amountRefundedPaise`, `applied[]`.
- **Payment**: one per amount we ask for.
  - What it is for: `kind`, `booking`, `stage` (initial or balance), `option`,
    `amount`, `expiresAt`.
  - Status and Razorpay ids: `status`, `isOpen`, `razorpayOrderId`,
    `razorpayPaymentId`.
  - Money: `amountCaptured`, `amountRefunded`, `amountRefundPending`.
  - Bookkeeping: `needsApply`, `appliedAmount`, `idempotencyKey`, `version`,
    `history[]`.
- **PaymentAttempt**: one per Razorpay payment id, with its status, method and
  error.
- **Refund**
  - What: `payment`, `booking`, `amount`, `reason`, `status`.
  - Guards: `idempotencyKey` (unique), `razorpayRefundId`.
  - Retries: `attempts`, `nextAttemptAt`, `lockedUntil`, `lastError`.
  - Flags: `processedLate`, `refused`. Plus `history[]`.
- **WebhookEvent**: `eventId` (unique), `type`, `entityId`, `payload`,
  `status`, `attempts`, `nextAttemptAt`, `lastError`.
- **LedgerEntry**: append-only (updates and deletes throw). Fields: `type`
  (capture or refund), `ref` (the Razorpay id), signed `amount`, `payment`,
  `refund`, `booking`, `user`.

Records are never overwritten silently. Statuses move only forward through
the state machines, every change is in `history`, and the ledger only grows.

---

## 14. APIs

Traveller endpoints need a login. Each user sees only their own bookings and
payments.

| Method and path | What it does |
|---|---|
| `POST /api/bookings/quote` | the payment terms for a trip, date and seats (minimum, full, balance due, options) |
| `POST /api/bookings` `{tripId, checkIn, adults, paymentOption}` | books a trip and holds the seats. Returns `checkout` when payment is needed. Accepts `Idempotency-Key`. |
| `POST /api/bookings/:id/checkout` `{amountPaise?}` | pay what's due: the first payment, or (part of) the balance |
| `GET /api/bookings/:id/payments` | the booking's money: paid, outstanding, due date, hold expiry, payments, refunds |
| `GET /api/bookings/:id/cancel-quote` | what cancelling now refunds |
| `PATCH /api/bookings/:id/cancel` `{expectRefundPaise?}` | cancel. Refused with `REFUND_CHANGED` if the refund changed since the quote. |
| `POST /api/stays/:id/book`, `POST /api/stays/bookings/:id/checkout`, `…/cancel` | the same for stays |
| `POST /api/payments/verify` `{orderId, paymentId, signature}` | the Checkout success callback |
| `GET /api/payments`, `GET /api/payments/:id` | payment history, and one payment with its attempts and refunds |
| `GET /api/payments/config` | gateway, public key id, and whether trips/stays are paid online. Never a secret. |
| `POST /api/payments/webhook` | Razorpay webhooks (no login, signature checked) |
| `POST /api/payments/mock/confirm` | without keys, on your computer or staging (never production): "the traveller paid" |
| `GET /api/admin/payments/reconciliation?hours=` | the books check |
| `GET /api/admin/payments/refunds/failed`, `…/webhooks/dead` | money that needs a person |
| `POST /api/admin/payments/refunds/:id/retry`, `…/webhooks/:id/retry` | try again (a refund retry asks Razorpay first) |
| `POST /api/admin/payments/:id/refund` `{amountPaise, key}` | a goodwill or partial refund, capped at what's left |

Agencies cancel through `PATCH /api/agency/bookings/:id/cancel`, which always
refunds everything paid.

---

## 15. Configuration

| Variable | Default | Meaning |
|---|---|---|
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` | blank | API keys. Blank = mock mode (nothing charged). Only the key id ever reaches the app. |
| `RAZORPAY_WEBHOOK_SECRET` | blank | the webhook signing secret. Without it, every webhook is refused. |
| `TRIPS_PAY_ONLINE` | false | trips are paid online when booking |
| `STAYS_PAY_ONLINE` | false | stays with no mode of their own are paid online in full |
| `PAYMENT_HOLD_MINUTES` | 10 | how long seats or beds are held while paying (2–60) |
| `BALANCE_PAYMENT_WINDOW_MINUTES` | 30 | how long a balance checkout stays open |
| `TRIP_PAYMENT_DEFAULTS` | blank | JSON overrides for the trip defaults in section 2 |
| `PLATFORM_FEE_PERCENT` | 0 | TripTape's fee, added to each seat |

On Render, the API holds the Razorpay secrets (`sync: false`), and the worker
copies them with `fromService`. The worker needs them for refunds and
reconciliation.

### Razorpay dashboard setup

1. Settings → API Keys: create **test** keys (`rzp_test_…`) first.
2. Settings → Webhooks → add `https://<api host>/api/payments/webhook` with a
   secret. Turn on these events: `payment.authorized`, `payment.captured`,
   `payment.failed`, `order.paid`, `refund.created`, `refund.processed`,
   `refund.failed`.
3. Settings → Payment capture: automatic capture is recommended. If it is
   off, we capture authorized payments ourselves.
4. Set the three keys on the API, deploy, then turn on `TRIPS_PAY_ONLINE` only
   after the app build that has Razorpay Checkout is out.

### Running it

- `npm start` runs the API, `npm run worker` the worker. Without Redis, the
  API runs the minute job itself.
- `npm test` runs everything. `test/payments.test.js` covers the 20 payment
  scenarios against a fake Razorpay (no network, no money).
  `test/tripPaymentPolicy.test.js` covers the policy maths.
  `test/stagingPayments.test.js` books and pays a trip on a server set up
  like staging.

### Testing payments on staging (the TripTape Test app)

Staging (`triptape-api-staging` in render.yaml) has `TRIPS_PAY_ONLINE` and
`STAYS_PAY_ONLINE` on, so every booking goes through checkout. No real money
moves there in either of its two modes:

| Staging has | What the tester sees | Works in |
|---|---|---|
| no Razorpay keys | a "Test payment" box: tap Pay and the booking confirms | the Test app, and Expo Go |
| Razorpay **test** keys (`rzp_test_…`) | the real Razorpay sheet. Pay with UPI ID `success@razorpay` (or `failure@razorpay` to try a failed payment), or a card from Razorpay's "Test Card Details" docs page | the Test app only (Razorpay is native code) |

Safety nets:
- The server refuses to start with **live** keys (`rzp_live_…`) anywhere but
  the real production server (`src/config/env.js`).
- `POST /api/payments/mock/confirm` answers 404 on the real production server.
- Staging has no worker or Redis, so the API runs the payment jobs (expired
  holds, refunds, reconciliation) every minute while it's awake. On the free
  plan it sleeps after 15 minutes idle; jobs catch up when it wakes.

---

## 16. Known limitations

- **A crash between taking seats and saving the booking leaks those seats**
  (undersold, never oversold). Fixing it needs a hold record written before
  the seat update, or a transaction. If it is ever seen, an admin can correct
  `seatsLeft`.
- **Razorpay Route** (paying agencies their share automatically) is not
  built. Payouts to agencies stay manual for now.
- **Each trip booking's seats must fit one departure.** Splitting a group
  across departures is not supported.
- **Pay-at-property stays refund nothing online**, because nothing was paid
  online. Any cancellation fee is between the guest and the host.
- **Stays made before this change** keep their old in-app refund records
  (`TT-RF-…`), handled by `stays.refunds.settle`.
