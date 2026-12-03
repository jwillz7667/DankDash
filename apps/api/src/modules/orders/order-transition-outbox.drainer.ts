/**
 * Order transition outbox drain (audit M-14).
 *
 * `OrdersRepository.applyTransition` writes an `order_transition_outbox`
 * row inside every transition tx. `OrderTransitionService` emits the
 * `OrderTransitionedEvent` right after commit and stamps the row
 * dispatched. This drain covers everything that path misses:
 *
 *   - worker-originated transitions (dispatch `DISPATCH_FAILED`,
 *     scheduled-release `DISPATCH_QUEUE`, geofence `DRIVER_ARRIVED`): the
 *     worker process has no in-process bus, so its rows are due at once and
 *     the drain emits them on its next pass;
 *   - an API crash between commit and the inline emit, or a failed
 *     dispatched-stamp: those rows become due after
 *     `OUTBOX_CALLER_EMIT_GRACE_MS` and are emitted here.
 *
 * Delivery guarantee: at-least-once ONTO THE IN-PROCESS BUS, not
 * at-least-once listener success. A row is stamped dispatched as soon as
 * `emitAsync` resolves. Every production `ORDER_TRANSITIONED_EVENT`
 * listener (realtime, notifications, metrc-enqueue, dispatch-queue) is
 * registered with `@OnEvent(..., { suppressErrors: true })` and catches
 * internally, so a listener's own transient failure (Redis down, provider
 * 5xx) is logged by that listener and is NOT retried by the outbox. Each
 * listener owns its own recovery: the realtime stream has the iOS poll
 * backstop, Metrc has the nightly reconcile, dispatch has the worker's
 * ASAP ready sweep, notifications are best-effort. If a listener ever
 * needs outbox-level retry it must register with `suppressErrors: false`
 * (Nest defaults it to true, so omitting the option is not enough) and
 * rethrow;
 * the drain then records `last_error` and the row is claimed again once
 * its lease (`OUTBOX_DRAIN_LEASE_MS`) runs out.
 *
 * Duplicates are possible (inline emit plus a drain re-emit after a lost
 * dispatched stamp), so listeners dedupe per (orderId, toStatus,
 * eventId), which is why the event carries `eventId`. Ordering is NOT
 * guaranteed: a drained worker event can reach listeners after a later
 * inline API event for the same order. Consumers order by the event's
 * `occurredAt` (the realtime envelope's `payload.changedAt`), never by
 * arrival.
 *
 * Retention: dispatched rows older than `OUTBOX_RETENTION_MS` are deleted
 * in bounded batches, at most once per `OUTBOX_PURGE_INTERVAL_MS` per
 * process. Undispatched rows are never purged.
 *
 * Claiming is lease-based (`FOR UPDATE SKIP LOCKED` + `next_attempt_at`
 * pushed forward), so several API pods can drain concurrently without
 * emitting the same row inside one lease. A pass never overlaps the
 * previous one in the same process.
 */
import { type OrdersRepository, type OrderTransitionOutboxRow } from '@dankdash/db';
import { isActorRole, isOrderEventType, type OrderTransitionActor } from '@dankdash/orders';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { type EventEmitter2 } from '@nestjs/event-emitter';
import { ORDER_TRANSITIONED_EVENT, OrderTransitionedEvent } from './order-transition.events.js';

export const OUTBOX_DRAIN_INTERVAL_MS = 2_000;
export const OUTBOX_DRAIN_BATCH_SIZE = 50;
/** How long a claimed row is invisible to other drainers. */
export const OUTBOX_DRAIN_LEASE_MS = 60_000;
/** Dispatched outbox rows are kept this long (the audit lives in order_events). */
export const OUTBOX_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** Minimum gap between retention purges in one process. */
export const OUTBOX_PURGE_INTERVAL_MS = 60 * 60_000;
/** Max rows deleted per purge statement; a pass loops until a short batch. */
export const OUTBOX_PURGE_BATCH_SIZE = 5_000;
/** Upper bound on purge statements per pass so one pass stays short. */
const OUTBOX_PURGE_MAX_BATCHES = 20;

export interface OrderTransitionOutboxDrainerDeps {
  readonly orders: OrdersRepository;
  readonly events: EventEmitter2;
  readonly intervalMs?: number;
  readonly batchSize?: number;
  readonly leaseMs?: number;
  /** Override for tests; defaults to wall-clock. */
  readonly now?: () => Date;
}

export interface OutboxDrainSummary {
  readonly claimed: number;
  readonly emitted: number;
  readonly failed: number;
  readonly discarded: number;
}

@Injectable()
export class OrderTransitionOutboxDrainer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OrderTransitionOutboxDrainer.name);
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<OutboxDrainSummary> | null = null;
  private lastPurgeAt: number | null = null;

  constructor(private readonly deps: OrderTransitionOutboxDrainerDeps) {
    this.now = deps.now ?? ((): Date => new Date());
  }

  onApplicationBootstrap(): void {
    const intervalMs = this.deps.intervalMs ?? OUTBOX_DRAIN_INTERVAL_MS;
    this.timer = setInterval(() => {
      this.tick();
    }, intervalMs);
    // Never keep the process alive just for the drain.
    this.timer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight !== null) {
      await this.inFlight;
    }
  }

  /** One scheduled pass; skipped while the previous pass is still running. */
  tick(): void {
    if (this.inFlight !== null) {
      this.logger.debug('order transition outbox: previous drain still running — skipping tick');
      return;
    }
    const run = this.drainOnce()
      .then(async (summary) => {
        try {
          await this.purgeIfDue();
        } catch (err) {
          // Retention is housekeeping: a failed purge is retried on the
          // next interval and never affects delivery.
          const message = err instanceof Error ? err.message : String(err);
          this.logger.error(`order transition outbox purge failed: ${message}`);
        }
        return summary;
      })
      .catch((err: unknown): OutboxDrainSummary => {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`order transition outbox drain failed: ${message}`);
        return { claimed: 0, emitted: 0, failed: 0, discarded: 0 };
      })
      .finally(() => {
        this.inFlight = null;
      });
    this.inFlight = run;
  }

  /**
   * Delete dispatched rows past retention, at most once per
   * `OUTBOX_PURGE_INTERVAL_MS`. Several pods may purge concurrently; the
   * DELETE is idempotent, so that only costs a little duplicate work.
   * Returns the number of rows deleted, or null when not due.
   */
  async purgeIfDue(): Promise<number | null> {
    const nowMs = this.now().getTime();
    if (this.lastPurgeAt !== null && nowMs - this.lastPurgeAt < OUTBOX_PURGE_INTERVAL_MS) {
      return null;
    }
    this.lastPurgeAt = nowMs;
    const cutoff = new Date(nowMs - OUTBOX_RETENTION_MS);
    let total = 0;
    for (let i = 0; i < OUTBOX_PURGE_MAX_BATCHES; i += 1) {
      const deleted = await this.deps.orders.purgeDispatchedTransitions(
        cutoff,
        OUTBOX_PURGE_BATCH_SIZE,
      );
      total += deleted;
      if (deleted < OUTBOX_PURGE_BATCH_SIZE) break;
    }
    if (total > 0) {
      this.logger.log(
        `order transition outbox: purged ${String(total)} dispatched rows older than ${cutoff.toISOString()}`,
      );
    }
    return total;
  }

  /** Claim and emit one batch of due outbox rows. */
  async drainOnce(): Promise<OutboxDrainSummary> {
    const rows = await this.deps.orders.claimUndispatchedTransitions({
      now: this.now(),
      limit: this.deps.batchSize ?? OUTBOX_DRAIN_BATCH_SIZE,
      leaseMs: this.deps.leaseMs ?? OUTBOX_DRAIN_LEASE_MS,
    });
    let emitted = 0;
    let failed = 0;
    let discarded = 0;
    for (const row of rows) {
      const outcome = await this.deliver(row);
      if (outcome === 'emitted') emitted += 1;
      else if (outcome === 'failed') failed += 1;
      else discarded += 1;
    }
    if (rows.length > 0) {
      this.logger.log(
        `order transition outbox: claimed=${String(rows.length)} emitted=${String(emitted)} failed=${String(failed)} discarded=${String(discarded)}`,
      );
    }
    return { claimed: rows.length, emitted, failed, discarded };
  }

  private async deliver(
    row: OrderTransitionOutboxRow,
  ): Promise<'emitted' | 'failed' | 'discarded'> {
    const event = toEvent(row);
    if (event === null) {
      // Not an order-machine event (or a corrupt actor role): no listener
      // can act on it and retrying will never fix it. Stamp it so it stops
      // being claimed, and log loudly — it means a writer bypassed the
      // transition service vocabulary.
      this.logger.error(
        `order transition outbox: row ${row.id} (order ${row.orderId}) has unknown event_type=${row.eventType} or actor_role=${String(row.actorRole)}; discarding`,
      );
      await this.deps.orders.markTransitionDispatched(row.id, this.now());
      return 'discarded';
    }
    try {
      await this.deps.events.emitAsync(ORDER_TRANSITIONED_EVENT, event);
    } catch (err) {
      // Only reachable when a listener registered with
      // `suppressErrors: false` rethrows (see the header). The row stays
      // undispatched and is claimed again when its lease runs out.
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `order transition outbox: emit rejected for event ${row.id} (order ${row.orderId}, attempt ${String(row.attempts)}): ${message}; retrying after the claim lease`,
      );
      await this.deps.orders.recordTransitionDispatchFailure(row.id, message);
      return 'failed';
    }
    await this.deps.orders.markTransitionDispatched(row.id, this.now());
    return 'emitted';
  }
}

/** Rebuild the in-process event from its outbox row; null if unusable. */
export function toEvent(row: OrderTransitionOutboxRow): OrderTransitionedEvent | null {
  if (!isOrderEventType(row.eventType)) return null;
  const role = row.actorRole ?? 'system';
  if (!isActorRole(role)) return null;
  const actor: OrderTransitionActor = {
    role,
    ...(row.actorUserId === null ? {} : { userId: row.actorUserId }),
    ...(row.actorDispensaryId === null ? {} : { dispensaryId: row.actorDispensaryId }),
  };
  return new OrderTransitionedEvent({
    eventId: row.id,
    orderId: row.orderId,
    fromStatus: row.fromStatus,
    toStatus: row.toStatus,
    event: row.eventType,
    actor,
    occurredAt: row.occurredAt,
    ...(row.reason === null ? {} : { reason: row.reason }),
  });
}
