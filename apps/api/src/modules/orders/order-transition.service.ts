/**
 * OrderTransitionService — the single chokepoint for every order-state
 * change in the system. The HTTP controllers (vendor + customer + driver
 * + system webhooks) all funnel through `transition()`; nothing else in
 * the API is allowed to UPDATE `orders.status` or INSERT into
 * `order_events` / `order_status_history`.
 *
 * Each call:
 *   1. Holds a SELECT … FOR UPDATE on the order row inside a new tx.
 *   2. Refuses if the principal is not authorised to send this event
 *      (e.g. only the assigned driver can fire DRIVER_PICKED_UP; the
 *      authorising dispensary must own the order for VENDOR_ACCEPT).
 *   3. Asks the pure XState machine in `@dankdash/orders` whether the
 *      requested edge is legal from the locked-in `fromStatus`.
 *   4. Persists the new status, the per-state timestamp, the immutable
 *      `order_events` row and the typed `order_status_history` row —
 *      all in the same tx.
 *   5. Emits a typed `OrderTransitionedEvent` *after the tx commits*
 *      (so subscribers — realtime push, notifications, dispatch — never
 *      see a state that the DB has not yet committed).
 *
 * Concurrency: two simultaneous Accept requests on the same order
 * serialise on the row lock. The loser observes the new status, fails
 * the machine guard with ORDER_INVALID_TRANSITION, and surfaces 422 —
 * exactly the spec's required behavior.
 */
import {
  type Database,
  type OrdersRepository,
  type OrderStatusTransitionInput,
} from '@dankdash/db';
import {
  isTerminalOrderState,
  nextOrderState,
  OrderError,
  type OrderEventType,
  type OrderState,
} from '@dankdash/orders';
import { NotFoundError } from '@dankdash/types';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DRIZZLE_DB } from '../../infrastructure/drizzle.module.js';
import { ORDER_TRANSITIONED_EVENT, OrderTransitionedEvent } from './order-transition.events.js';

export type ActorRole = 'customer' | 'vendor' | 'driver' | 'system' | 'admin';

export interface OrderTransitionActor {
  readonly userId?: string;
  readonly role: ActorRole;
  readonly dispensaryId?: string;
}

export interface TransitionRequest {
  readonly orderId: string;
  readonly event: OrderEventType;
  readonly actor: OrderTransitionActor;
  readonly reason?: string;
  /**
   * Free-form payload appended to the immutable `order_events.payload`
   * column. Used for the Veriff scan ref, the cancellation reason
   * payload, or any other transition-specific context auditors will
   * later want to read.
   */
  readonly payload?: Record<string, unknown>;
  /**
   * Optional patch applied to the order row in the same UPDATE — for
   * fields that are not derivable from the event alone (driverId on
   * DRIVER_ASSIGNED, canceledBy/cancelReason on CUSTOMER_CANCEL, the
   * Veriff scan ref + passed flag on ID_SCAN_PASSED/FAILED).
   */
  readonly patch?: OrderStatusTransitionInput['patch'];
  /**
   * When `false`, the repo skips the automatic per-state timestamp write for
   * the destination status. The only caller that sets this is the
   * dispute-resolution path (`disputed` → `delivered`), which must preserve
   * the original `delivered_at`. See `OrderStatusTransitionInput.stampTimestamp`.
   */
  readonly stampTimestamp?: boolean;
}

/**
 * Per-event authorization predicate. Returns true if the actor is allowed
 * to fire the event; false otherwise. The order row from the locked SELECT
 * is passed in so the predicate can check ownership (dispensaryId,
 * driverId, userId). Kept as a pure table so adding a new event in
 * `@dankdash/orders/events.ts` forces a matching authorization rule here
 * (exhaustiveness is enforced by the `Record<OrderEventType, …>` type).
 */
type AuthFn = (
  actor: OrderTransitionActor,
  order: {
    readonly userId: string;
    readonly dispensaryId: string;
    readonly driverId: string | null;
  },
) => boolean;

const allowSystemOrAdmin: AuthFn = (a) => a.role === 'system' || a.role === 'admin';

const vendorOwnsOrder: AuthFn = (a, o) =>
  (a.role === 'vendor' && a.dispensaryId === o.dispensaryId) || a.role === 'admin';

const customerOwnsOrder: AuthFn = (a, o) =>
  (a.role === 'customer' && a.userId === o.userId) || a.role === 'admin';

const assignedDriver: AuthFn = (a, o) =>
  (a.role === 'driver' && o.driverId !== null && a.userId === o.driverId) || a.role === 'admin';

const customerOrAdmin: AuthFn = (a, o) =>
  (a.role === 'customer' && a.userId === o.userId) || a.role === 'admin';

// Handoff is the one transition both sides of the counter can attest to:
// the assigned driver from the app, or the dispensary staff from the
// portal's "Confirm handoff" — whichever lands first wins the row lock.
const assignedDriverOrVendor: AuthFn = (a, o) => assignedDriver(a, o) || vendorOwnsOrder(a, o);

/**
 * Authorization matrix — exhaustive by `OrderEventType`. The exhaustiveness
 * is verified at compile time: adding an event in the orders package
 * without an entry here breaks `tsc`.
 */
const AUTH_BY_EVENT: Readonly<Record<OrderEventType, AuthFn>> = {
  PAYMENT_FAILED: allowSystemOrAdmin,
  CUSTOMER_CANCEL: customerOwnsOrder,
  VENDOR_ACCEPT: vendorOwnsOrder,
  VENDOR_REJECT: vendorOwnsOrder,
  VENDOR_PREPPING: vendorOwnsOrder,
  VENDOR_READY: vendorOwnsOrder,
  STORE_CANCEL: vendorOwnsOrder,
  DISPATCH_QUEUE: allowSystemOrAdmin,
  DISPATCH_FAILED: allowSystemOrAdmin,
  DRIVER_ASSIGNED: allowSystemOrAdmin,
  DRIVER_EN_ROUTE_PICKUP: assignedDriver,
  DRIVER_CANCELED: assignedDriver,
  DRIVER_PICKED_UP: assignedDriverOrVendor,
  DRIVER_EN_ROUTE_DROPOFF: assignedDriver,
  DRIVER_ARRIVED: assignedDriver,
  DRIVER_ID_SCAN_STARTED: assignedDriver,
  ID_SCAN_PASSED: allowSystemOrAdmin,
  ID_SCAN_FAILED: allowSystemOrAdmin,
  DRIVER_DELIVERED: assignedDriver,
  DRIVER_ID_SCAN_RETRY: assignedDriver,
  DRIVER_RETURNED: assignedDriver,
  DISPUTE_OPENED: customerOrAdmin,
  // The customer opens a dispute; the dispensary (or an admin, for support
  // tooling) resolves it — same authz surface as the other vendor actions.
  DISPUTE_RESOLVED: vendorOwnsOrder,
};

/**
 * The two terminal states that still carry a documented exit edge:
 * `delivered` → `disputed` (DISPUTE_OPENED) and `disputed` → `delivered`
 * (DISPUTE_RESOLVED). Every other terminal state rejects all events. Kept as
 * a set so the guard below reads as intent rather than a chain of `!==`.
 */
const TERMINAL_STATES_WITH_EXIT: ReadonlySet<OrderState> = new Set<OrderState>([
  'delivered',
  'disputed',
]);

export interface ScopedOrderRepos {
  readonly orders: OrdersRepository;
}

export type OrderScopedReposFactory = (db: Database) => ScopedOrderRepos;

export interface TransitionResult {
  readonly orderId: string;
  readonly fromStatus: OrderState;
  readonly toStatus: OrderState;
}

/**
 * Composer-friendly transition result — `result` is the transition outcome,
 * `deferredEvent` is the `OrderTransitionedEvent` that the outer caller
 * MUST emit AFTER their tx commits. Returned by `transitionWithinTx` so
 * a composing service (e.g. `DriverOffersService.accept`) can run the
 * order transition inside one outer tx alongside related mutations
 * (offer flip + driver assignment) without firing event subscribers
 * before the data is durable.
 */
export interface DeferredTransitionResult {
  readonly result: TransitionResult;
  readonly deferredEvent: OrderTransitionedEvent;
}

@Injectable()
export class OrderTransitionService {
  private readonly logger = new Logger(OrderTransitionService.name);

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: Database,
    private readonly reposFactory: OrderScopedReposFactory,
    private readonly events: EventEmitter2,
  ) {}

  /**
   * Standalone transition — opens its own tx via `applyTransition`,
   * commits, then emits the `OrderTransitionedEvent`. This is the path
   * the vendor + customer + system HTTP controllers all use.
   */
  async transition(req: TransitionRequest): Promise<TransitionResult> {
    const { result, deferredEvent } = await this.transitionWithinTx(req, this.db);
    // Emit AFTER commit so downstream subscribers (notifications, realtime,
    // dispatch) never observe a state that has been rolled back. A
    // subscriber that throws must NOT abort the response — the DB has
    // already committed, so the caller's mutation is durable regardless
    // of whether the side-effect chain succeeded. We log and continue.
    this.emitDeferred(deferredEvent);
    return result;
  }

  /**
   * Composer transition — runs `applyTransition` against the supplied tx
   * (Drizzle creates a SAVEPOINT when `applyTransition` calls
   * `tx.transaction(...)` on a tx-bound repo) so the order UPDATE +
   * `order_events` + `order_status_history` writes share durability
   * with whatever else the outer caller is doing in the same tx.
   *
   * Does NOT emit the event — the caller must do that *after* their
   * outer tx commits, by calling `emitDeferred(deferredEvent)` or
   * emitting directly via the EventEmitter2 they hold.
   */
  async transitionWithinTx(
    req: TransitionRequest,
    tx: Database,
  ): Promise<DeferredTransitionResult> {
    const authFn = AUTH_BY_EVENT[req.event];
    // The repo opens a (savepoint-or-tx) on the tx handle we pass in,
    // acquires SELECT … FOR UPDATE on the order row, and hands us the
    // locked snapshot. We resolve the transition (authz → terminal check
    // → state machine) using the LOCKED status, not the pre-lock status
    // — so two concurrent VENDOR_ACCEPTs on the same `placed` order
    // serialise: the first sees `placed` and writes `accepted`; the
    // second sees `accepted` and bails via the machine's
    // ORDER_INVALID_TRANSITION. Without the in-lock resolution, both
    // would pass the machine check and silently double-write.
    //
    // The closure throws OrderError on any failure; the repo's
    // (savepoint-or-tx) rolls back automatically so no order_events /
    // order_status_history row is left dangling on a refused transition.
    // The resolver runs inside the row lock. We capture the locked
    // status into a holder so that, after `applyTransition` returns, we
    // can return both `fromStatus` and `toStatus` without re-querying.
    // A holder (rather than `let`) keeps the post-commit unwrap a single
    // explicit `OrderError` instead of a non-null assertion.
    const fromStatusHolder: { value?: OrderState } = {};
    const repos = this.reposFactory(tx);
    let updated;
    try {
      updated = await repos.orders.applyTransition(req.orderId, (locked) => {
        if (
          !authFn(req.actor, {
            userId: locked.userId,
            dispensaryId: locked.dispensaryId,
            driverId: locked.driverId,
          })
        ) {
          throw OrderError.actorForbidden(
            `actor (role=${req.actor.role}) is not permitted to send ${req.event} on this order`,
            { orderId: req.orderId, event: req.event, actorRole: req.actor.role },
          );
        }

        const fromStatus = locked.status;
        // Defence-in-depth: a terminal state must never accept any event,
        // except the two documented exit edges (`delivered` → `disputed`
        // and `disputed` → `delivered`) declared in the machine itself. The
        // state-machine `nextOrderState` already enforces this, but checking
        // it up here keeps the error code explicit (`ORDER_TERMINAL_STATE`)
        // without depending on the machine to classify it.
        if (isTerminalOrderState(fromStatus) && !TERMINAL_STATES_WITH_EXIT.has(fromStatus)) {
          throw OrderError.terminalState(fromStatus, req.event);
        }

        const toStatus = nextOrderState(fromStatus, req.event);
        fromStatusHolder.value = fromStatus;

        return {
          toStatus,
          eventType: req.event,
          actorUserId: req.actor.userId,
          actorRole: req.actor.role,
          payload: req.payload,
          reason: req.reason,
          patch: req.patch,
          stampTimestamp: req.stampTimestamp,
        };
      });
    } catch (err) {
      // Translate the repo's generic NotFoundError into the order-domain
      // ORDER_NOT_FOUND code so the iOS client can render the right
      // message. Other DomainErrors (OrderError thrown from the resolver,
      // RepositoryError on the impossible vanished-row case) propagate.
      if (err instanceof NotFoundError) {
        throw OrderError.notFound(req.orderId);
      }
      throw err;
    }

    const resolvedFromStatus = fromStatusHolder.value;
    if (resolvedFromStatus === undefined) {
      // Unreachable: the resolver assigns before returning, and any throw
      // inside the resolver propagates from `applyTransition` instead of
      // reaching this point. Surface as OrderError so the error envelope
      // stays in the order domain rather than leaking as a generic 500.
      throw OrderError.invariantBroken(
        `applyTransition returned without resolver assigning fromStatus`,
        { orderId: req.orderId },
      );
    }
    const result: TransitionResult = {
      orderId: updated.id,
      fromStatus: resolvedFromStatus,
      toStatus: updated.status,
    };
    const deferredEvent = new OrderTransitionedEvent({
      orderId: result.orderId,
      fromStatus: result.fromStatus,
      toStatus: result.toStatus,
      event: req.event,
      actor: req.actor,
      occurredAt: new Date(),
      ...(req.reason !== undefined ? { reason: req.reason } : {}),
    });
    return { result, deferredEvent };
  }

  /**
   * Emit a deferred `OrderTransitionedEvent` (returned from
   * `transitionWithinTx`) AFTER the caller's outer tx commits.
   * Swallows subscriber exceptions so a notifier crash does not abort
   * the caller's response — the DB is already committed, the
   * transition is durable, and the most we can do for a downstream
   * failure is log it.
   */
  emitDeferred(deferredEvent: OrderTransitionedEvent): void {
    try {
      this.events.emit(ORDER_TRANSITIONED_EVENT, deferredEvent);
    } catch (err) {
      this.logger.error(
        { orderId: deferredEvent.orderId, event: deferredEvent.event, err },
        'OrderTransitionedEvent subscriber threw — transition is durable, downstream side-effects may be missed',
      );
    }
  }
}
