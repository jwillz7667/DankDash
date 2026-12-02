import { type OrdersRepository, type OrderTransitionOutboxRow } from '@dankdash/db';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2, EventEmitterModule, OnEvent } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OUTBOX_PURGE_BATCH_SIZE,
  OUTBOX_PURGE_INTERVAL_MS,
  OUTBOX_RETENTION_MS,
  OrderTransitionOutboxDrainer,
  toEvent,
} from './order-transition-outbox.drainer.js';
import {
  ORDER_TRANSITIONED_EVENT,
  type OrderTransitionedEvent,
} from './order-transition.events.js';

const NOW = new Date('2026-12-02T18:00:00.000Z');
const ORDER_ID = '01935f3d-0000-7000-8000-000000001001';
const DRIVER_USER_ID = '01935f3d-0000-7000-8000-000000000002';

function row(overrides: Partial<OrderTransitionOutboxRow> = {}): OrderTransitionOutboxRow {
  return {
    id: '01935f3d-0000-7000-8000-00000000e001',
    orderId: ORDER_ID,
    eventType: 'DRIVER_ARRIVED',
    fromStatus: 'en_route_dropoff',
    toStatus: 'arrived_at_dropoff',
    actorUserId: DRIVER_USER_ID,
    actorRole: 'driver',
    actorDispensaryId: null,
    reason: null,
    occurredAt: new Date(NOW.getTime() - 1_000),
    createdAt: new Date(NOW.getTime() - 1_000),
    nextAttemptAt: new Date(NOW.getTime() - 1_000),
    attempts: 1,
    lastError: null,
    dispatchedAt: null,
    ...overrides,
  };
}

class FakeOutboxRepo {
  public claimCalls = 0;
  public readonly dispatched: string[] = [];
  public readonly failures: { id: string; error: string }[] = [];
  public readonly purges: { before: Date; limit: number }[] = [];
  public purgeResults: number[] = [];
  constructor(public pending: OrderTransitionOutboxRow[]) {}

  claimUndispatchedTransitions(): Promise<readonly OrderTransitionOutboxRow[]> {
    this.claimCalls += 1;
    const batch = this.pending;
    this.pending = [];
    return Promise.resolve(batch);
  }

  markTransitionDispatched(id: string): Promise<boolean> {
    this.dispatched.push(id);
    return Promise.resolve(true);
  }

  recordTransitionDispatchFailure(id: string, error: string): Promise<void> {
    this.failures.push({ id, error });
    return Promise.resolve();
  }

  purgeDispatchedTransitions(before: Date, limit: number): Promise<number> {
    this.purges.push({ before, limit });
    return Promise.resolve(this.purgeResults.shift() ?? 0);
  }
}

function makeDrainer(repo: FakeOutboxRepo, events = new EventEmitter2()) {
  const received: OrderTransitionedEvent[] = [];
  events.on(ORDER_TRANSITIONED_EVENT, (e: OrderTransitionedEvent) => {
    received.push(e);
  });
  const drainer = new OrderTransitionOutboxDrainer({
    orders: repo as unknown as OrdersRepository,
    events,
    now: () => NOW,
  });
  return { drainer, received, events };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('OrderTransitionOutboxDrainer', () => {
  it('emits a worker-originated transition with its eventId and marks it dispatched', async () => {
    const repo = new FakeOutboxRepo([row()]);
    const { drainer, received } = makeDrainer(repo);

    const summary = await drainer.drainOnce();

    expect(summary).toEqual({ claimed: 1, emitted: 1, failed: 0, discarded: 0 });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      eventId: row().id,
      orderId: ORDER_ID,
      fromStatus: 'en_route_dropoff',
      toStatus: 'arrived_at_dropoff',
      event: 'DRIVER_ARRIVED',
      actor: { role: 'driver', userId: DRIVER_USER_ID },
    });
    expect(repo.dispatched).toEqual([row().id]);
  });

  it('records the error and leaves the row undispatched (lease retry) when emit rejects', async () => {
    const repo = new FakeOutboxRepo([row({ attempts: 3 })]);
    const events = new EventEmitter2();
    events.on(ORDER_TRANSITIONED_EVENT, () => Promise.reject(new TypeError('listener down')));
    const { drainer } = makeDrainer(repo, events);

    const summary = await drainer.drainOnce();

    expect(summary.failed).toBe(1);
    expect(repo.dispatched).toEqual([]);
    expect(repo.failures).toEqual([{ id: row().id, error: 'listener down' }]);
  });

  it('discards (stamps) a row whose event type is not an order-machine event', async () => {
    const repo = new FakeOutboxRepo([row({ eventType: 'order_placed' })]);
    const { drainer, received } = makeDrainer(repo);

    const summary = await drainer.drainOnce();

    expect(summary.discarded).toBe(1);
    expect(received).toHaveLength(0);
    expect(repo.dispatched).toEqual([row().id]);
  });

  it('never overlaps passes: a tick during a running drain is skipped', async () => {
    const repo = new FakeOutboxRepo([row()]);
    const events = new EventEmitter2();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    events.on(ORDER_TRANSITIONED_EVENT, () => gate);
    const { drainer } = makeDrainer(repo, events);

    drainer.tick();
    drainer.tick();
    await vi.waitFor(() => {
      expect(repo.claimCalls).toBe(1);
    });
    release();
    await drainer.onApplicationShutdown();
    expect(repo.claimCalls).toBe(1);
    expect(repo.dispatched).toEqual([row().id]);
  });

  it('runs on an interval after bootstrap and stops on shutdown', async () => {
    vi.useFakeTimers();
    const repo = new FakeOutboxRepo([]);
    const drainer = new OrderTransitionOutboxDrainer({
      orders: repo as unknown as OrdersRepository,
      events: new EventEmitter2(),
      intervalMs: 1_000,
      now: () => NOW,
    });

    drainer.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(repo.claimCalls).toBe(3);
    await drainer.onApplicationShutdown();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(repo.claimCalls).toBe(3);
  });
});

describe('toEvent', () => {
  it('maps the vendor actor dispensary and the reason', () => {
    const event = toEvent(
      row({
        eventType: 'VENDOR_REJECT',
        actorRole: 'vendor',
        actorDispensaryId: '01935f3d-0000-7000-8000-000000000010',
        reason: 'out of stock',
        fromStatus: 'placed',
        toStatus: 'rejected',
      }),
    );
    expect(event?.actor).toEqual({
      role: 'vendor',
      userId: DRIVER_USER_ID,
      dispensaryId: '01935f3d-0000-7000-8000-000000000010',
    });
    expect(event?.reason).toBe('out of stock');
  });

  it('defaults a missing actor role to system and rejects unknown roles', () => {
    expect(toEvent(row({ actorRole: null, actorUserId: null }))?.actor).toEqual({
      role: 'system',
    });
    expect(toEvent(row({ actorRole: 'superuser' }))).toBeNull();
  });
});

describe('OrderTransitionOutboxDrainer retention', () => {
  it('purges dispatched rows older than the retention window, then waits an interval', async () => {
    let nowMs = NOW.getTime();
    const repo = new FakeOutboxRepo([]);
    const drainer = new OrderTransitionOutboxDrainer({
      orders: repo as unknown as OrdersRepository,
      events: new EventEmitter2(),
      now: () => new Date(nowMs),
    });
    repo.purgeResults = [OUTBOX_PURGE_BATCH_SIZE, 12];

    expect(await drainer.purgeIfDue()).toBe(OUTBOX_PURGE_BATCH_SIZE + 12);
    expect(repo.purges).toEqual([
      { before: new Date(NOW.getTime() - OUTBOX_RETENTION_MS), limit: OUTBOX_PURGE_BATCH_SIZE },
      { before: new Date(NOW.getTime() - OUTBOX_RETENTION_MS), limit: OUTBOX_PURGE_BATCH_SIZE },
    ]);

    nowMs += OUTBOX_PURGE_INTERVAL_MS - 1;
    expect(await drainer.purgeIfDue()).toBeNull();
    expect(repo.purges).toHaveLength(2);

    nowMs += 1;
    expect(await drainer.purgeIfDue()).toBe(0);
    expect(repo.purges).toHaveLength(3);
  });

  it('a scheduled tick drains and then purges; a purge failure does not fail the drain', async () => {
    const repo = new FakeOutboxRepo([row()]);
    repo.purgeDispatchedTransitions = (): Promise<number> =>
      Promise.reject(new TypeError('statement timeout'));
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { drainer } = makeDrainer(repo);

    drainer.tick();
    await drainer.onApplicationShutdown();

    expect(repo.dispatched).toEqual([row().id]);
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('order transition outbox purge failed: statement timeout'),
    );
    errors.mockRestore();
  });
});

/**
 * Real Nest listeners, registered the way production registers them.
 * Pins the documented delivery guarantee: the outbox delivers onto the
 * bus; it does not retry a listener that suppresses its own errors.
 */
@Injectable()
class SuppressingListener {
  public calls = 0;
  @OnEvent(ORDER_TRANSITIONED_EVENT, { suppressErrors: true })
  onTransitioned(): Promise<void> {
    this.calls += 1;
    return Promise.reject(new TypeError('redis down'));
  }
}

@Injectable()
class RethrowingListener {
  public calls = 0;
  // Nest defaults `suppressErrors` to true; only an explicit false rethrows.
  @OnEvent(ORDER_TRANSITIONED_EVENT, { suppressErrors: false })
  onTransitioned(): Promise<void> {
    this.calls += 1;
    return Promise.reject(new TypeError('provider 503'));
  }
}

async function nestBus<T>(listener: new () => T): Promise<{
  events: EventEmitter2;
  instance: T;
  close: () => Promise<void>;
}> {
  const moduleRef = await Test.createTestingModule({
    imports: [EventEmitterModule.forRoot()],
    providers: [listener],
  }).compile();
  // `init()` runs the lifecycle hooks, which is when EventEmitterModule
  // binds the `@OnEvent` handlers to the emitter.
  await moduleRef.init();
  return {
    events: moduleRef.get(EventEmitter2),
    instance: moduleRef.get(listener),
    close: () => moduleRef.close(),
  };
}

describe('OrderTransitionOutboxDrainer with real Nest listeners', () => {
  it('stamps a row dispatched even when a suppressErrors listener fails (bus-only delivery)', async () => {
    const bus = await nestBus(SuppressingListener);
    try {
      const repo = new FakeOutboxRepo([row()]);
      const drainer = new OrderTransitionOutboxDrainer({
        orders: repo as unknown as OrdersRepository,
        events: bus.events,
        now: () => NOW,
      });

      const summary = await drainer.drainOnce();

      expect(bus.instance.calls).toBe(1);
      expect(summary).toEqual({ claimed: 1, emitted: 1, failed: 0, discarded: 0 });
      expect(repo.dispatched).toEqual([row().id]);
      expect(repo.failures).toEqual([]);
    } finally {
      await bus.close();
    }
  });

  it('leaves the row for lease retry when a listener rethrows', async () => {
    const bus = await nestBus(RethrowingListener);
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const repo = new FakeOutboxRepo([row()]);
      const drainer = new OrderTransitionOutboxDrainer({
        orders: repo as unknown as OrdersRepository,
        events: bus.events,
        now: () => NOW,
      });

      const summary = await drainer.drainOnce();

      expect(bus.instance.calls).toBe(1);
      expect(summary.failed).toBe(1);
      expect(repo.dispatched).toEqual([]);
      expect(repo.failures).toEqual([{ id: row().id, error: 'provider 503' }]);
    } finally {
      errors.mockRestore();
      await bus.close();
    }
  });
});
