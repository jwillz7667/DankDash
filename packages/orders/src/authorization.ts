/**
 * Who may send which order event, and the single resolver every
 * transition path runs under the order row lock.
 *
 * The authorization matrix used to live inline in the API's
 * `OrderTransitionService`. Worker processes (dispatch, scheduled
 * release, geofence arrival) cannot import from the API, so they used to
 * hand-roll their own resolvers with no authz check at all. Keeping the
 * matrix here, next to the machine, gives both processes the same rules:
 * the API service and the worker transition helper both call
 * {@link resolveOrderTransition}, so a worker can never perform an edge
 * the matrix would refuse an HTTP caller.
 *
 * Pure: no I/O. The caller supplies the locked row snapshot.
 */
import { OrderError } from './errors.js';
import { type OrderEventType } from './events.js';
import { nextOrderState } from './order-machine.js';
import { isTerminalOrderState, type OrderState } from './states.js';

export const ACTOR_ROLES = ['customer', 'vendor', 'driver', 'system', 'admin'] as const;
export type ActorRole = (typeof ACTOR_ROLES)[number];

export function isActorRole(value: unknown): value is ActorRole {
  return typeof value === 'string' && (ACTOR_ROLES as readonly string[]).includes(value);
}

export interface OrderTransitionActor {
  readonly userId?: string;
  readonly role: ActorRole;
  readonly dispensaryId?: string;
}

/** The ownership columns of the locked order row the predicates read. */
export interface OrderOwnership {
  readonly userId: string;
  readonly dispensaryId: string;
  readonly driverId: string | null;
}

/**
 * Per-event authorization predicate. Returns true if the actor is allowed
 * to fire the event against an order with the given ownership.
 */
export type OrderEventAuthFn = (actor: OrderTransitionActor, order: OrderOwnership) => boolean;

const allowSystemOrAdmin: OrderEventAuthFn = (a) => a.role === 'system' || a.role === 'admin';

const vendorOwnsOrder: OrderEventAuthFn = (a, o) =>
  (a.role === 'vendor' && a.dispensaryId === o.dispensaryId) || a.role === 'admin';

const customerOwnsOrder: OrderEventAuthFn = (a, o) =>
  (a.role === 'customer' && a.userId === o.userId) || a.role === 'admin';

const assignedDriver: OrderEventAuthFn = (a, o) =>
  (a.role === 'driver' && o.driverId !== null && a.userId === o.driverId) || a.role === 'admin';

// Handoff is the one transition both sides of the counter can attest to:
// the assigned driver from the app, or the dispensary staff from the
// portal's "Confirm handoff" — whichever lands first wins the row lock.
const assignedDriverOrVendor: OrderEventAuthFn = (a, o) =>
  assignedDriver(a, o) || vendorOwnsOrder(a, o);

/**
 * Authorization matrix, exhaustive by `OrderEventType`. Adding an event in
 * `events.ts` without an entry here breaks `tsc`.
 */
export const AUTH_BY_EVENT: Readonly<Record<OrderEventType, OrderEventAuthFn>> = {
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
  DISPUTE_OPENED: customerOwnsOrder,
  // The customer opens a dispute; the dispensary (or an admin, for support
  // tooling) resolves it — same authz surface as the other vendor actions.
  DISPUTE_RESOLVED: vendorOwnsOrder,
};

const ORDER_EVENT_TYPES: ReadonlySet<string> = new Set(Object.keys(AUTH_BY_EVENT));

export function isOrderEventType(value: unknown): value is OrderEventType {
  return typeof value === 'string' && ORDER_EVENT_TYPES.has(value);
}

/**
 * The two terminal states that still carry a documented exit edge:
 * `delivered` → `disputed` (DISPUTE_OPENED) and `disputed` → `delivered`
 * (DISPUTE_RESOLVED). Every other terminal state rejects all events.
 */
const TERMINAL_STATES_WITH_EXIT: ReadonlySet<OrderState> = new Set<OrderState>([
  'delivered',
  'disputed',
]);

export interface LockedOrderForResolution extends OrderOwnership {
  readonly status: OrderState;
}

/**
 * Resolve the destination state for `event` sent by `actor` against the
 * locked order row. Throws `OrderError`:
 *   - `ORDER_ACTOR_FORBIDDEN` when the matrix refuses the actor;
 *   - `ORDER_TERMINAL_STATE` from a terminal state without an exit edge;
 *   - `ORDER_INVALID_TRANSITION` when the machine has no such edge.
 */
export function resolveOrderTransition(
  locked: LockedOrderForResolution,
  event: OrderEventType,
  actor: OrderTransitionActor,
  orderId: string,
): OrderState {
  const authFn = AUTH_BY_EVENT[event];
  if (!authFn(actor, locked)) {
    throw OrderError.actorForbidden(
      `actor (role=${actor.role}) is not permitted to send ${event} on this order`,
      { orderId, event, actorRole: actor.role },
    );
  }
  if (isTerminalOrderState(locked.status) && !TERMINAL_STATES_WITH_EXIT.has(locked.status)) {
    throw OrderError.terminalState(locked.status, event);
  }
  return nextOrderState(locked.status, event);
}
