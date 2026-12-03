/**
 * Unit tests for OrderDispatchQueueListener — the auto-dispatch bridge
 * that turns a vendor "ready" into a dispatchable `awaiting_driver` job.
 *
 * Pins: (1) it fires the system `DISPATCH_QUEUE` event exactly once, and
 * only when an order enters `ready_for_pickup`; (2) every other transition
 * is a no-op (so the follow-on `awaiting_driver` event it triggers does not
 * loop); (3) a benign `ORDER_INVALID_TRANSITION` (duplicate event / already
 * dispatched) is swallowed; (4) any other fault is swallowed too — the
 * EventEmitter2 caller must never see a rejection, since the triggering
 * transition has already committed.
 */
import { type OrdersRepository } from '@dankdash/db';
import { OrderError, SCHEDULED_DISPATCH_LEAD_MS } from '@dankdash/orders';
import { Logger } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ORDER_TRANSITIONED_EVENT, OrderTransitionedEvent } from './order-transition.events.js';
import { OrderDispatchQueueListener } from './order-dispatch-queue.listener.js';
import type { OrderTransitionService } from './order-transition.service.js';

const ORDER_ID = '01935f3d-0000-7000-8000-0000000000aa';
const OCCURRED_AT = new Date('2026-05-19T16:59:30.000Z');

function buildEvent(overrides: Partial<OrderTransitionedEvent> = {}): OrderTransitionedEvent {
  return new OrderTransitionedEvent({
    eventId: '01935f3d-0000-7000-8000-00000000e001',
    orderId: ORDER_ID,
    fromStatus: 'prepping',
    toStatus: 'ready_for_pickup',
    event: 'VENDOR_READY',
    actor: { role: 'vendor', dispensaryId: '01935f3d-0000-7000-8000-000000000010' },
    occurredAt: OCCURRED_AT,
    ...overrides,
  });
}

interface Harness {
  readonly listener: OrderDispatchQueueListener;
  readonly transition: ReturnType<typeof vi.fn>;
  readonly findById: ReturnType<typeof vi.fn>;
}

/**
 * `scheduledFor` defaults to `null` (an ASAP order) so the existing
 * auto-dispatch assertions hold unchanged; individual tests override it to
 * exercise the scheduled-order defer gate.
 */
function buildHarness(scheduledFor: Date | null = null): Harness {
  const transition = vi.fn().mockResolvedValue({
    orderId: ORDER_ID,
    fromStatus: 'ready_for_pickup',
    toStatus: 'awaiting_driver',
  });
  const transitions = { transition } as unknown as OrderTransitionService;
  // The listener only reads `order.scheduledFor`; a minimal stub row keeps the
  // fixture honest without reconstructing the full 40-column Order.
  const findById = vi.fn().mockResolvedValue({ id: ORDER_ID, scheduledFor });
  const orders = { findById } as unknown as OrdersRepository;
  const listener = new OrderDispatchQueueListener({ transitions, orders });
  return { listener, transition, findById };
}

describe('OrderDispatchQueueListener', () => {
  let h: Harness;
  beforeEach(() => {
    h = buildHarness();
  });

  it('subscribes its handler to ORDER_TRANSITIONED_EVENT', () => {
    const handler = OrderDispatchQueueListener.prototype.onOrderTransitioned;
    const meta = Reflect.getMetadata('EVENT_LISTENER_METADATA', handler) as
      | ReadonlyArray<{ event: unknown }>
      | undefined;
    expect(meta).toBeDefined();
    expect(meta?.[0]?.event).toBe(ORDER_TRANSITIONED_EVENT);
    expect(ORDER_TRANSITIONED_EVENT).toBe('order.transitioned');
  });

  it('fires DISPATCH_QUEUE as the system actor when an order reaches ready_for_pickup', async () => {
    await h.listener.onOrderTransitioned(buildEvent());

    expect(h.transition).toHaveBeenCalledOnce();
    expect(h.transition).toHaveBeenCalledWith({
      orderId: ORDER_ID,
      event: 'DISPATCH_QUEUE',
      actor: { role: 'system' },
      reason: 'auto-dispatch on ready_for_pickup',
    });
  });

  it('parks a scheduled order that is not yet due (no DISPATCH_QUEUE)', async () => {
    // Far-future slot: release instant (scheduled_for − lead) is well ahead of
    // now, so the listener must leave the order in `ready_for_pickup`.
    const scheduledFor = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const parked = buildHarness(scheduledFor);

    await parked.listener.onOrderTransitioned(buildEvent());

    expect(parked.findById).toHaveBeenCalledWith(ORDER_ID);
    expect(parked.transition).not.toHaveBeenCalled();
  });

  it('dispatches a scheduled order once within the release lead window', async () => {
    // Slot half a lead-window out: release instant is already in the past, so
    // the order is due and must auto-dispatch exactly like an ASAP order.
    const scheduledFor = new Date(Date.now() + SCHEDULED_DISPATCH_LEAD_MS / 2);
    const due = buildHarness(scheduledFor);

    await due.listener.onOrderTransitioned(buildEvent());

    expect(due.transition).toHaveBeenCalledOnce();
    expect(due.transition).toHaveBeenCalledWith({
      orderId: ORDER_ID,
      event: 'DISPATCH_QUEUE',
      actor: { role: 'system' },
      reason: 'auto-dispatch on ready_for_pickup',
    });
  });

  it('is a no-op for the awaiting_driver transition it triggers (no loop)', async () => {
    await h.listener.onOrderTransitioned(
      buildEvent({
        fromStatus: 'ready_for_pickup',
        toStatus: 'awaiting_driver',
        event: 'DISPATCH_QUEUE',
        actor: { role: 'system' },
      }),
    );

    expect(h.transition).not.toHaveBeenCalled();
  });

  it('is a no-op for unrelated transitions', async () => {
    await h.listener.onOrderTransitioned(
      buildEvent({ fromStatus: 'placed', toStatus: 'accepted', event: 'VENDOR_ACCEPT' }),
    );

    expect(h.transition).not.toHaveBeenCalled();
  });

  it('swallows ORDER_INVALID_TRANSITION (duplicate event / already dispatched)', async () => {
    h.transition.mockRejectedValueOnce(
      OrderError.invalidTransition('awaiting_driver', 'DISPATCH_QUEUE'),
    );

    await expect(h.listener.onOrderTransitioned(buildEvent())).resolves.toBeUndefined();
    expect(h.transition).toHaveBeenCalledOnce();
  });

  it('treats ORDER_TERMINAL_STATE (redelivered ready event after a cancel) as benign: debug, not error', async () => {
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const debugSpy = vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    try {
      h.transition.mockRejectedValueOnce(OrderError.terminalState('canceled', 'DISPATCH_QUEUE'));

      await expect(h.listener.onOrderTransitioned(buildEvent())).resolves.toBeUndefined();

      expect(errorSpy).not.toHaveBeenCalled();
      expect(debugSpy).toHaveBeenCalledWith(
        expect.stringContaining(`auto-dispatch skipped for order ${ORDER_ID}`),
      );
    } finally {
      errorSpy.mockRestore();
      debugSpy.mockRestore();
    }
  });

  it('logs a genuine fault at error level', async () => {
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      h.transition.mockRejectedValueOnce(new TypeError('db pool exhausted'));

      await expect(h.listener.onOrderTransitioned(buildEvent())).resolves.toBeUndefined();

      expect(errorSpy).toHaveBeenCalledOnce();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('swallows any other transition fault (transition is already durable)', async () => {
    h.transition.mockRejectedValueOnce(new Error('db pool exhausted'));

    await expect(h.listener.onOrderTransitioned(buildEvent())).resolves.toBeUndefined();
  });
});
