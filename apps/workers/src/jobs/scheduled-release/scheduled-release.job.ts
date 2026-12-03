/**
 * Scheduled-release worker.
 *
 * Companion to the auto-dispatch listener. Future-dated ("schedule for
 * later") orders are placed like any other and flow through the vendor
 * accept → prepping → ready_for_pickup path normally, but the single
 * automatic hop `ready_for_pickup → awaiting_driver` is deferred for them:
 * the API's `OrderDispatchQueueListener` parks a not-yet-due scheduled order
 * in `ready_for_pickup` instead of dispatching it.
 *
 * This tick is what un-parks them. It scans orders sitting in
 * `ready_for_pickup` whose release instant (`scheduled_for -
 * SCHEDULED_DISPATCH_LEAD`) has arrived and fires the system `DISPATCH_QUEUE`
 * event, moving them to `awaiting_driver` where the existing dispatch tick
 * (every 5s) picks them up and starts offering the job.
 *
 * ASAP backstop (audit M-16): an ASAP order (`scheduled_for IS NULL`) only
 * leaves `ready_for_pickup` through the API's post-commit auto-dispatch
 * listener. If that listener fails, or the API dies between commit and
 * emit, the order would sit there forever. The same tick therefore also
 * re-queues ASAP orders that entered `ready_for_pickup` more than
 * `ASAP_READY_STALE_AFTER_MS` ago. In the healthy path the listener moves
 * them within milliseconds, so the sweep finds nothing.
 *
 * Consistency with the rest of the worker fleet: like `dispatch.job.ts`'s
 * `failOrder`, the transition runs through the shared worker transition
 * helper (`OrdersRepository.applyTransition` with the API's authz matrix and
 * state machine under the row lock), so a concurrent transition — a vendor
 * store-cancel, or the API listener dispatching the same order the instant
 * it came due — serialises. The loser sees a non-`ready_for_pickup` status
 * and gets `ORDER_INVALID_TRANSITION`, which we treat as the benign
 * "already handled" outcome. The transition's outbox row is emitted as an
 * `OrderTransitionedEvent` by the API's outbox drain.
 *
 * Per-order failures never abort the tick — each order's transition is its
 * own try/catch, so one wedged row can't strand the rest of the batch.
 */
import { type Logger } from '@dankdash/config';
import { type Order, type OrdersRepository } from '@dankdash/db';
import { OrderError, SCHEDULED_DISPATCH_LEAD_MS } from '@dankdash/orders';
import { transitionOrderFromWorker } from '../../shared/order-transition.js';

/**
 * How long an ASAP order may sit in `ready_for_pickup` before the sweep
 * re-queues it. Comfortably above the listener's normal latency (ms), well
 * below anything a customer would notice.
 */
export const ASAP_READY_STALE_AFTER_MS = 60_000;

export interface ScheduledReleaseJobDeps {
  readonly orders: OrdersRepository;
  readonly logger: Logger;
}

export interface ScheduledReleaseJobInput {
  readonly now: Date;
  readonly deps: ScheduledReleaseJobDeps;
}

export interface ScheduledReleaseJobSummary {
  /** Due scheduled orders the tick scanned. */
  readonly considered: number;
  /** ASAP orders found stuck in `ready_for_pickup` past the grace period. */
  readonly asapConsidered: number;
  /** Orders released to `awaiting_driver` this tick. */
  readonly released: number;
  /** Order had already moved past `ready_for_pickup` (concurrent transition). */
  readonly skipped: number;
  /** Per-order failures (DB error) — never blocks the rest of the batch. */
  readonly errors: number;
}

export async function runScheduledReleaseJob(
  input: ScheduledReleaseJobInput,
): Promise<ScheduledReleaseJobSummary> {
  const { now, deps } = input;
  const log = deps.logger.child({ job: 'scheduled-release' });

  // An order is due when `now >= scheduled_for - lead`, i.e.
  // `scheduled_for <= now + lead`. Query the released set directly off the
  // partial index rather than scanning every ready_for_pickup order.
  const dueBefore = new Date(now.getTime() + SCHEDULED_DISPATCH_LEAD_MS);
  const due = await deps.orders.listScheduledReadyDue(dueBefore);
  const asapStale = await deps.orders.listAsapReadyStale(
    new Date(now.getTime() - ASAP_READY_STALE_AFTER_MS),
  );
  if (asapStale.length > 0) {
    log.warn(
      { orderIds: asapStale.map((o) => o.id) },
      'scheduled-release: ASAP orders stuck in ready_for_pickup — re-queuing for dispatch',
    );
  }

  let released = 0;
  let skipped = 0;
  let errors = 0;

  for (const order of [...due, ...asapStale]) {
    try {
      const outcome = await releaseOrder(order, deps);
      if (outcome === 'released') released += 1;
      else skipped += 1;
    } catch (err) {
      errors += 1;
      const message = err instanceof Error ? err.message : String(err);
      log.error({ orderId: order.id, err: message }, 'scheduled-release: per-order failure');
    }
  }

  const summary: ScheduledReleaseJobSummary = {
    considered: due.length,
    asapConsidered: asapStale.length,
    released,
    skipped,
    errors,
  };
  log.info({ summary }, 'scheduled-release tick complete');
  return summary;
}

async function releaseOrder(
  order: Order,
  deps: ScheduledReleaseJobDeps,
): Promise<'released' | 'skipped'> {
  try {
    await transitionOrderFromWorker(deps.orders, {
      orderId: order.id,
      event: 'DISPATCH_QUEUE',
      actor: { role: 'system' },
      payload:
        order.scheduledFor === null
          ? { trigger: 'asap_ready_sweep' }
          : { scheduledFor: order.scheduledFor.toISOString() },
      reason:
        order.scheduledFor === null
          ? 'ASAP order re-queued: auto-dispatch did not run'
          : 'scheduled order released to dispatch',
    });
    deps.logger.info(
      { orderId: order.id, scheduledFor: order.scheduledFor?.toISOString() ?? null },
      'scheduled-release: order released to awaiting_driver',
    );
    return 'released';
  } catch (err) {
    if (err instanceof OrderError) {
      // Concurrent transition won the race (store cancel, or the API listener
      // dispatched it the instant it came due). Benign — nothing to release.
      deps.logger.info(
        { orderId: order.id, code: err.code },
        'scheduled-release: skipped — order no longer in ready_for_pickup',
      );
      return 'skipped';
    }
    throw err;
  }
}
