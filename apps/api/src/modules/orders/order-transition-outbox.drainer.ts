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
 * Delivery is at-least-once. Listeners dedupe per (orderId, toStatus,
 * eventId), which is why the event carries `eventId`.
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
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 10 * 60_000;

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

/** Exponential backoff for a row that failed `attempts` times. */
export function outboxRetryDelayMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(exponent, 16));
}

@Injectable()
export class OrderTransitionOutboxDrainer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OrderTransitionOutboxDrainer.name);
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<OutboxDrainSummary> | null = null;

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
      const message = err instanceof Error ? err.message : String(err);
      const retryAt = new Date(this.now().getTime() + outboxRetryDelayMs(row.attempts));
      this.logger.warn(
        `order transition outbox: emit failed for event ${row.id} (order ${row.orderId}, attempt ${String(row.attempts)}): ${message}; retrying at ${retryAt.toISOString()}`,
      );
      await this.deps.orders.recordTransitionDispatchFailure(row.id, message, retryAt);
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
