/**
 * Domain events emitted by the OrderTransitionService. Consumers (realtime
 * push, notifications, dispatch, metrics) subscribe via NestJS's
 * `OnEvent(ORDER_TRANSITIONED_EVENT)` decorator so cross-module side
 * effects stay event-driven — no direct service-to-service calls from
 * Orders into Realtime/Dispatch.
 *
 * Lives in `apps/api/src/modules/orders/` for now; will move into a
 * shared `packages/events` workspace in Phase 8 when the driver/dispatch
 * surface emits its own typed events.
 */
import type { OrderEventType, OrderState, OrderTransitionActor } from '@dankdash/orders';

export const ORDER_TRANSITIONED_EVENT = 'order.transitioned';

export interface OrderTransitionedEventPayload {
  /**
   * The `order_events` row id of this transition, which is also the
   * `order_transition_outbox` row id. The same transition can be delivered
   * more than once (inline post-commit emit, then the outbox drain after a
   * crash or a failed dispatched-stamp), so listeners must be idempotent
   * per (orderId, toStatus, eventId).
   */
  readonly eventId: string;
  readonly orderId: string;
  readonly fromStatus: OrderState;
  readonly toStatus: OrderState;
  readonly event: OrderEventType;
  readonly actor: OrderTransitionActor;
  readonly occurredAt: Date;
  /**
   * Optional human-readable reason carried from the transition request
   * (`order_status_history.reason`). Populated for actor-supplied
   * transitions like VENDOR_REJECT / *_CANCEL so downstream subscribers
   * (notifications) can surface it without re-reading the history table.
   * Never contains PII — it's the operator/customer-facing cancellation
   * or rejection note.
   */
  readonly reason?: string;
}

export class OrderTransitionedEvent implements OrderTransitionedEventPayload {
  public readonly eventId: string;
  public readonly orderId: string;
  public readonly fromStatus: OrderState;
  public readonly toStatus: OrderState;
  public readonly event: OrderEventType;
  public readonly actor: OrderTransitionActor;
  public readonly occurredAt: Date;
  public readonly reason?: string;

  constructor(payload: OrderTransitionedEventPayload) {
    this.eventId = payload.eventId;
    this.orderId = payload.orderId;
    this.fromStatus = payload.fromStatus;
    this.toStatus = payload.toStatus;
    this.event = payload.event;
    this.actor = payload.actor;
    this.occurredAt = payload.occurredAt;
    if (payload.reason !== undefined) {
      this.reason = payload.reason;
    }
  }
}
