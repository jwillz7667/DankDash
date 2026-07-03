# 0011 — Scheduled ("schedule for later") orders

- Status: Accepted
- Date: 2026-07-02

## Context

Orders were immediate-fulfillment only. Product wants a DoorDash-style
"schedule for later": a customer picks a future delivery time at checkout and
the order is dispatched to a driver near that time instead of immediately.

Two hard constraints shape the design:

1. **Cannabis compliance is server-authoritative and time-sensitive.** MN sale
   hours (8:00 AM–2:00 AM America/Chicago, Minn. Stat. § 342.27) and the
   dispensary's own open hours must hold _at the time the sale/transfer
   occurs_. For a scheduled order that is the scheduled delivery instant, not
   the checkout instant — a 3 AM order for 10 AM delivery is legal.
2. **The order state machine is a single, guarded chokepoint.** Every status
   change goes through `OrderTransitionService.transition()` /
   `OrdersRepository.applyTransition`. `AUTH_BY_EVENT` is exhaustive over
   `OrderEventType`; forking the machine or adding a state is expensive and
   must be mirrored on iOS.

## Decision

**Schema.** Add one nullable column, `orders.scheduled_for timestamptz`
(migration 0022). `NULL` = ASAP (every historical row, the default). A partial
index `orders_scheduled_release_idx (scheduled_for) WHERE scheduled_for IS NOT
NULL AND status = 'ready_for_pickup'` backs the release scan and stays tiny.

**No new order state, no machine fork.** A scheduled order is a normal `placed`
order carrying `scheduled_for`. It flows through the existing lifecycle
unchanged. Only the single _automatic_ hop `ready_for_pickup → awaiting_driver`
is gated on time.

**Compliance evaluated at the scheduled instant.** `EvaluationContext` gains an
optional `scheduledFor`. `evaluateCart` routes the _time-of-sale_ rules —
hours and dispensary-license validity — to `saleTime = scheduledFor ?? now`,
while identity (age, KYC), place (geofence), and cart-quantity limits stay
pinned to `now`. Age at `now` is the stricter, fail-safe choice, and the
mandatory Veriff ID scan re-gates age at handoff. `evaluatedAt` records the
real checkout time; the hours rule's `details.localNow` records the scheduled
instant, so the snapshot is fully auditable. `COMPLIANCE_EVALUATION_VERSION` is
bumped. Checkout also enforces business bounds (1h ≤ lead ≤ 7d) with a typed
`ValidationError` before pricing/compliance work.

**Deferred dispatch via a time gate, not a queue.** The prep/dispatch lead is a
shared constant `SCHEDULED_DISPATCH_LEAD_MINUTES = 20` in `@dankdash/orders`
(no per-dispensary prep-time column exists yet). Two callers agree on it:

- `OrderDispatchQueueListener` (API): when an order enters `ready_for_pickup`,
  if `!isScheduledDispatchDue(scheduled_for, now)` it leaves the order parked
  in `ready_for_pickup` instead of firing `DISPATCH_QUEUE`.
- A new `scheduled-release` worker (30s cron): scans
  `listScheduledReadyDue(now + lead)` and fires `DISPATCH_QUEUE` via
  `applyTransition`, moving due orders to `awaiting_driver` where the existing
  5s dispatch tick picks them up. Concurrent transitions serialise under the
  row lock; the loser sees `ORDER_INVALID_TRANSITION` and skips (mirrors
  `dispatch.job.ts`'s `failOrder`).

**Presentation.** The vendor portal badges scheduled cards and sorts ASAP
before scheduled within a column. `checkout-web` shows an ASAP-default picker
with legal/lead-bounded slots (server re-validates). iOS surfaces the scheduled
time on order detail (display-only; the §10.4 checkout is in `checkout-web`).
The `order.accepted` notification confirms the window for scheduled orders.

## Consequences

- No state-machine change means iOS mirroring, `AUTH_BY_EVENT`, and the audit
  invariants are untouched — the smallest possible blast radius.
- A vendor who marks a scheduled order ready early does not strand a driver;
  the order simply waits in `ready_for_pickup` until due. If the vendor never
  marks it ready, it is never dispatched — correct (you cannot dispatch an
  unprepared order); vendor SLA for scheduled orders is out of scope here.
- The worker fires `DISPATCH_QUEUE` without an in-process `EventEmitter2`, so no
  `OrderTransitionedEvent` is emitted for that hop; the DB-polled dispatch tick
  is the consumer, so nothing is lost (same trade-off as the existing worker
  transitions). The portal's live update for that hop falls back to polling.
- Lead time is a flat 20-minute constant. When per-dispensary prep times land,
  thread the value through `@dankdash/orders` rather than scattering a second
  constant.
