import { ConflictError, NotFoundError, RepositoryError } from '@dankdash/types';
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  not,
  notExists,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { type Database } from '../client.js';
import { type OrderStatus } from '../schema/enums.js';
import { users } from '../schema/identity.js';
import {
  checkoutIdempotencyKeys,
  orderEvents,
  orderInventoryRestorations,
  orderItems,
  orders,
  orderStatusHistory,
  orderTransitionOutbox,
  type NewOrder,
  type NewOrderEvent,
  type NewOrderItem,
  type NewOrderStatusHistoryRow,
  type NewOrderTransitionOutboxRow,
  type Order,
  type OrderEvent,
  type OrderItem,
  type OrderStatusHistoryRow,
  type OrderTransitionOutboxRow,
} from '../schema/orders.js';
import { paymentTransactions } from '../schema/payments.js';
import { BaseRepository, newId } from './base.js';
import { CHECKOUT_PENDING_PROVIDER_REF_PREFIX } from './payments.repo.js';
import { isUniqueViolation } from './pg-errors.js';

/**
 * Predicate on `payment_transactions`: the order has an Aeropay charge that
 * Aeropay has not (yet, or ever) accepted. That is a checkout charge still carrying its
 * `pending:` placeholder ref (the HTTP call is in flight, or a crash left it
 * unattempted), or a charge that ended `failed` / `canceled`.
 *
 * Such an order must not be accepted by the vendor (M-4 regression): a
 * decline or unknown outcome after acceptance cannot move the order to
 * `payment_failed` any more, so it would be prepared and delivered unpaid.
 * A charge Aeropay already answered (`initiated` with the real ref, or
 * `authorized` / `settled`) does not block; a failure after acceptance is
 * then flagged for ops review by the webhook path (M-9).
 */
function unacceptedAeropayChargeFor(orderId: SQL): SQL {
  const pendingRef = `${CHECKOUT_PENDING_PROVIDER_REF_PREFIX}%`;
  return sql`${paymentTransactions.orderId} = ${orderId}
    AND ${paymentTransactions.provider} = 'aeropay'
    AND (
      (${paymentTransactions.status} = 'initiated' AND ${paymentTransactions.providerRef} LIKE ${pendingRef})
      OR ${paymentTransactions.status} IN ('failed', 'canceled')
    )`;
}

/**
 * Name of the global UNIQUE constraint on `orders.short_code` (declared inline
 * in 0000_init, so Postgres named it `<table>_<column>_key`).
 */
export const ORDERS_SHORT_CODE_CONSTRAINT = 'orders_short_code_key';

/** Primary key of `checkout_idempotency_keys` (user_id, idempotency_key), 0036. */
export const CHECKOUT_IDEMPOTENCY_KEY_CONSTRAINT = 'checkout_idempotency_keys_pkey';

/**
 * Attempts budget for {@link OrdersRepository.createWithUniqueShortCode}.
 * With 32^6 codes the per-attempt collision probability stays negligible for
 * years of volume; exhausting it means the generator or the table is broken.
 */
export const SHORT_CODE_MAX_ATTEMPTS = 8;

/** What a checkout `Idempotency-Key` resolved to: its order and its cart. */
export interface CheckoutIdempotencyMatch {
  readonly order: Order;
  readonly cartId: string;
}

/**
 * Vendor-portal queue projection — an order row enriched with the
 * customer's display name (joined off `users`) and a `COUNT(*)` of
 * `order_items` rows. Used by the portal's kanban-style queue view;
 * not authoritative state — every status flip still goes through
 * `applyTransition` against the unjoined `orders` row.
 */
export interface VendorQueueOrderRow extends Order {
  readonly customerFirstName: string | null;
  readonly customerLastName: string | null;
  readonly itemCount: number;
}

/**
 * Projection used by the vendor-portal payouts detail view — one row per
 * delivered order that contributed to a given payout window. Only the
 * fields the detail page renders are selected, so we avoid hauling the
 * full order row + compliance payload across the wire for every line.
 */
export interface VendorPayoutOrderRow {
  readonly id: string;
  readonly shortCode: string;
  readonly deliveredAt: Date;
  readonly subtotalCents: number;
  readonly totalCents: number;
  readonly discountCents: number;
  readonly customerFirstName: string | null;
  readonly customerLastName: string | null;
}

/**
 * Per-state timestamp columns on `orders`. Written only by
 * `applyTransition` via `STATUS_TIMESTAMP_COLUMN`; never by a patch.
 */
export type OrderStatusTimestampColumn =
  | 'placedAt'
  | 'paymentFailedAt'
  | 'acceptedAt'
  | 'rejectedAt'
  | 'preppingAt'
  | 'preparedAt'
  | 'awaitingDriverAt'
  | 'dispatchFailedAt'
  | 'driverAssignedAt'
  | 'enRoutePickupAt'
  | 'pickedUpAt'
  | 'enRouteDropoffAt'
  | 'arrivedAtDropoffAt'
  | 'idScanPendingAt'
  | 'deliveredAt'
  | 'returnedToStoreAt'
  | 'canceledAt'
  | 'disputedAt';

/**
 * Row patch a transition may carry: anything the event itself cannot
 * derive (driverId on DRIVER_ASSIGNED, canceledBy / cancelReason, the
 * Veriff scan ref + passed flag on ID_SCAN_PASSED/FAILED). The status,
 * `status_changed_at` and every per-state timestamp are owned by
 * `applyTransition` and are excluded at the type level.
 */
export type OrderTransitionPatch = Partial<
  Omit<
    NewOrder,
    'id' | 'createdAt' | 'updatedAt' | 'status' | 'statusChangedAt' | OrderStatusTimestampColumn
  >
>;

/**
 * Non-transition patch accepted by `OrdersRepository.update`. Excludes
 * everything the transition chokepoint owns (status, `status_changed_at`,
 * the `delivery_id_scan_passed` gate that guards `delivered`, every
 * per-state timestamp) plus `rated_at`, which only the one-shot
 * `recordRating` may set. A status change has exactly one path:
 * `applyTransition`.
 */
export type OrderUpdatePatch = Partial<
  Omit<
    NewOrder,
    | 'id'
    | 'createdAt'
    | 'updatedAt'
    | 'status'
    | 'statusChangedAt'
    | 'deliveryIdScanPassed'
    | 'ratedAt'
    | OrderStatusTimestampColumn
  >
>;

/**
 * Terminal states that put the order's stock back on the shelf (audit
 * M-13). Checkout decrements `dispensary_listings.quantity_available` in
 * the same tx that creates the order, so every order reaching one of these
 * states had its stock decremented; `applyTransition` restores it in the
 * transition tx, once per order.
 */
export const INVENTORY_RESTORE_STATUSES: readonly OrderStatus[] = [
  'canceled',
  'rejected',
  'dispatch_failed',
  'returned_to_store',
  'payment_failed',
];

/**
 * Grace before the outbox drain may emit a transition whose caller
 * promised to emit it itself after commit (`callerEmits: true`). Long
 * enough that the immediate emit plus `markTransitionDispatched` wins in
 * the healthy path, short enough that a crash between commit and emit is
 * recovered within the minute.
 */
export const OUTBOX_CALLER_EMIT_GRACE_MS = 30_000;

export interface ApplyTransitionOptions {
  /**
   * `true` when the caller will emit `OrderTransitionedEvent` right after
   * commit and then call `markTransitionDispatched` (the API's
   * `OrderTransitionService`). The outbox row is then held back from the
   * drain for `OUTBOX_CALLER_EMIT_GRACE_MS`. Callers without an in-process
   * bus (workers) leave it unset so the API drain emits on its next pass.
   */
  readonly callerEmits?: boolean;
}

/** Result of `applyTransitionDetailed`. */
export interface AppliedTransition {
  readonly order: Order;
  /** `order_events.id` of this transition; also the outbox row id. */
  readonly eventId: string;
  readonly fromStatus: OrderStatus;
  readonly toStatus: OrderStatus;
  readonly occurredAt: Date;
  /** True when this transition put the order's stock back (M-13). */
  readonly inventoryRestored: boolean;
}

/**
 * Inputs for an order-status transition. The service layer constructs this
 * after validating the transition against the XState machine; the repository
 * simply persists the change atomically alongside the immutable event +
 * status-history rows.
 */
export interface OrderStatusTransitionInput {
  readonly orderId: string;
  readonly toStatus: OrderStatus;
  readonly eventType: string;
  readonly actorUserId?: string | undefined;
  readonly actorRole?: string | undefined;
  readonly payload?: Record<string, unknown> | undefined;
  /**
   * Optional patch applied to the order row in the same UPDATE. Used to set
   * fields like `canceledBy`, `cancelReason`, or the Veriff scan ref that
   * are not derivable from `toStatus` alone. The per-status timestamp is
   * set automatically based on `toStatus` and does NOT need to be supplied
   * here — see `STATUS_TIMESTAMP_COLUMN` below.
   */
  readonly patch?: OrderTransitionPatch | undefined;
  /**
   * When `false`, suppress the automatic per-state timestamp write for
   * `toStatus`. Defaults to stamping. The only current caller that opts out
   * is the dispute-resolution transition (`disputed` → `delivered`): the
   * order already has a `delivered_at` from its original delivery, and
   * re-stamping it would move the order into a different payout window and
   * corrupt `delivered_at`-keyed reconciliation. See the `disputed` state
   * comment in `@dankdash/orders`.
   */
  readonly stampTimestamp?: boolean | undefined;
  /**
   * Optional human-readable reason written to `order_status_history.reason`.
   * Used for cancellations and rejections; ignored otherwise.
   */
  readonly reason?: string | undefined;
  /**
   * Optional FROM-state guard. When provided, the row's current status
   * must be one of these values or the transition is rejected with
   * `ConflictError('ORDER_STATE_INVALID')`. Callers that already locked
   * the row in their own SELECT can omit this; callers driving the
   * state machine from the outside (driver app, vendor portal) pass
   * the expected predecessor set so two parallel taps cannot double-
   * transition.
   */
  readonly expectedFromStatus?: readonly OrderStatus[] | undefined;
}

/**
 * Subset of the order row that the service-layer transition resolver needs
 * to make a decision under the row lock. Kept narrow so the lock query
 * touches only the columns the resolver actually reads.
 */
export interface LockedOrderSnapshot {
  readonly id: string;
  readonly status: OrderStatus;
  readonly userId: string;
  readonly dispensaryId: string;
  readonly driverId: string | null;
}

/**
 * Decision returned by the service-layer resolver running INSIDE the row
 * lock. Carries the new status the machine resolved to plus any
 * transition-specific payload / reason / row patch.
 */
export interface TransitionDecision {
  readonly toStatus: OrderStatus;
  readonly eventType: string;
  readonly actorUserId?: string | undefined;
  readonly actorRole?: string | undefined;
  /**
   * Dispensary the actor acted for (vendor actors). Carried onto the
   * outbox row so the drained `OrderTransitionedEvent` has the same actor
   * shape as the one emitted inline.
   */
  readonly actorDispensaryId?: string | undefined;
  readonly payload?: Record<string, unknown> | undefined;
  readonly patch?: OrderTransitionPatch | undefined;
  /**
   * When `false`, suppress the automatic per-state timestamp write for
   * `toStatus` (see {@link OrderStatusTransitionInput.stampTimestamp}).
   * Defaults to stamping.
   */
  readonly stampTimestamp?: boolean | undefined;
  readonly reason?: string | undefined;
}

/**
 * Callback supplied by the service to `applyTransition`. Receives the
 * locked row snapshot and returns the persistence decision. Throwing from
 * the resolver rolls back the entire transition tx — so authorization,
 * terminal-state checks, and state-machine validation all live here.
 */
export type TransitionResolver = (locked: LockedOrderSnapshot) => TransitionDecision;

/**
 * Mapping from each order status to the dedicated timestamp column on
 * `orders` (when one exists). The transition repository sets this column
 * to NOW() in the same UPDATE that flips `status`, so a query like
 * "average time from accepted -> ready_for_pickup" stays a single-table
 * scan rather than a join through `order_status_history`.
 *
 * Statuses without a column (`accepted` uses `accepted_at`, etc.) are
 * still recorded in `order_status_history`; the per-column timestamp is
 * a denormalisation for hot read paths.
 */
const STATUS_TIMESTAMP_COLUMN: Readonly<Partial<Record<OrderStatus, OrderStatusTimestampColumn>>> =
  {
    placed: 'placedAt',
    payment_failed: 'paymentFailedAt',
    accepted: 'acceptedAt',
    rejected: 'rejectedAt',
    prepping: 'preppingAt',
    ready_for_pickup: 'preparedAt',
    awaiting_driver: 'awaitingDriverAt',
    dispatch_failed: 'dispatchFailedAt',
    driver_assigned: 'driverAssignedAt',
    en_route_pickup: 'enRoutePickupAt',
    picked_up: 'pickedUpAt',
    en_route_dropoff: 'enRouteDropoffAt',
    arrived_at_dropoff: 'arrivedAtDropoffAt',
    id_scan_pending: 'idScanPendingAt',
    delivered: 'deliveredAt',
    returned_to_store: 'returnedToStoreAt',
    canceled: 'canceledAt',
    disputed: 'disputedAt',
  };

/**
 * Terminal order states — once reached, no further transitions occur. Mirrors
 * `TERMINAL_ORDER_STATES` in `@dankdash/orders`; the db package sits below
 * `@dankdash/orders` in the dependency graph so it cannot import it, and the
 * order-status mirror test guards both declarations against drift. Used by
 * `countActiveForUser` to find orders still in flight.
 */
export const TERMINAL_ORDER_STATUSES: readonly OrderStatus[] = [
  'payment_failed',
  'rejected',
  'dispatch_failed',
  'delivered',
  'returned_to_store',
  'canceled',
  'disputed',
];

/**
 * Statuses that belong in the customer "Past" (history) tab — and are
 * therefore excluded from the "Active" tab — in `listForUserCursored`.
 *
 * Derived from the state-machine terminal set rather than re-typed by
 * hand: a hand-maintained second copy is exactly what let `dispatch_failed`
 * fall through the cracks (it was terminal in the machine but missing
 * here, so a failed-dispatch order showed as perpetually "Active" and was
 * silently dropped by the lossy iOS list decoder). Deriving keeps the two
 * in lockstep — any future terminal state flows in automatically.
 *
 * The one deliberate addition is `id_scan_failed`: the state machine does
 * NOT treat it as terminal (a failed door scan can still transition to
 * `returned_to_store`), but from the customer's history perspective the
 * delivery is done, so it reads as "Past" here. Keep this superset
 * relationship explicit so the divergence is intentional, not drift.
 */
export const LISTING_TERMINAL_STATUSES: readonly OrderStatus[] = [
  ...TERMINAL_ORDER_STATUSES,
  'id_scan_failed',
];

export class OrdersRepository extends BaseRepository {
  async findById(id: string): Promise<Order | null> {
    const [row] = await this.db.select().from(orders).where(eq(orders.id, id)).limit(1);
    return row ?? null;
  }

  async findByShortCode(shortCode: string): Promise<Order | null> {
    const [row] = await this.db
      .select()
      .from(orders)
      .where(eq(orders.shortCode, shortCode))
      .limit(1);
    return row ?? null;
  }

  /**
   * Batched lookup used by the Metrc reconciliation cron to map a set of
   * `metric_transactions.order_id` values back to their owning dispensary
   * without an N+1. Empty input short-circuits — Drizzle's `inArray` on
   * an empty list emits a degenerate `WHERE id IN ()` that some drivers
   * reject outright and others read as "match nothing", and we'd rather
   * make that contract explicit at the call site than depend on either.
   */
  async findManyByIds(ids: readonly string[]): Promise<readonly Order[]> {
    if (ids.length === 0) return [];
    return this.db.select().from(orders).where(inArray(orders.id, ids));
  }

  /**
   * Collision check for the short-code generator. Matches the scope of the
   * `orders.short_code` UNIQUE constraint exactly: the constraint is global
   * (every order ever placed), so the probe is global too. A narrower probe
   * (the old 30-day window) let a recycled code reach the INSERT and fail
   * the whole checkout with a 500 (audit L-13).
   */
  async shortCodeExists(shortCode: string): Promise<boolean> {
    const [row] = await this.db
      .select({ one: sql<number>`1` })
      .from(orders)
      .where(eq(orders.shortCode, shortCode))
      .limit(1);
    return row !== undefined;
  }

  /**
   * Customer-scoped lookup of the order a checkout `Idempotency-Key` already
   * produced, with the cart that checkout consumed. `null` when this user has
   * never used the key.
   */
  async findByCheckoutIdempotencyKey(
    userId: string,
    key: string,
  ): Promise<CheckoutIdempotencyMatch | null> {
    const [row] = await this.db
      .select({ order: orders, cartId: checkoutIdempotencyKeys.cartId })
      .from(checkoutIdempotencyKeys)
      .innerJoin(orders, eq(orders.id, checkoutIdempotencyKeys.orderId))
      .where(
        and(
          eq(checkoutIdempotencyKeys.userId, userId),
          eq(checkoutIdempotencyKeys.idempotencyKey, key),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /**
   * Binds a checkout `Idempotency-Key` to the order it created and the cart
   * it consumed. Call inside the checkout transaction, right after the order
   * INSERT. A concurrent checkout that already claimed the key makes this
   * throw a unique violation on {@link CHECKOUT_IDEMPOTENCY_KEY_CONSTRAINT};
   * the caller rolls back and resolves the key to the winner's order instead.
   */
  async recordCheckoutIdempotencyKey(
    userId: string,
    key: string,
    orderId: string,
    cartId: string,
  ): Promise<void> {
    await this.db
      .insert(checkoutIdempotencyKeys)
      .values({ userId, idempotencyKey: key, orderId, cartId });
  }

  /**
   * Inserts an order with a freshly generated, globally unique short code.
   *
   * Each candidate is probed with {@link shortCodeExists} first (cheap, and
   * it keeps the common path free of failed INSERTs). The probe alone is not
   * enough: a concurrent checkout can commit the same code between the probe
   * and our INSERT. The INSERT therefore runs in a SAVEPOINT, and a unique
   * violation on the short-code constraint rolls back just that savepoint
   * and retries with a new code, leaving the caller's transaction usable.
   * Any other error (including a violation of a different constraint, such
   * as the checkout idempotency key) propagates unchanged.
   */
  async createWithUniqueShortCode(
    input: Omit<NewOrder, 'id' | 'shortCode'> & { readonly id?: string },
    generate: () => string,
    maxAttempts: number = SHORT_CODE_MAX_ATTEMPTS,
  ): Promise<Order> {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const shortCode = generate();
      if (await this.shortCodeExists(shortCode)) continue;
      try {
        return await this.db.transaction(async (savepoint) => {
          const [row] = await savepoint
            .insert(orders)
            .values({ ...input, id: input.id ?? newId(), shortCode })
            .returning();
          if (row === undefined) throw new RepositoryError('orders insert returned no row');
          return row;
        });
      } catch (err) {
        if (isUniqueViolation(err, ORDERS_SHORT_CODE_CONSTRAINT)) continue;
        throw err;
      }
    }
    throw new RepositoryError(
      `orders.createWithUniqueShortCode: no unique short code after ${String(maxAttempts)} attempts`,
      { maxAttempts },
    );
  }

  async listForUser(userId: string, limit = 50): Promise<readonly Order[]> {
    return this.db
      .select()
      .from(orders)
      .where(eq(orders.userId, userId))
      .orderBy(desc(orders.placedAt))
      .limit(limit);
  }

  /**
   * Counts a user's in-flight (non-terminal) orders. Account deletion uses
   * this as a guard: a regulated delivery in progress carries a settled
   * payment, reserved inventory, a possibly-dispatched driver, and a
   * mandatory ID scan at handoff — anonymizing the customer mid-flight would
   * orphan it, so deletion is refused until the order reaches a terminal
   * state. Hits the `orders_user_placed_idx` on `user_id`.
   */
  async countActiveForUser(userId: string): Promise<number> {
    const [row] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(orders)
      .where(and(eq(orders.userId, userId), not(inArray(orders.status, TERMINAL_ORDER_STATUSES))));
    return row?.count ?? 0;
  }

  /**
   * Cursor pagination ordered by `(placedAt DESC, id DESC)`. The cursor
   * fixes the position to the row immediately AFTER the last one
   * returned in the previous page — `placedAt < cursor.placedAt OR
   * (placedAt = cursor.placedAt AND id < cursor.id)`. Pairs with the
   * `orders_user_placed_idx` btree so the predicate is a single index
   * scan no matter where in the user's history the page sits.
   *
   * `statusFilter` partitions the user's orders into "still in flight"
   * vs "done with". Both surfaces (the Active and Past tabs) call the
   * same endpoint with a different filter; `'all'` is reserved for
   * admin-tooling read paths.
   *
   * The repo asks for `limit + 1` rows so the caller can tell whether
   * a next page exists without a separate count query — if the extra
   * row comes back, drop it and emit a cursor for the LAST kept row.
   */
  async listForUserCursored(input: {
    readonly userId: string;
    readonly limit: number;
    readonly statusFilter: 'active' | 'completed' | 'all';
    readonly cursor: { readonly placedAt: Date; readonly id: string } | null;
  }): Promise<readonly Order[]> {
    const statusPredicate =
      input.statusFilter === 'active'
        ? not(inArray(orders.status, LISTING_TERMINAL_STATUSES))
        : input.statusFilter === 'completed'
          ? inArray(orders.status, LISTING_TERMINAL_STATUSES)
          : undefined;
    const cursorPredicate =
      input.cursor === null
        ? undefined
        : or(
            lt(orders.placedAt, input.cursor.placedAt),
            and(eq(orders.placedAt, input.cursor.placedAt), lt(orders.id, input.cursor.id)),
          );
    const wheres = [eq(orders.userId, input.userId), statusPredicate, cursorPredicate].filter(
      (clause): clause is Exclude<typeof clause, undefined> => clause !== undefined,
    );
    return this.db
      .select()
      .from(orders)
      .where(wheres.length === 1 ? wheres[0] : and(...wheres))
      .orderBy(desc(orders.placedAt), desc(orders.id))
      .limit(input.limit + 1);
  }

  /**
   * User-scoped detail read. Pairs id + userId in the WHERE so a
   * cross-user id matches zero rows (same response shape as missing —
   * a probe cannot distinguish ownership-fail from existence-fail).
   */
  async findByIdForUser(orderId: string, userId: string): Promise<Order | null> {
    const [row] = await this.db
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
      .limit(1);
    return row ?? null;
  }

  /**
   * Driver-scoped detail read — same probe-resistance shape as
   * findByIdForUser. A driver who pastes another driver's order id
   * gets a 404, not a 403, so they can't enumerate the assignment
   * graph by status code.
   */
  async findByIdForDriver(orderId: string, driverUserId: string): Promise<Order | null> {
    const [row] = await this.db
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.driverId, driverUserId)))
      .limit(1);
    return row ?? null;
  }

  /**
   * Veriff webhook lookup fallback. When a webhook arrives without a
   * usable `vendorData` (truncated or stripped by a proxy), the
   * receiver still has the verification id and can find the order via
   * the partial `orders_delivery_id_scan_ref_idx`. The webhook handler
   * cross-checks `deliveryIdScanRef` after the lookup so a leftover
   * value from a previous session does not let a stale webhook
   * mutate the wrong order.
   */
  async findByDeliveryIdScanRef(deliveryIdScanRef: string): Promise<Order | null> {
    const [row] = await this.db
      .select()
      .from(orders)
      .where(eq(orders.deliveryIdScanRef, deliveryIdScanRef))
      .limit(1);
    return row ?? null;
  }

  async listForDispensary(
    dispensaryId: string,
    status?: OrderStatus,
    limit = 100,
  ): Promise<readonly Order[]> {
    const where =
      status === undefined
        ? eq(orders.dispensaryId, dispensaryId)
        : and(eq(orders.dispensaryId, dispensaryId), eq(orders.status, status));
    return this.db.select().from(orders).where(where).orderBy(desc(orders.placedAt)).limit(limit);
  }

  /**
   * Vendor-portal queue list. The portal renders a 4-column kanban
   * (placed → accepted → prepping → ready_for_pickup et al), so the
   * caller filters by an explicit `statuses` set rather than the single
   * status of `listForDispensary`. Empty statuses → return nothing
   * (degenerate `IN ()` would error otherwise).
   *
   * Returns each order joined with:
   *   - the customer's first/last name so cards show "Jane D." without
   *     a second roundtrip per row (users are read-only here, no auth
   *     decisions made off this join);
   *   - the `order_items` row count so the card can render "5 items"
   *     at a glance.
   *
   * Item count uses a correlated subquery rather than a GROUP BY join.
   * Queue size is bounded (≤200 per the limit) and `order_items_order_idx`
   * makes each subquery a single index scan; this avoids fanning the
   * outer rowset by item count and preserves the "one row per order"
   * shape the projection expects without a DISTINCT.
   *
   * Oldest-first ordering — the longest-waiting order needs the most
   * attention, which is what the column header pin should highlight.
   */
  async listForDispensaryQueue(
    dispensaryId: string,
    statuses: readonly OrderStatus[],
    limit = 200,
  ): Promise<readonly VendorQueueOrderRow[]> {
    if (statuses.length === 0) return [];
    const rows = await this.db
      .select({
        order: orders,
        customerFirstName: users.firstName,
        customerLastName: users.lastName,
        itemCount: sql<number>`(SELECT COUNT(*)::int FROM ${orderItems} WHERE ${orderItems.orderId} = ${orders.id})`,
      })
      .from(orders)
      .leftJoin(users, eq(users.id, orders.userId))
      .where(
        and(
          eq(orders.dispensaryId, dispensaryId),
          inArray(orders.status, [...statuses]),
          // A `placed` order whose charge Aeropay has not accepted cannot be
          // accepted (see `unacceptedAeropayChargeFor`); keep it off the queue.
          or(
            not(eq(orders.status, 'placed')),
            notExists(
              this.db
                .select({ one: sql`1` })
                .from(paymentTransactions)
                .where(unacceptedAeropayChargeFor(sql`${orders}.${sql.identifier('id')}`)),
            ),
          ),
        ),
      )
      .orderBy(asc(orders.placedAt))
      .limit(limit);
    return rows.map((r) => ({
      ...r.order,
      customerFirstName: r.customerFirstName,
      customerLastName: r.customerLastName,
      itemCount: r.itemCount,
    }));
  }

  /**
   * Constituent-orders query for the vendor payouts detail page. Returns
   * every `delivered` order belonging to `dispensaryId` whose `delivered_at`
   * falls in the half-open window `[deliveredFromUtc, deliveredToUtc)`.
   *
   * Window semantics mirror the payout job: `period_start` and `period_end`
   * are stored as Central calendar dates, and the boundary instants
   * computed in `computePayoutPeriod` are the same UTC instants this
   * predicate filters on. An order delivered at exactly the upper bound
   * belongs to the next period and is intentionally excluded.
   *
   * Joins `users` so the table can render "Jane D." without a second
   * roundtrip per row — same projection shape (modulo selected columns)
   * as `listForDispensaryQueue`. Newest-first ordering matches how an
   * operator reads a statement (most recent activity at the top); the
   * sum of `totalCents` across the rows should reconcile to the payout's
   * gross, less any in-window refunds the ledger has already netted out.
   *
   * Index-supported via `orders_dispensary_status_idx (dispensary_id,
   * status, placed_at)`. The `delivered_at` predicate filters in-memory
   * after the index lookup, which is fine for a single day's volume per
   * dispensary (≤ a few hundred rows typical); larger windows are capped
   * by the `limit` parameter (default 500).
   */
  async listDeliveredForDispensaryBetween(
    dispensaryId: string,
    deliveredFromUtc: Date,
    deliveredToUtc: Date,
    limit = 500,
  ): Promise<readonly VendorPayoutOrderRow[]> {
    const rows = await this.db
      .select({
        id: orders.id,
        shortCode: orders.shortCode,
        deliveredAt: orders.deliveredAt,
        subtotalCents: orders.subtotalCents,
        totalCents: orders.totalCents,
        discountCents: orders.discountCents,
        customerFirstName: users.firstName,
        customerLastName: users.lastName,
      })
      .from(orders)
      .leftJoin(users, eq(users.id, orders.userId))
      .where(
        and(
          eq(orders.dispensaryId, dispensaryId),
          eq(orders.status, 'delivered'),
          gte(orders.deliveredAt, deliveredFromUtc),
          lt(orders.deliveredAt, deliveredToUtc),
        ),
      )
      .orderBy(desc(orders.deliveredAt))
      .limit(limit);
    return rows.flatMap((row) =>
      row.deliveredAt === null
        ? []
        : [
            {
              id: row.id,
              shortCode: row.shortCode,
              deliveredAt: row.deliveredAt,
              subtotalCents: row.subtotalCents,
              totalCents: row.totalCents,
              discountCents: row.discountCents,
              customerFirstName: row.customerFirstName,
              customerLastName: row.customerLastName,
            },
          ],
    );
  }

  async listForDriver(driverId: string, limit = 100): Promise<readonly Order[]> {
    return this.db
      .select()
      .from(orders)
      .where(eq(orders.driverId, driverId))
      .orderBy(desc(orders.placedAt))
      .limit(limit);
  }

  /**
   * Earnings aggregate for a delivered-orders window — variant used by the
   * Phase-20 driver earnings + cashout services. Sums `delivery_fee_cents`
   * + `driver_tip_cents` (the two driver-bound components of an order's
   * money split) over the half-open `[since, until)` `delivered_at` window.
   *
   * `since === null` (passed for the lifetime/all-time bucket) drops the
   * lower bound entirely; this is the input shape the cashout flow uses to
   * compute the available balance.
   *
   * Pure read — no row lock. The cashout submission re-runs the aggregate
   * inside its own transaction with `FOR UPDATE` on the driver row to
   * prevent two concurrent cashouts from both passing the balance gate.
   */
  async sumDriverEarnings(input: {
    readonly driverId: string;
    readonly since: Date | null;
    readonly until: Date;
  }): Promise<{
    readonly tipsCents: number;
    readonly deliveryFeesCents: number;
    readonly deliveriesCount: number;
  }> {
    const windowClause =
      input.since === null
        ? and(
            eq(orders.driverId, input.driverId),
            eq(orders.status, 'delivered'),
            lt(orders.deliveredAt, input.until),
          )
        : and(
            eq(orders.driverId, input.driverId),
            eq(orders.status, 'delivered'),
            gte(orders.deliveredAt, input.since),
            lt(orders.deliveredAt, input.until),
          );
    const [row] = await this.db
      .select({
        tipsCents: sql<string>`COALESCE(SUM(${orders.driverTipCents}), 0)`,
        deliveryFeesCents: sql<string>`COALESCE(SUM(${orders.deliveryFeeCents}), 0)`,
        deliveriesCount: sql<string>`COUNT(*)`,
      })
      .from(orders)
      .where(windowClause);
    return {
      tipsCents: Number(row?.tipsCents ?? '0'),
      deliveryFeesCents: Number(row?.deliveryFeesCents ?? '0'),
      deliveriesCount: Number(row?.deliveriesCount ?? '0'),
    };
  }

  /**
   * List all orders currently in a given status, oldest-first. Used by the
   * dispatch worker, which sweeps `awaiting_driver` orders on its tick and
   * decides whether to issue an offer, wait, or fail. Oldest-first ordering
   * matters — an order that has been waiting longer should get its next
   * offer or its `DISPATCH_FAILED` first, before fresher arrivals.
   *
   * Index-supported via `orders_status_idx (status, placed_at)`. `limit`
   * defaults to 200 — the worker tick should never have more in flight
   * for a single status; if it does, telemetry will surface the saturation.
   */
  async listInStatus(status: OrderStatus, limit = 200): Promise<readonly Order[]> {
    return this.db
      .select()
      .from(orders)
      .where(eq(orders.status, status))
      .orderBy(orders.placedAt)
      .limit(limit);
  }

  /**
   * Scheduled-release scan. Returns future-dated orders parked in
   * `ready_for_pickup` whose `scheduled_for` has come due — i.e. whose
   * release instant (`scheduled_for - lead`) is at or before `dueBefore`.
   * The caller passes `dueBefore = now + SCHEDULED_DISPATCH_LEAD_MS`, so this
   * predicate reduces to `scheduled_for <= dueBefore`.
   *
   * Soonest-scheduled first — the order closest to its window gets released
   * (and dispatched) ahead of one further out. Index-supported by the partial
   * `orders_scheduled_release_idx (scheduled_for) WHERE scheduled_for IS NOT
   * NULL AND status = 'ready_for_pickup'`, which is exactly this predicate.
   */
  async listScheduledReadyDue(dueBefore: Date, limit = 200): Promise<readonly Order[]> {
    return this.db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.status, 'ready_for_pickup'),
          sql`${orders.scheduledFor} IS NOT NULL`,
          lte(orders.scheduledFor, dueBefore),
        ),
      )
      .orderBy(asc(orders.scheduledFor))
      .limit(limit);
  }

  async create(input: Omit<NewOrder, 'id'> & { readonly id?: string }): Promise<Order> {
    const [row] = await this.db
      .insert(orders)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('orders insert returned no row');
    return row;
  }

  /**
   * ASAP sweep (audit M-16). Returns ASAP orders (`scheduled_for IS NULL`)
   * that entered `ready_for_pickup` at or before `enteredBefore` and are
   * still there. The post-commit auto-dispatch listener normally moves them
   * to `awaiting_driver` within milliseconds; anything this returns missed
   * that hop (listener failure, API crash between commit and emit). Oldest
   * first. Served by the partial `orders_asap_ready_idx`.
   */
  async listAsapReadyStale(enteredBefore: Date, limit = 200): Promise<readonly Order[]> {
    return this.db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.status, 'ready_for_pickup'),
          isNull(orders.scheduledFor),
          lte(orders.statusChangedAt, enteredBefore),
        ),
      )
      .orderBy(asc(orders.statusChangedAt))
      .limit(limit);
  }

  /**
   * Non-transition column update. The patch type excludes status, the
   * ID-scan gate, `status_changed_at`, `rated_at` and every per-state
   * timestamp: those belong to `applyTransition` (and `recordRating`).
   *
   * The one creation-time exception to "only `applyTransition` writes
   * `order_events`" is checkout's `order_placed` event, recorded through
   * `OrderEventsRepository.record` in the same tx that INSERTs the order.
   * There is no transition there (the row is born `placed`), so there is
   * no status change for the chokepoint to own.
   */
  async update(id: string, patch: OrderUpdatePatch): Promise<Order | null> {
    const [row] = await this.db
      .update(orders)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(orders.id, id))
      .returning();
    return row ?? null;
  }

  /**
   * Atomic status transition. Holds a row lock on the order, runs the
   * service-supplied `resolve` callback INSIDE the lock to decide what
   * the new state should be, then writes the UPDATE + the immutable
   * `order_events` row + the typed `order_status_history` row — all
   * inside one transaction. Either every write succeeds or none does;
   * the audit trail can never disagree with current state.
   *
   * Why the callback runs under the lock: the state machine's "is this
   * edge legal from the current status?" check must see the *post-lock*
   * status, not the status as read before the lock was acquired. Without
   * this, two concurrent VENDOR_ACCEPTs on a `placed` order both pass
   * the machine check (each reads `placed` before locking), both call
   * UPDATE, and both "win" — silently losing the audit invariant that
   * every transition is unique. With this design, the loser sees the
   * post-lock status (`accepted`), the resolver throws
   * ORDER_INVALID_TRANSITION, and the loser's tx rolls back cleanly.
   *
   * The repo deliberately knows nothing about the state machine — that
   * stays in `@dankdash/orders`. The resolver is the seam.
   *
   * The driver-app `transitionStatus` wrapper (below) layers two
   * non-bypassable gates on top of the resolver:
   *
   *   - **FROM-state guard** (`expectedFromStatus`): the row's current
   *     status must be one of the expected predecessors or the
   *     transition throws `ConflictError('ORDER_STATE_INVALID')`. A
   *     driver double-tapping Confirm Pickup gets a 409, not a silent
   *     double-transition.
   *
   *   - **ID-scan gate**: when `toStatus === 'delivered'` the row must
   *     carry `delivery_id_scan_passed = true`. Otherwise throws
   *     `ConflictError('COMPLIANCE_ID_SCAN_REQUIRED')`. Spec §6.2 —
   *     even a future caller bypassing the service layer cannot reach
   *     delivered without a Veriff-approved scan recorded on the row.
   */
  async applyTransition(
    orderId: string,
    resolve: TransitionResolver,
    options: ApplyTransitionOptions = {},
  ): Promise<Order> {
    const applied = await this.applyTransitionDetailed(orderId, resolve, options);
    return applied.order;
  }

  /**
   * `applyTransition` plus the transition metadata the event layer needs:
   * the `order_events` id (the event's `eventId`), the locked from-status,
   * the commit timestamp and whether stock was restored.
   *
   * Besides the UPDATE and the two audit INSERTs, the same tx also:
   *
   *   - writes the `order_transition_outbox` row (audit M-14) so every
   *     transition, including worker-originated ones, reaches the API's
   *     `OrderTransitionedEvent` listeners even if nobody emits inline;
   *   - restores `dispensary_listings.quantity_available` for every
   *     `order_items` line when the order enters one of
   *     `INVENTORY_RESTORE_STATUSES` (audit M-13). One-shot per order via
   *     the `order_inventory_restorations` primary key.
   */
  async applyTransitionDetailed(
    orderId: string,
    resolve: TransitionResolver,
    options: ApplyTransitionOptions = {},
  ): Promise<AppliedTransition> {
    return this.db.transaction(async (tx) => {
      const [lockedRow] = await tx
        .select({
          id: orders.id,
          status: orders.status,
          userId: orders.userId,
          dispensaryId: orders.dispensaryId,
          driverId: orders.driverId,
          deliveryIdScanPassed: orders.deliveryIdScanPassed,
        })
        .from(orders)
        .where(eq(orders.id, orderId))
        .for('update');
      if (lockedRow === undefined) {
        throw new NotFoundError('order', orderId);
      }

      const decision = resolve({
        id: lockedRow.id,
        status: lockedRow.status,
        userId: lockedRow.userId,
        dispensaryId: lockedRow.dispensaryId,
        driverId: lockedRow.driverId,
      });

      if (decision.toStatus === 'delivered' && lockedRow.deliveryIdScanPassed !== true) {
        throw new ConflictError(
          'COMPLIANCE_ID_SCAN_REQUIRED',
          `order ${orderId} cannot transition to delivered without a successful ID scan`,
          { orderId },
        );
      }

      if (decision.toStatus === 'accepted') {
        // Checked under the order row lock. A checkout that later records a
        // decline needs the order still `placed`, so refusing here is what
        // keeps the decline path able to fail the order (fail closed).
        const [blocking] = await tx
          .select({ id: paymentTransactions.id })
          .from(paymentTransactions)
          .where(unacceptedAeropayChargeFor(sql`${orderId}::uuid`))
          .limit(1);
        if (blocking !== undefined) {
          throw new ConflictError(
            'ORDER_PAYMENT_PENDING',
            `order ${orderId} cannot be accepted until its payment is confirmed`,
            { orderId },
          );
        }
      }

      const fromStatus = lockedRow.status;
      const now = new Date();
      const eventId = newId();
      const tsColumn = STATUS_TIMESTAMP_COLUMN[decision.toStatus];
      const shouldStamp = decision.stampTimestamp ?? true;
      const timestampPatch: Partial<NewOrder> =
        tsColumn === undefined || !shouldStamp ? {} : { [tsColumn]: now };

      const [updated] = await tx
        .update(orders)
        .set({
          ...decision.patch,
          ...timestampPatch,
          status: decision.toStatus,
          statusChangedAt: now,
          updatedAt: now,
        })
        .where(eq(orders.id, orderId))
        .returning();
      if (updated === undefined) {
        // Lock succeeded but UPDATE returned nothing — should be impossible.
        throw new RepositoryError(`orders.applyTransition: order ${orderId} vanished`);
      }

      await tx.insert(orderEvents).values({
        id: eventId,
        orderId,
        eventType: decision.eventType,
        actorUserId: decision.actorUserId,
        actorRole: decision.actorRole,
        payload: decision.payload ?? {},
        occurredAt: now,
      } satisfies NewOrderEvent);

      await tx.insert(orderStatusHistory).values({
        id: newId(),
        orderId,
        fromStatus,
        toStatus: decision.toStatus,
        eventType: decision.eventType,
        changedBy: decision.actorUserId,
        actorRole: decision.actorRole,
        reason: decision.reason,
        changedAt: now,
      } satisfies NewOrderStatusHistoryRow);

      await tx.insert(orderTransitionOutbox).values({
        id: eventId,
        orderId,
        eventType: decision.eventType,
        fromStatus,
        toStatus: decision.toStatus,
        actorUserId: decision.actorUserId ?? null,
        actorRole: decision.actorRole ?? null,
        actorDispensaryId: decision.actorDispensaryId ?? null,
        reason: decision.reason ?? null,
        occurredAt: now,
        createdAt: now,
        nextAttemptAt:
          options.callerEmits === true
            ? new Date(now.getTime() + OUTBOX_CALLER_EMIT_GRACE_MS)
            : now,
      } satisfies NewOrderTransitionOutboxRow);

      const inventoryRestored = INVENTORY_RESTORE_STATUSES.includes(decision.toStatus)
        ? await restoreInventoryInTx(tx, orderId, eventId, decision.toStatus)
        : false;

      return {
        order: updated,
        eventId,
        fromStatus,
        toStatus: decision.toStatus,
        occurredAt: now,
        inventoryRestored,
      };
    });
  }

  /**
   * Stamp an outbox row dispatched after its `OrderTransitionedEvent` was
   * emitted. Conditional on `dispatched_at IS NULL` so the first emitter
   * wins the timestamp; returns whether this call stamped it.
   */
  async markTransitionDispatched(eventId: string, at: Date = new Date()): Promise<boolean> {
    const rows = await this.db
      .update(orderTransitionOutbox)
      .set({ dispatchedAt: at, lastError: null })
      .where(and(eq(orderTransitionOutbox.id, eventId), isNull(orderTransitionOutbox.dispatchedAt)))
      .returning({ id: orderTransitionOutbox.id });
    return rows.length > 0;
  }

  /**
   * Claim up to `limit` undispatched outbox rows whose `next_attempt_at`
   * has passed, oldest first. The claim pushes `next_attempt_at` forward
   * by `leaseMs` and bumps `attempts` in the same statement, under
   * `FOR UPDATE SKIP LOCKED`, so concurrent drainers (several API pods)
   * never claim the same row inside one lease.
   */
  async claimUndispatchedTransitions(input: {
    readonly now: Date;
    readonly limit: number;
    readonly leaseMs: number;
  }): Promise<readonly OrderTransitionOutboxRow[]> {
    const leaseUntil = new Date(input.now.getTime() + input.leaseMs);
    const due = this.db
      .select({ id: orderTransitionOutbox.id })
      .from(orderTransitionOutbox)
      .where(
        and(
          isNull(orderTransitionOutbox.dispatchedAt),
          lte(orderTransitionOutbox.nextAttemptAt, input.now),
        ),
      )
      .orderBy(asc(orderTransitionOutbox.nextAttemptAt))
      .limit(input.limit)
      .for('update', { skipLocked: true });
    const claimed = await this.db
      .update(orderTransitionOutbox)
      .set({
        nextAttemptAt: leaseUntil,
        attempts: sql`${orderTransitionOutbox.attempts} + 1`,
      })
      .where(inArray(orderTransitionOutbox.id, due))
      .returning();
    return [...claimed].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
  }

  /**
   * Record why a drain emit rejected. Leaves `dispatched_at` NULL and does
   * not touch `next_attempt_at`, so the row becomes claimable again when the
   * claim lease taken by `claimUndispatchedTransitions` runs out.
   *
   * Defensive only: every production `ORDER_TRANSITIONED_EVENT` listener is
   * registered with `suppressErrors: true` and catches internally, so
   * `emitAsync` does not reject in practice. See the drainer's header.
   */
  async recordTransitionDispatchFailure(eventId: string, error: string): Promise<void> {
    await this.db
      .update(orderTransitionOutbox)
      .set({ lastError: error.slice(0, 1000) })
      .where(
        and(eq(orderTransitionOutbox.id, eventId), isNull(orderTransitionOutbox.dispatchedAt)),
      );
  }

  /**
   * Retention for the outbox (audit M-14 follow-up). Deletes up to `limit`
   * rows that were dispatched before `dispatchedBefore`. Undispatched rows
   * are never deleted. The outbox is derived delivery state: the audit
   * record of every transition lives in `order_events` /
   * `order_status_history`. Returns the number of rows deleted.
   */
  async purgeDispatchedTransitions(dispatchedBefore: Date, limit: number): Promise<number> {
    const doomed = this.db
      .select({ id: orderTransitionOutbox.id })
      .from(orderTransitionOutbox)
      .where(lt(orderTransitionOutbox.dispatchedAt, dispatchedBefore))
      .limit(limit);
    const deleted = await this.db
      .delete(orderTransitionOutbox)
      .where(inArray(orderTransitionOutbox.id, doomed))
      .returning({ id: orderTransitionOutbox.id });
    return deleted.length;
  }

  /**
   * Driver-app transition path. Enforces `expectedFromStatus` under the
   * row lock (via the `applyTransition` resolver), so a driver tap that
   * races with another status flip serialises and the loser gets a
   * `ConflictError('ORDER_STATE_INVALID')` instead of a silent
   * double-transition. The ID-scan gate is enforced inside
   * `applyTransition` for any caller — bypassable only by inserting a
   * `delivery_id_scan_passed = true` row out-of-band.
   *
   * The state-machine resolver-based path (`applyTransition` directly)
   * remains the canonical surface for non-driver callers (vendor,
   * customer, system); this wrapper exists for the Phase 20 driver-app
   * endpoints that need to assert "I expect to be transitioning from
   * one of these states" without rebuilding the resolver pattern.
   */
  async transitionStatus(input: OrderStatusTransitionInput): Promise<Order> {
    return this.applyTransition(input.orderId, (locked) => {
      if (
        input.expectedFromStatus !== undefined &&
        !input.expectedFromStatus.includes(locked.status)
      ) {
        throw new ConflictError(
          'ORDER_STATE_INVALID',
          `order ${input.orderId} is in status ${locked.status}, expected one of [${input.expectedFromStatus.join(', ')}]`,
          {
            orderId: input.orderId,
            currentStatus: locked.status,
            expectedFromStatus: [...input.expectedFromStatus],
            toStatus: input.toStatus,
          },
        );
      }
      return {
        toStatus: input.toStatus,
        eventType: input.eventType,
        actorUserId: input.actorUserId,
        actorRole: input.actorRole,
        payload: input.payload,
        patch: input.patch,
        stampTimestamp: input.stampTimestamp,
        reason: input.reason,
      };
    });
  }

  /**
   * Loads the most recent status-history row for the given order. Used by
   * the customer order-details endpoint to render a transition timeline
   * without spinning up the full audit-stream pagination flow.
   */
  async listStatusHistory(orderId: string, limit = 50): Promise<readonly OrderStatusHistoryRow[]> {
    return this.db
      .select()
      .from(orderStatusHistory)
      .where(eq(orderStatusHistory.orderId, orderId))
      .orderBy(desc(orderStatusHistory.changedAt))
      .limit(limit);
  }

  /**
   * One-shot rating write (audit M-28). A single conditional UPDATE: only
   * an order owned by `userId`, in `delivered` or `disputed`, with
   * `rated_at IS NULL` is updated. Two concurrent rating POSTs serialise
   * on the row; the second re-evaluates `rated_at IS NULL` against the
   * committed first write and matches nothing. Returns the updated row, or
   * `null` when nothing was updated (the caller re-reads to say why). The
   * caller folds the rating into driver/dispensary aggregates only when a
   * row came back, so the aggregates move exactly once per order.
   */
  async recordRating(
    id: string,
    userId: string,
    ratings: Pick<
      NewOrder,
      'customerRating' | 'customerReview' | 'dispensaryRating' | 'driverRating'
    >,
    ratedAt: Date = new Date(),
  ): Promise<Order | null> {
    const [row] = await this.db
      .update(orders)
      .set({ ...ratings, ratedAt, updatedAt: ratedAt })
      .where(
        and(
          eq(orders.id, id),
          eq(orders.userId, userId),
          inArray(orders.status, ['delivered', 'disputed']),
          isNull(orders.ratedAt),
        ),
      )
      .returning();
    return row ?? null;
  }
}

/**
 * Put an order's stock back on the shelf inside the transition tx. Inserts
 * the `order_inventory_restorations` marker first (ON CONFLICT DO NOTHING
 * on the `order_id` primary key); only when that produced a row are the
 * `order_items` quantities, summed per listing, added back to
 * `dispensary_listings.quantity_available`. Runs under the order row lock
 * taken by `applyTransitionDetailed`.
 */
async function restoreInventoryInTx(
  tx: Pick<Database, 'insert' | 'execute'>,
  orderId: string,
  eventId: string,
  toStatus: OrderStatus,
): Promise<boolean> {
  const marked = await tx
    .insert(orderInventoryRestorations)
    .values({ orderId, eventId, toStatus })
    .onConflictDoNothing({ target: orderInventoryRestorations.orderId })
    .returning({ orderId: orderInventoryRestorations.orderId });
  if (marked.length === 0) return false;
  // Lock the affected listings in primary-key order before updating them.
  // An `UPDATE … FROM (subquery)` takes row locks in plan order, so two
  // restores (or a restore and a checkout) over overlapping listings could
  // lock them in opposite orders and deadlock (40P01). Checkout's
  // `findManyByIdsForUpdate` locks in the same `ORDER BY id`.
  await tx.execute(sql`
    SELECT l.id
    FROM dispensary_listings AS l
    WHERE l.id IN (SELECT listing_id FROM order_items WHERE order_id = ${orderId})
    ORDER BY l.id
    FOR UPDATE OF l
  `);
  await tx.execute(sql`
    UPDATE dispensary_listings AS l
    SET quantity_available = l.quantity_available + r.qty,
        updated_at = now()
    FROM (
      SELECT listing_id, SUM(quantity)::int AS qty
      FROM order_items
      WHERE order_id = ${orderId}
      GROUP BY listing_id
    ) AS r
    WHERE l.id = r.listing_id
  `);
  return true;
}

export class OrderItemsRepository extends BaseRepository {
  async listForOrder(orderId: string): Promise<readonly OrderItem[]> {
    return this.db.select().from(orderItems).where(eq(orderItems.orderId, orderId));
  }

  async create(input: Omit<NewOrderItem, 'id'> & { readonly id?: string }): Promise<OrderItem> {
    const [row] = await this.db
      .insert(orderItems)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('order_items insert returned no row');
    return row;
  }

  async createMany(
    inputs: readonly (Omit<NewOrderItem, 'id'> & { readonly id?: string })[],
  ): Promise<readonly OrderItem[]> {
    if (inputs.length === 0) return [];
    const values = inputs.map((input) => ({ ...input, id: input.id ?? newId() }));
    return this.db.insert(orderItems).values(values).returning();
  }
}

/**
 * Append-only repository — the underlying `order_events` table is guarded by
 * a BEFORE UPDATE OR DELETE trigger (`dankdash_block_mutation`) that rejects
 * mutations regardless of role. No `update` or `delete` methods are exposed.
 */
export class OrderEventsRepository extends BaseRepository {
  async record(input: Omit<NewOrderEvent, 'id'> & { readonly id?: string }): Promise<OrderEvent> {
    const [row] = await this.db
      .insert(orderEvents)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('order_events insert returned no row');
    return row;
  }

  async listForOrder(orderId: string, limit = 200): Promise<readonly OrderEvent[]> {
    return this.db
      .select()
      .from(orderEvents)
      .where(eq(orderEvents.orderId, orderId))
      .orderBy(desc(orderEvents.occurredAt))
      .limit(limit);
  }
}
