'use server';

/**
 * Next.js server actions for the vendor-orders surface. Each action
 * builds a request-scoped `ApiClient` from the Auth.js session and
 * proxies to the typed call in `lib/api/vendor-orders.ts`. The drawer
 * (and, in Phase 14.3, the drag-drop layer) calls these from the
 * browser via the `VendorOrderActions` interface — the access token
 * never leaves the server runtime.
 *
 * Why server actions and not a client-side `ApiClient`?
 *
 *   - The access token would have to live in the browser bundle for a
 *     client-side `ApiClient` to call the API directly. We already leak
 *     it for the Socket.io handshake, but each additional leak surface
 *     is one we'd rather not have.
 *   - Server actions get full Auth.js refresh semantics for free — if a
 *     token expired between page render and the user's click, the
 *     in-flight refresh logic in `ApiClient` rotates it transparently.
 *   - `buildServerApiClient` already enforces the
 *     "no-dispensary-context → no-op" guard, so a stray click during an
 *     unsupported state surfaces as a typed error, not a 500.
 *
 * NOTE: Next.js 15 server-action files restrict top-level exports to
 * async functions. Helpers and error types live in `actions-errors.ts`.
 */
import { parseActionInput, vendorActionClient } from '../actions/guard.js';
import { CancelReasonSchema, IdSchema, ReasonSchema } from '../actions/schemas.js';
import {
  acceptVendorOrder,
  cancelVendorOrder,
  getVendorOrder,
  listVendorQueue,
  markVendorOrderHandoff,
  markVendorOrderPrepped,
  markVendorOrderReady,
  rejectVendorOrder,
  type ListVendorQueueResult,
  type TransitionResponse,
  type VendorOrderDetail,
} from '../api/vendor-orders.js';
import { NoDispensaryContextError } from './actions-errors.js';
import type { ApiClient } from '../api/client.js';

async function authedClient(): Promise<ApiClient> {
  return vendorActionClient({
    noContextError: () => new NoDispensaryContextError(),
  });
}

export async function fetchVendorOrderAction(orderId: string): Promise<VendorOrderDetail> {
  return getVendorOrder(await authedClient(), parseActionInput(IdSchema, orderId, 'orderId'));
}

/**
 * Polling fallback for Phase 14.4. The client `QueueBoard` calls this
 * on a fixed interval when the realtime socket has dropped to
 * `disconnected`/`error` past the grace window. The active queue is
 * the same default-status projection that the server-component page
 * loader seeds from on first paint.
 */
export async function listActiveVendorQueueAction(): Promise<ListVendorQueueResult> {
  return listVendorQueue(await authedClient());
}

export async function acceptVendorOrderAction(orderId: string): Promise<TransitionResponse> {
  return acceptVendorOrder(await authedClient(), parseActionInput(IdSchema, orderId, 'orderId'));
}

export async function rejectVendorOrderAction(
  orderId: string,
  reason: string,
): Promise<TransitionResponse> {
  return rejectVendorOrder(
    await authedClient(),
    parseActionInput(IdSchema, orderId, 'orderId'),
    parseActionInput(ReasonSchema, reason, 'reason'),
  );
}

export async function cancelVendorOrderAction(
  orderId: string,
  reason: string,
): Promise<TransitionResponse> {
  return cancelVendorOrder(
    await authedClient(),
    parseActionInput(IdSchema, orderId, 'orderId'),
    parseActionInput(CancelReasonSchema, reason, 'reason'),
  );
}

export async function markVendorOrderPreppedAction(orderId: string): Promise<TransitionResponse> {
  return markVendorOrderPrepped(
    await authedClient(),
    parseActionInput(IdSchema, orderId, 'orderId'),
  );
}

export async function markVendorOrderReadyAction(orderId: string): Promise<TransitionResponse> {
  return markVendorOrderReady(await authedClient(), parseActionInput(IdSchema, orderId, 'orderId'));
}

export async function markVendorOrderHandoffAction(orderId: string): Promise<TransitionResponse> {
  return markVendorOrderHandoff(
    await authedClient(),
    parseActionInput(IdSchema, orderId, 'orderId'),
  );
}
