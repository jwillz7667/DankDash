/**
 * Order transition outbox (audit M-14) end to end against real Postgres.
 *
 *   - An API transition through `OrderTransitionService` writes its outbox
 *     row in the transition tx, emits inline, and stamps it dispatched.
 *   - A worker-originated transition (straight through the repository, as
 *     the dispatch / scheduled-release / geofence workers do) produces an
 *     outbox row that the API drain turns into an `OrderTransitionedEvent`
 *     carrying the `order_events` id, then stamps dispatched. A second
 *     drain pass emits nothing.
 *   - Crash recovery: an API transition that committed (`callerEmits`) but
 *     never emitted or stamped (process died after commit) is held back
 *     for the grace period, then drained exactly once with its original
 *     eventId and actor, vendor dispensaryId included.
 */
import { OUTBOX_CALLER_EMIT_GRACE_MS, OrdersRepository, stableUuid } from '@dankdash/db';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrderTransitionOutboxDrainer } from '../../../src/modules/orders/order-transition-outbox.drainer.js';
import {
  ORDER_TRANSITIONED_EVENT,
  type OrderTransitionedEvent,
} from '../../../src/modules/orders/order-transition.events.js';
import { OrderTransitionService } from '../../../src/modules/orders/order-transition.service.js';
import { buildTestApp } from '../../helpers/build-app.js';
import { SEED_IDS, getPool, seedFixtures } from '../setup.js';

interface OutboxRow {
  readonly id: string;
  readonly to_status: string;
  readonly dispatched_at: string | null;
}

async function seedOrder(shortCode: string, status: string): Promise<string> {
  const pool = getPool();
  const orderId = stableUuid('order', `outbox-${shortCode}`);
  const [address] = await pool.sql.unsafe<{ id: string }[]>(
    `SELECT id FROM user_addresses WHERE user_id = $1 LIMIT 1`,
    [SEED_IDS.user.customer1],
  );
  await pool.sql.unsafe(
    `INSERT INTO orders (id, short_code, user_id, dispensary_id, delivery_address_id, status,
                         subtotal_cents, cannabis_tax_cents, sales_tax_cents,
                         delivery_fee_cents, driver_tip_cents, total_cents,
                         compliance_check_payload, delivery_address_snapshot)
     VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::uuid, $6,
             1000, 100, 87, 599, 0, 1786, '{}'::jsonb, '{}'::jsonb)`,
    [orderId, shortCode, SEED_IDS.user.customer1, SEED_IDS.dispensary.mpls, address!.id, status],
  );
  return orderId;
}

async function outboxFor(orderId: string): Promise<readonly OutboxRow[]> {
  return getPool().sql.unsafe<OutboxRow[]>(
    `SELECT id, to_status, dispatched_at FROM order_transition_outbox
     WHERE order_id = $1::uuid ORDER BY occurred_at`,
    [orderId],
  );
}

describe('order transition outbox (M-14)', () => {
  let app: NestFastifyApplication;
  let drainer: OrderTransitionOutboxDrainer;
  const received: OrderTransitionedEvent[] = [];

  beforeAll(async () => {
    app = await buildTestApp();
    drainer = app.get(OrderTransitionOutboxDrainer);
    // Stop the background interval; the test drives passes explicitly.
    await drainer.onApplicationShutdown();
    app.get(EventEmitter2).on(ORDER_TRANSITIONED_EVENT, (event: OrderTransitionedEvent) => {
      received.push(event);
    });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await seedFixtures();
    received.length = 0;
  });

  it('an API transition emits inline with its eventId and stamps the outbox row dispatched', async () => {
    const orderId = await seedOrder('OBX001', 'placed');

    await app.get(OrderTransitionService).transition({
      orderId,
      event: 'VENDOR_ACCEPT',
      actor: { role: 'vendor', dispensaryId: SEED_IDS.dispensary.mpls },
    });

    await vi.waitFor(async () => {
      const rows = await outboxFor(orderId);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.dispatched_at).not.toBeNull();
    });
    const [row] = await outboxFor(orderId);
    const mine = received.filter((e) => e.orderId === orderId);
    expect(mine.map((e) => e.eventId)).toEqual([row!.id]);

    // Nothing left for the drain.
    const summary = await drainer.drainOnce();
    expect(received.filter((e) => e.orderId === orderId)).toHaveLength(1);
    expect(summary.claimed).toBe(0);
  });

  it('recovers an API transition whose inline emit never happened, once, after the grace', async () => {
    const orderId = await seedOrder('OBX003', 'placed');
    const service = app.get(OrderTransitionService);

    // The composer path commits the transition but the process "dies"
    // before `emitDeferred`: no inline emit, no dispatched stamp.
    const { deferredEvent } = await getPool().db.transaction((tx) =>
      service.transitionWithinTx(
        {
          orderId,
          event: 'VENDOR_ACCEPT',
          actor: { role: 'vendor', dispensaryId: SEED_IDS.dispensary.mpls },
          reason: 'accepted by store',
        },
        tx,
      ),
    );
    const [row] = await outboxFor(orderId);
    expect(row!.id).toBe(deferredEvent.eventId);
    expect(row!.dispatched_at).toBeNull();
    expect(received.filter((e) => e.orderId === orderId)).toHaveLength(0);

    const committedAt = deferredEvent.occurredAt.getTime();
    let nowMs = committedAt + OUTBOX_CALLER_EMIT_GRACE_MS - 1_000;
    const recovery = new OrderTransitionOutboxDrainer({
      orders: new OrdersRepository(getPool().db),
      events: app.get(EventEmitter2),
      now: () => new Date(nowMs),
    });

    // Inside the grace window the drain leaves it to the (dead) caller.
    await recovery.drainOnce();
    expect(received.filter((e) => e.orderId === orderId)).toHaveLength(0);

    // Past the grace window the drain recovers it.
    nowMs = committedAt + OUTBOX_CALLER_EMIT_GRACE_MS + 1_000;
    await recovery.drainOnce();
    const mine = received.filter((e) => e.orderId === orderId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      eventId: deferredEvent.eventId,
      fromStatus: 'placed',
      toStatus: 'accepted',
      event: 'VENDOR_ACCEPT',
      actor: { role: 'vendor', dispensaryId: SEED_IDS.dispensary.mpls },
      reason: 'accepted by store',
    });
    expect(mine[0]!.occurredAt.getTime()).toBe(committedAt);
    const [after] = await outboxFor(orderId);
    expect(after!.dispatched_at).not.toBeNull();

    // A later pass, even far in the future, emits nothing more.
    nowMs += 10 * 60_000;
    await recovery.drainOnce();
    expect(received.filter((e) => e.orderId === orderId)).toHaveLength(1);
  });

  it('a worker-originated transition reaches listeners through the drain, exactly once', async () => {
    const orderId = await seedOrder('OBX002', 'awaiting_driver');
    const orders = new OrdersRepository(getPool().db);

    // What the dispatch worker does: a system transition with no bus.
    const applied = await orders.applyTransitionDetailed(orderId, () => ({
      toStatus: 'dispatch_failed',
      eventType: 'DISPATCH_FAILED',
      actorRole: 'system',
      reason: 'dispatch failed: budget_exhausted',
    }));
    expect(received.filter((e) => e.orderId === orderId)).toHaveLength(0);

    const first = await drainer.drainOnce();
    expect(first.emitted).toBeGreaterThanOrEqual(1);
    const mine = received.filter((e) => e.orderId === orderId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      eventId: applied.eventId,
      fromStatus: 'awaiting_driver',
      toStatus: 'dispatch_failed',
      event: 'DISPATCH_FAILED',
      actor: { role: 'system' },
      reason: 'dispatch failed: budget_exhausted',
    });
    const [row] = await outboxFor(orderId);
    expect(row!.dispatched_at).not.toBeNull();

    await drainer.drainOnce();
    expect(received.filter((e) => e.orderId === orderId)).toHaveLength(1);
  });
});
