/**
 * Auto-dispatch bridge: the moment an order reaches `ready_for_pickup`,
 * fire the system `DISPATCH_QUEUE` event so it advances to
 * `awaiting_driver` and becomes visible to the dispatch worker
 * (`apps/workers/src/jobs/dispatch/dispatch.job.ts`, which only scans
 * `awaiting_driver`). Without this listener the chain stalls the instant
 * a vendor marks an order ready — nothing else fires `DISPATCH_QUEUE`.
 *
 * Why a listener and not an inline call from the vendor `/ready` handler:
 * queuing for dispatch is a cross-module reaction to the order state
 * machine, the same shape as the realtime / metrc / notifications
 * listeners. The vendor's job is to mark the order ready; turning that
 * into a dispatchable job is the dispatch domain's concern, decoupled via
 * the in-process event bus. `actor.role: 'system'` is the same actor the
 * dispatch worker uses for `DISPATCH_FAILED`.
 *
 * Re-entrancy: this listener fires `DISPATCH_QUEUE` only when an order
 * *enters* `ready_for_pickup`. `DISPATCH_QUEUE` is legal only from
 * `ready_for_pickup` and moves the order to `awaiting_driver`, so the
 * follow-on `OrderTransitionedEvent` (toStatus `awaiting_driver`) hits the
 * `toStatus !== 'ready_for_pickup'` guard and is a no-op. No loop.
 *
 * Scheduled orders: a future-dated ("schedule for later") order that a
 * vendor marks ready ahead of its window is NOT dispatched immediately —
 * doing so would strand a driver at the counter until the slot. When the
 * order is not yet due (`now < scheduled_for - lead`) this listener leaves
 * it parked in `ready_for_pickup`; the scheduled-release worker
 * (`apps/workers/.../scheduled-release`) fires `DISPATCH_QUEUE` once the
 * release instant arrives. ASAP orders (`scheduled_for = null`) are always
 * "due" and dispatch immediately, exactly as before.
 *
 * Idempotency: duplicate `ready_for_pickup` events are a real path (the
 * outbox drain re-emits an API transition whose dispatched stamp was lost).
 * A redelivery finds the order already past `ready_for_pickup`: at
 * `awaiting_driver` (or later) the second `DISPATCH_QUEUE` is refused with
 * `ORDER_INVALID_TRANSITION`; if the order was canceled meanwhile it is
 * refused with `ORDER_TERMINAL_STATE`. Both are the expected benign outcome
 * — logged at debug, not error — so a redelivery never produces a spurious
 * alert. Same pair the payment-methods service treats as benign. Every other failure is logged at
 * error level; the triggering transition is already durable (committed
 * before `emitDeferred` fired), so a missed auto-dispatch degrades to the
 * dispatch worker's own backstop / manual intervention rather than data loss.
 */
import { type OrdersRepository } from '@dankdash/db';
import { OrderError, isScheduledDispatchDue } from '@dankdash/orders';
import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { ORDER_TRANSITIONED_EVENT, OrderTransitionedEvent } from './order-transition.events.js';
import { OrderTransitionService } from './order-transition.service.js';

export interface OrderDispatchQueueListenerDeps {
  readonly transitions: OrderTransitionService;
  /** Read-only lookup for the order's `scheduled_for` (defer gate). */
  readonly orders: OrdersRepository;
}

@Injectable()
export class OrderDispatchQueueListener {
  private readonly logger = new Logger(OrderDispatchQueueListener.name);

  constructor(private readonly deps: OrderDispatchQueueListenerDeps) {}

  @OnEvent(ORDER_TRANSITIONED_EVENT, { suppressErrors: true })
  async onOrderTransitioned(event: OrderTransitionedEvent): Promise<void> {
    if (event.toStatus !== 'ready_for_pickup') {
      return;
    }

    // Defer scheduled orders that aren't due yet — leave them parked in
    // `ready_for_pickup` for the scheduled-release worker. A missing order
    // row (impossible post-transition) resolves to `null` scheduledFor, which
    // is "due", so the ASAP path is unchanged.
    const order = await this.deps.orders.findById(event.orderId);
    const scheduledFor = order?.scheduledFor ?? null;
    if (!isScheduledDispatchDue(scheduledFor, new Date())) {
      this.logger.debug(
        `deferring auto-dispatch for scheduled order ${event.orderId} until near ${scheduledFor?.toISOString() ?? 'unknown'}`,
      );
      return;
    }

    try {
      await this.deps.transitions.transition({
        orderId: event.orderId,
        event: 'DISPATCH_QUEUE',
        actor: { role: 'system' },
        reason: 'auto-dispatch on ready_for_pickup',
      });
      this.logger.debug(`auto-dispatched order ${event.orderId} → awaiting_driver`);
    } catch (err) {
      if (
        err instanceof OrderError &&
        (err.code === 'ORDER_INVALID_TRANSITION' || err.code === 'ORDER_TERMINAL_STATE')
      ) {
        // Benign: the order already moved past `ready_for_pickup` (a
        // duplicate or redelivered event, or a concurrent STORE_CANCEL that
        // left it terminal). Nothing to do.
        this.logger.debug(`auto-dispatch skipped for order ${event.orderId}: ${err.message}`);
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `auto-dispatch failed for order ${event.orderId}: ${message}`,
        err instanceof Error ? err.stack : undefined,
      );
    }
  }
}
