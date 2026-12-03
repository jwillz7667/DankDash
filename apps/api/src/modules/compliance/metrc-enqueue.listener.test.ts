/**
 * Unit tests for `MetrcEnqueueListener`.
 *
 * The listener is the only writer of `metric_transactions` rows in the
 * `pending` state, so its behaviour around the order state machine is
 * load-bearing for Metrc compliance:
 *   - filters down to `toStatus === 'delivered'` only
 *   - obeys `ENABLE_METRC` so dev environments don't backlog
 *   - is idempotent under duplicate `OrderTransitionedEvent`: it enqueues
 *     through `createIfAbsent` (ON CONFLICT DO NOTHING), the same path as
 *     the workers' nightly backfill
 *   - swallows every other DB/repo error so a listener fault never
 *     bubbles back to the HTTP response that emitted the event
 *   - still inserts (and warns) on an empty `packageTags` array, so the
 *     row surfaces in the admin failed-list rather than silently dying
 *
 * The rig uses hand-rolled fakes for both repositories rather than a
 * Drizzle stub — the listener only needs `listForOrder` and `createIfAbsent`,
 * and the tests should fail when the listener's contract with the repo
 * changes, not when an unrelated query shape moves.
 */
import {
  type MetrcCreateIfAbsentResult,
  type MetrcTransaction,
  type MetrcTransactionsRepository,
  type NewMetrcTransaction,
  type OrderItem,
  type OrderItemsRepository,
} from '@dankdash/db';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ORDER_TRANSITIONED_EVENT,
  OrderTransitionedEvent,
} from '../orders/order-transition.events.js';
import { type OrderTransitionActor } from '../orders/order-transition.service.js';
import { MetrcEnqueueListener } from './metrc-enqueue.listener.js';

const ORDER_ID = '01935f3d-0000-7000-8000-000000001001';
const DRIVER_USER_ID = '01935f3d-0000-7000-8000-000000000002';
const LISTING_ID = '01935f3d-0000-7000-8000-000000000050';
const TX_ID = '01935f3d-0000-7000-8000-000000002001';
const PINNED_NOW = new Date('2026-05-19T17:00:00.000Z');

const DRIVER_ACTOR: OrderTransitionActor = { role: 'driver', userId: DRIVER_USER_ID };

function makeOrderItem(overrides: Partial<OrderItem> = {}): OrderItem {
  return {
    id: '01935f3d-0000-7000-8000-000000000100',
    orderId: ORDER_ID,
    listingId: LISTING_ID,
    productSnapshot: { name: 'Test Product' },
    metrcPackageTag: '1A4FF0100000000000000001',
    quantity: 1,
    unitPriceCents: 2500,
    lineSubtotalCents: 2500,
    thcMgTotal: '100.000',
    cbdMgTotal: '0.000',
    weightGramsTotal: '3.500',
    cannabisTaxCents: 250,
    salesTaxCents: 175,
    createdAt: PINNED_NOW,
    ...overrides,
  };
}

function makeMetricRow(overrides: Partial<MetrcTransaction> = {}): MetrcTransaction {
  return {
    id: TX_ID,
    orderId: ORDER_ID,
    packageTags: ['1A4FF0100000000000000001'],
    status: 'pending',
    retryCount: 0,
    nextRetryAt: PINNED_NOW,
    reportedAt: null,
    metrcReceiptId: null,
    responsePayload: null,
    failureReason: null,
    leaseToken: null,
    outcomeUnknownSince: null,
    escalatedAt: null,
    escalationAttempts: 0,
    escalationNextAttemptAt: null,
    createdAt: PINNED_NOW,
    updatedAt: PINNED_NOW,
    ...overrides,
  };
}

function makeTransitionedEvent(
  overrides: Partial<OrderTransitionedEvent> = {},
): OrderTransitionedEvent {
  return new OrderTransitionedEvent({
    eventId: '01935f3d-0000-7000-8000-00000000e001',
    orderId: ORDER_ID,
    fromStatus: 'arrived_at_dropoff',
    toStatus: 'delivered',
    event: 'DRIVER_DELIVERED',
    actor: DRIVER_ACTOR,
    occurredAt: PINNED_NOW,
    ...overrides,
  });
}

class FakeOrderItems {
  public readonly listForOrder = vi.fn<(orderId: string) => Promise<readonly OrderItem[]>>();
}

class FakeMetric {
  public readonly createIfAbsent =
    vi.fn<
      (
        input: Omit<NewMetrcTransaction, 'id'> & { readonly id?: string },
      ) => Promise<MetrcCreateIfAbsentResult>
    >();
}

function created(row: MetrcTransaction): MetrcCreateIfAbsentResult {
  return { row, created: true };
}

function newListener({
  orderItems,
  metric,
  enabled = true,
}: {
  orderItems: FakeOrderItems;
  metric: FakeMetric;
  enabled?: boolean;
}): MetrcEnqueueListener {
  return new MetrcEnqueueListener({
    orderItems: orderItems as unknown as OrderItemsRepository,
    metric: metric as unknown as MetrcTransactionsRepository,
    enabled,
  });
}

describe('MetrcEnqueueListener', () => {
  let orderItems: FakeOrderItems;
  let metric: FakeMetric;

  beforeEach(() => {
    orderItems = new FakeOrderItems();
    metric = new FakeMetric();
  });

  it('subscribes its handler to ORDER_TRANSITIONED_EVENT', () => {
    // EventEmitter2's `@OnEvent` decorator stamps metadata directly on
    // the method function (extendArrayMetadata against `descriptor.value`).
    // We read from the function rather than booting Nest so a rename of
    // the event constant fails this test, not a runtime regression in
    // integration.
    // Reads reflect metadata off the function value itself, never
    // invokes it — `this` is irrelevant.
    const handler = MetrcEnqueueListener.prototype.onOrderTransitioned;
    const meta = Reflect.getMetadata('EVENT_LISTENER_METADATA', handler) as
      | ReadonlyArray<{ event: unknown }>
      | undefined;
    expect(meta).toBeDefined();
    expect(meta?.[0]?.event).toBe(ORDER_TRANSITIONED_EVENT);
    expect(ORDER_TRANSITIONED_EVENT).toBe('order.transitioned');
  });

  it('enqueues a pending metric_transactions row on order → delivered', async () => {
    orderItems.listForOrder.mockResolvedValueOnce([
      makeOrderItem({ metrcPackageTag: '1A4FF0100000000000000001' }),
      makeOrderItem({ metrcPackageTag: '1A4FF0100000000000000002' }),
    ]);
    metric.createIfAbsent.mockResolvedValueOnce(
      created(
        makeMetricRow({ packageTags: ['1A4FF0100000000000000001', '1A4FF0100000000000000002'] }),
      ),
    );
    const listener = newListener({ orderItems, metric });

    await listener.onOrderTransitioned(makeTransitionedEvent());

    expect(orderItems.listForOrder).toHaveBeenCalledOnce();
    expect(orderItems.listForOrder).toHaveBeenCalledWith(ORDER_ID);
    expect(metric.createIfAbsent).toHaveBeenCalledOnce();
    expect(metric.createIfAbsent).toHaveBeenCalledWith({
      orderId: ORDER_ID,
      packageTags: ['1A4FF0100000000000000001', '1A4FF0100000000000000002'],
      status: 'pending',
    });
  });

  it('ignores transitions that do not end in delivered', async () => {
    const listener = newListener({ orderItems, metric });
    const states = [
      { toStatus: 'accepted' as const, event: 'VENDOR_ACCEPT' as const },
      { toStatus: 'prepping' as const, event: 'VENDOR_PREPPING' as const },
      { toStatus: 'en_route_dropoff' as const, event: 'DRIVER_EN_ROUTE_DROPOFF' as const },
      { toStatus: 'canceled' as const, event: 'CUSTOMER_CANCEL' as const },
      { toStatus: 'rejected' as const, event: 'VENDOR_REJECT' as const },
    ];
    for (const { toStatus, event } of states) {
      await listener.onOrderTransitioned(
        makeTransitionedEvent({ toStatus, fromStatus: 'placed', event }),
      );
    }
    expect(orderItems.listForOrder).not.toHaveBeenCalled();
    expect(metric.createIfAbsent).not.toHaveBeenCalled();
  });

  it('skips enqueue when ENABLE_METRC is false', async () => {
    const listener = newListener({ orderItems, metric, enabled: false });

    await listener.onOrderTransitioned(makeTransitionedEvent());

    expect(orderItems.listForOrder).not.toHaveBeenCalled();
    expect(metric.createIfAbsent).not.toHaveBeenCalled();
  });

  it('filters null metrcPackageTags out of the inserted array', async () => {
    orderItems.listForOrder.mockResolvedValueOnce([
      makeOrderItem({ metrcPackageTag: '1A4FF0100000000000000001' }),
      makeOrderItem({ metrcPackageTag: null }),
      makeOrderItem({ metrcPackageTag: '1A4FF0100000000000000003' }),
    ]);
    metric.createIfAbsent.mockResolvedValueOnce(
      created(
        makeMetricRow({ packageTags: ['1A4FF0100000000000000001', '1A4FF0100000000000000003'] }),
      ),
    );
    const listener = newListener({ orderItems, metric });

    await listener.onOrderTransitioned(makeTransitionedEvent());

    expect(metric.createIfAbsent).toHaveBeenCalledOnce();
    expect(metric.createIfAbsent).toHaveBeenCalledWith({
      orderId: ORDER_ID,
      packageTags: ['1A4FF0100000000000000001', '1A4FF0100000000000000003'],
      status: 'pending',
    });
  });

  it('still inserts (with empty tags) when every order item has a null tag — worker surfaces it', async () => {
    // The decision recorded in the listener docstring: an untagged
    // order is a data-integrity bug; we'd rather create a row that
    // fails terminal in the worker than drop it silently in a log
    // line nobody is paged on.
    orderItems.listForOrder.mockResolvedValueOnce([
      makeOrderItem({ metrcPackageTag: null }),
      makeOrderItem({ metrcPackageTag: null }),
    ]);
    metric.createIfAbsent.mockResolvedValueOnce(created(makeMetricRow({ packageTags: [] })));
    const listener = newListener({ orderItems, metric });

    await listener.onOrderTransitioned(makeTransitionedEvent());

    expect(metric.createIfAbsent).toHaveBeenCalledOnce();
    expect(metric.createIfAbsent).toHaveBeenCalledWith({
      orderId: ORDER_ID,
      packageTags: [],
      status: 'pending',
    });
  });

  it('is idempotent under duplicate ORDER_TRANSITIONED_EVENT (createIfAbsent → no-op)', async () => {
    orderItems.listForOrder.mockResolvedValue([
      makeOrderItem({ metrcPackageTag: '1A4FF0100000000000000001' }),
    ]);
    metric.createIfAbsent.mockResolvedValueOnce({ row: makeMetricRow(), created: false });
    const listener = newListener({ orderItems, metric });

    await expect(listener.onOrderTransitioned(makeTransitionedEvent())).resolves.toBeUndefined();
    expect(metric.createIfAbsent).toHaveBeenCalledOnce();
  });

  it('swallows repository errors so the event-emit caller is unaffected', async () => {
    orderItems.listForOrder.mockResolvedValueOnce([
      makeOrderItem({ metrcPackageTag: '1A4FF0100000000000000001' }),
    ]);
    metric.createIfAbsent.mockRejectedValueOnce(new Error('connection terminated'));
    const listener = newListener({ orderItems, metric });

    await expect(listener.onOrderTransitioned(makeTransitionedEvent())).resolves.toBeUndefined();
  });

  it('swallows listForOrder errors too — the transition is durable, we just lose the enqueue', async () => {
    orderItems.listForOrder.mockRejectedValueOnce(
      new Error('table missing during botched migration'),
    );
    const listener = newListener({ orderItems, metric });

    await expect(listener.onOrderTransitioned(makeTransitionedEvent())).resolves.toBeUndefined();
    expect(metric.createIfAbsent).not.toHaveBeenCalled();
  });

  it('treats non-Error rejections sanely (string thrown, object thrown)', async () => {
    orderItems.listForOrder.mockResolvedValue([
      makeOrderItem({ metrcPackageTag: '1A4FF0100000000000000001' }),
    ]);
    // The branch in the listener that calls `String(err)` on a non-Error
    // is otherwise un-exercised; assert both legs don't crash.
    metric.createIfAbsent.mockRejectedValueOnce('raw string failure');
    const listener = newListener({ orderItems, metric });
    await expect(listener.onOrderTransitioned(makeTransitionedEvent())).resolves.toBeUndefined();

    metric.createIfAbsent.mockRejectedValueOnce({ unexpected: 'shape' });
    await expect(listener.onOrderTransitioned(makeTransitionedEvent())).resolves.toBeUndefined();
  });
});
