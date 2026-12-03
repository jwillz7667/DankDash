/**
 * The one way worker jobs change an order's status.
 *
 * Workers cannot reach the API's `OrderTransitionService`, so they used to
 * hand-roll `applyTransition` resolvers with no authorization check. This
 * helper runs the same in-lock resolution the API does —
 * `resolveOrderTransition` from `@dankdash/orders` (authz matrix, terminal
 * guard, state machine) — against the locked row.
 *
 * Event fan-out: `OrdersRepository.applyTransition` writes the
 * `order_transition_outbox` row in the transition tx. Worker transitions
 * do not promise an inline emit, so the row is due immediately and the
 * API's outbox drain emits the `OrderTransitionedEvent` (realtime push,
 * notifications, Metrc enqueue, dispatch hop) within a couple of seconds.
 */
import { type Order, type OrdersRepository, type TransitionResolver } from '@dankdash/db';
import {
  resolveOrderTransition,
  type OrderEventType,
  type OrderTransitionActor,
} from '@dankdash/orders';

export interface WorkerTransitionRequest {
  readonly orderId: string;
  readonly event: OrderEventType;
  readonly actor: OrderTransitionActor;
  readonly reason?: string;
  readonly payload?: Record<string, unknown>;
}

/** The resolver handed to `applyTransition` for a worker request. */
export function workerTransitionResolver(req: WorkerTransitionRequest): TransitionResolver {
  return (locked) => ({
    toStatus: resolveOrderTransition(locked, req.event, req.actor, req.orderId),
    eventType: req.event,
    actorUserId: req.actor.userId,
    actorRole: req.actor.role,
    actorDispensaryId: req.actor.dispensaryId,
    payload: req.payload,
    reason: req.reason,
  });
}

/**
 * Apply a worker-originated transition. Throws `OrderError` when the
 * actor is not allowed or the edge is illegal from the locked status
 * (typically a concurrent transition won the row lock); callers treat that
 * as the benign "already handled" outcome.
 */
export function transitionOrderFromWorker(
  orders: Pick<OrdersRepository, 'applyTransition'>,
  req: WorkerTransitionRequest,
): Promise<Order> {
  return orders.applyTransition(req.orderId, workerTransitionResolver(req));
}
