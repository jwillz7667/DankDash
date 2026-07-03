/**
 * Kanban column configuration for the vendor order queue.
 *
 * Phase 14 surfaces four columns — New / Prepping / Ready / Out for
 * Delivery — covering every state the dispensary actively works on.
 * Anything outside (pre-payment, terminal, driver-side once handed
 * off) belongs on the order detail timeline, not in the queue.
 *
 * Column → underlying status mapping:
 *
 *   - New                — `placed` (cart cleared compliance, payment
 *                          captured, awaiting the dispensary's accept).
 *   - Prepping           — `accepted` (just accepted, batch not yet
 *                          assembled) and `prepping` (budtender picking
 *                          and bagging).
 *   - Ready              — `ready_for_pickup` (sealed bag tagged) and
 *                          `awaiting_driver` (dispatch open, the offer is
 *                          live on the dasher map but NO driver has
 *                          accepted yet — "finding a driver", not en
 *                          route).
 *   - Out for Delivery   — `driver_assigned` and `en_route_pickup`: a
 *                          driver has accepted and is heading to the
 *                          store. The order stays on the dispensary board
 *                          until handoff so they can see who's coming.
 *
 * `bucketByColumn` is the single chokepoint that maps the wire-shape
 * list of orders into the rendered columns — UI components consume its
 * output and never touch `OrderStatus` directly, so a column change is
 * a one-file edit.
 */
import type { BadgeTone } from '../../components/ui/badge.js';
import type { OrderStatus, VendorQueueOrderSummary } from '../api/vendor-orders.js';

export type QueueColumnKey = 'new' | 'prepping' | 'ready' | 'out_for_delivery';

export interface QueueColumnConfig {
  readonly key: QueueColumnKey;
  readonly label: string;
  readonly helper: string;
  readonly tone: BadgeTone;
  readonly statuses: readonly OrderStatus[];
}

export const QUEUE_COLUMNS: readonly QueueColumnConfig[] = [
  {
    key: 'new',
    label: 'New',
    helper: 'Awaiting acceptance',
    tone: 'info',
    statuses: ['placed'],
  },
  {
    key: 'prepping',
    label: 'Prepping',
    helper: 'Picking and bagging',
    tone: 'accent',
    statuses: ['accepted', 'prepping'],
  },
  {
    key: 'ready',
    label: 'Ready · Finding a driver',
    helper: 'Tagged; dispatch open',
    tone: 'warning',
    statuses: ['ready_for_pickup', 'awaiting_driver'],
  },
  {
    key: 'out_for_delivery',
    label: 'Out for Delivery',
    helper: 'Driver en route',
    tone: 'success',
    statuses: ['driver_assigned', 'en_route_pickup'],
  },
] as const;

/**
 * Reverse index — `status → column key`. Pre-computed at module load
 * so per-order lookup is O(1) regardless of column count. Statuses not
 * in any column return undefined (e.g. `delivered`, `canceled`) — the
 * board drops them rather than miscategorize.
 */
const STATUS_TO_COLUMN: ReadonlyMap<OrderStatus, QueueColumnKey> = (() => {
  const m = new Map<OrderStatus, QueueColumnKey>();
  for (const column of QUEUE_COLUMNS) {
    for (const status of column.statuses) {
      m.set(status, column.key);
    }
  }
  return m;
})();

export function columnKeyForStatus(status: OrderStatus): QueueColumnKey | undefined {
  return STATUS_TO_COLUMN.get(status);
}

export type BucketedQueue = Readonly<Record<QueueColumnKey, readonly VendorQueueOrderSummary[]>>;

/**
 * ASAP orders (`scheduledFor == null`) rank ahead of future-dated
 * ("scheduled") orders — the dispensary works the immediate queue first
 * and stages scheduled deliveries. A `null` scheduledFor is the common
 * case, so it sorts first.
 */
function scheduledRank(order: VendorQueueOrderSummary): 0 | 1 {
  return order.scheduledFor === null ? 0 : 1;
}

/**
 * Group a flat order list by column. Within a column, ASAP orders sort
 * ahead of scheduled ones; the API-side ordering (oldest
 * `statusChangedAt` first, so the most-aged work floats to the top) is
 * otherwise preserved — the sort is stable, so equal-rank orders keep
 * their incoming relative order.
 *
 * Pure: no side effects, deterministic for a given input. Memoizing
 * is the caller's job — React's `useMemo` is the natural fit on the
 * client; on the server we recompute per render.
 */
export function bucketByColumn(orders: readonly VendorQueueOrderSummary[]): BucketedQueue {
  const buckets: Record<QueueColumnKey, VendorQueueOrderSummary[]> = {
    new: [],
    prepping: [],
    ready: [],
    out_for_delivery: [],
  };
  for (const order of orders) {
    const key = columnKeyForStatus(order.status);
    if (key === undefined) continue;
    buckets[key].push(order);
  }
  for (const column of Object.values(buckets)) {
    column.sort((a, b) => scheduledRank(a) - scheduledRank(b));
  }
  return buckets;
}
