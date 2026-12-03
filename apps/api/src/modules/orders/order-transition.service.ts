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
 *   5. Writes the `order_transition_outbox` row in the same tx (the repo
 *      does this for every transition, worker-originated ones included).
 *   6. Emits a typed `OrderTransitionedEvent` *after the tx commits*
 *      (so subscribers — realtime push, notifications, dispatch — never
 *      see a state that the DB has not yet committed), then stamps the
 *      outbox row dispatched. If the process dies between commit and
 *      emit, `OrderTransitionOutboxDrainer` emits it from the outbox.
 *      The event carries `eventId` (the `order_events` row id) so
 *      listeners can be idempotent per (orderId, toStatus, eventId).
 *
 * The authorization matrix (`AUTH_BY_EVENT`) and the in-lock resolution
 * live in `@dankdash/orders` (`resolveOrderTransition`) so the worker
 * transition helper applies exactly the same rules.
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
  OrderError,
  resolveOrderTransition,
  type ActorRole,
  type OrderEventType,
  type OrderState,
  type OrderTransitionActor,
} from '@dankdash/orders';
import { NotFoundError } from '@dankdash/types';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DRIZZLE_DB } from '../../infrastructure/drizzle.module.js';
import { ORDER_TRANSITIONED_EVENT, OrderTransitionedEvent } from './order-transition.events.js';

export type { ActorRole, OrderTransitionActor };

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

export interface ScopedOrderRepos {
  readonly orders: OrdersRepository;
}

export type OrderScopedReposFactory = (db: Database) => ScopedOrderRepos;

export interface TransitionResult {
  readonly orderId: string;
  readonly fromStatus: OrderState;
  readonly toStatus: OrderState;
  /**
   * When the transition committed: the `occurred_at` of its `order_events`
   * row, the same instant the `OrderTransitionedEvent` (and so the realtime
   * `changedAt`) carries. HTTP responses report this as `statusChangedAt`
   * so clients order action responses and realtime events on one clock.
   */
  readonly occurredAt: Date;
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
    let applied;
    try {
      applied = await repos.orders.applyTransitionDetailed(
        req.orderId,
        (locked) => {
          const toStatus = resolveOrderTransition(locked, req.event, req.actor, req.orderId);
          fromStatusHolder.value = locked.status;
          return {
            toStatus,
            eventType: req.event,
            actorUserId: req.actor.userId,
            actorRole: req.actor.role,
            actorDispensaryId: req.actor.dispensaryId,
            payload: req.payload,
            reason: req.reason,
            patch: req.patch,
            stampTimestamp: req.stampTimestamp,
          };
        },
        { callerEmits: true },
      );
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
      orderId: applied.order.id,
      fromStatus: resolvedFromStatus,
      toStatus: applied.order.status,
      occurredAt: applied.occurredAt,
    };
    const deferredEvent = new OrderTransitionedEvent({
      eventId: applied.eventId,
      orderId: result.orderId,
      fromStatus: result.fromStatus,
      toStatus: result.toStatus,
      event: req.event,
      actor: req.actor,
      occurredAt: result.occurredAt,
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
    // Stamp the outbox row so the drain does not re-emit it. Best-effort:
    // if the stamp fails the drain re-emits after the grace period and the
    // listeners dedupe on `eventId`.
    void this.markDispatched(deferredEvent);
  }

  private async markDispatched(deferredEvent: OrderTransitionedEvent): Promise<void> {
    try {
      await this.reposFactory(this.db).orders.markTransitionDispatched(deferredEvent.eventId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        { orderId: deferredEvent.orderId, eventId: deferredEvent.eventId, err: message },
        'order transition outbox: failed to mark dispatched — drain will re-emit (listeners are idempotent)',
      );
    }
  }
}
