/**
 * Integration tests for the 2026-12-02 order-events remediation
 * (migration 0029):
 *
 *   - M-14: every `applyTransition` writes an `order_transition_outbox`
 *     row in the transition tx, keyed by the `order_events` id; the drain
 *     claim is lease-based and disjoint across concurrent claimers.
 *   - M-13: entering a stock-returning terminal state restores
 *     `quantity_available` per `order_items` line, once.
 *   - M-16: `listAsapReadyStale` finds ASAP orders stuck in ready_for_pickup.
 *   - M-28: `recordRating` is one-shot under concurrency.
 *   - L-19: at most one live (`offered`) dispatch offer per order.
 */
import { ConflictError, RepositoryError } from '@dankdash/types';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  DispatchOffersRepository,
  OrdersRepository,
  OUTBOX_CALLER_EMIT_GRACE_MS,
  isPgUniqueViolation,
  stableUuid,
  type OrderStatus,
} from '../../src/index.js';
import { getPool, seedDefault } from '../setup.js';

const ALICE = stableUuid('user', 'customer-1');
const MPLS = stableUuid('dispensary', 'mpls');
const ADDR_ALICE = stableUuid('address', 'addr-alice-home');

async function insertOrder(
  status: OrderStatus,
  extra: { readonly scheduledFor?: Date | null; readonly statusChangedAt?: Date } = {},
): Promise<string> {
  const pool = getPool();
  const shortCode = `E${Math.floor(Math.random() * 1_000_000_000)}`.slice(0, 7);
  const scheduledFor = extra.scheduledFor?.toISOString() ?? null;
  const statusChangedAt = (extra.statusChangedAt ?? new Date()).toISOString();
  const [row] = await pool.sql<{ id: string }[]>`
    INSERT INTO orders (
      short_code, user_id, dispensary_id, delivery_address_id,
      status, status_changed_at, subtotal_cents, cannabis_tax_cents, sales_tax_cents,
      delivery_fee_cents, total_cents,
      compliance_check_payload, delivery_address_snapshot, scheduled_for
    )
    VALUES (
      ${shortCode}, ${ALICE}, ${MPLS}, ${ADDR_ALICE},
      ${status}, ${statusChangedAt}::timestamptz, 1000, 100, 100, 0, 1200,
      '{}'::jsonb, '{}'::jsonb, ${scheduledFor}::timestamptz
    )
    RETURNING id
  `;
  if (row === undefined) throw new RepositoryError('seed: order INSERT returned no row');
  return row.id;
}

async function pickListings(n: number): Promise<{ id: string; qty: number }[]> {
  const pool = getPool();
  const rows = await pool.sql<{ id: string; quantity_available: number }[]>`
    SELECT id, quantity_available FROM dispensary_listings
    WHERE dispensary_id = ${MPLS}
    ORDER BY id
    LIMIT ${n}
  `;
  return rows.map((r) => ({ id: r.id, qty: r.quantity_available }));
}

async function qtyOf(listingId: string): Promise<number> {
  const pool = getPool();
  const [row] = await pool.sql<{ quantity_available: number }[]>`
    SELECT quantity_available FROM dispensary_listings WHERE id = ${listingId}
  `;
  if (row === undefined) throw new RepositoryError('listing vanished');
  return row.quantity_available;
}

async function addItem(orderId: string, listingId: string, quantity: number): Promise<void> {
  const pool = getPool();
  await pool.sql`
    INSERT INTO order_items (
      order_id, listing_id, product_snapshot, quantity, unit_price_cents,
      line_subtotal_cents, thc_mg_total, cannabis_tax_cents, sales_tax_cents
    ) VALUES (
      ${orderId}, ${listingId}, '{}'::jsonb, ${quantity}, 100,
      ${100 * quantity}, '0', 0, 0
    )
  `;
}

describe('order-events remediation (0029)', () => {
  beforeAll(async () => {
    await seedDefault();
  }, 60_000);

  describe('transition outbox (M-14)', () => {
    it('writes one outbox row per transition keyed by the order_events id, due now', async () => {
      const pool = getPool();
      const repo = new OrdersRepository(pool.db);
      const orderId = await insertOrder('awaiting_driver');

      const applied = await repo.applyTransitionDetailed(orderId, () => ({
        toStatus: 'dispatch_failed',
        eventType: 'DISPATCH_FAILED',
        actorRole: 'system',
        reason: 'dispatch failed: budget_exhausted',
      }));

      expect(applied.fromStatus).toBe('awaiting_driver');
      expect(applied.toStatus).toBe('dispatch_failed');
      const [event] = await pool.sql<{ id: string }[]>`
        SELECT id FROM order_events WHERE order_id = ${orderId}
      `;
      expect(event?.id).toBe(applied.eventId);

      const outbox = await pool.sql<
        {
          id: string;
          from_status: string;
          to_status: string;
          event_type: string;
          actor_role: string | null;
          reason: string | null;
          next_attempt_at: string;
          dispatched_at: string | null;
        }[]
      >`SELECT * FROM order_transition_outbox WHERE order_id = ${orderId}`;
      expect(outbox).toHaveLength(1);
      expect(outbox[0]).toMatchObject({
        id: applied.eventId,
        from_status: 'awaiting_driver',
        to_status: 'dispatch_failed',
        event_type: 'DISPATCH_FAILED',
        actor_role: 'system',
        reason: 'dispatch failed: budget_exhausted',
        dispatched_at: null,
      });
      expect(new Date(outbox[0]!.next_attempt_at).getTime()).toBe(applied.occurredAt.getTime());
    });

    it('holds a caller-emitted row back from the drain for the grace period', async () => {
      const pool = getPool();
      const repo = new OrdersRepository(pool.db);
      const orderId = await insertOrder('placed');

      const applied = await repo.applyTransitionDetailed(
        orderId,
        () => ({
          toStatus: 'accepted',
          eventType: 'VENDOR_ACCEPT',
          actorRole: 'vendor',
          actorDispensaryId: MPLS,
        }),
        { callerEmits: true },
      );

      const [row] = await pool.sql<{ next_attempt_at: string; actor_dispensary_id: string }[]>`
        SELECT next_attempt_at, actor_dispensary_id FROM order_transition_outbox
        WHERE id = ${applied.eventId}
      `;
      expect(row?.actor_dispensary_id).toBe(MPLS);
      expect(new Date(row!.next_attempt_at).getTime() - applied.occurredAt.getTime()).toBe(
        OUTBOX_CALLER_EMIT_GRACE_MS,
      );

      const claimed = await repo.claimUndispatchedTransitions({
        now: new Date(applied.occurredAt.getTime() + 1_000),
        limit: 500,
        leaseMs: 30_000,
      });
      expect(claimed.map((c) => c.id)).not.toContain(applied.eventId);
    });

    it('writes no outbox row when the resolver refuses (tx rolls back)', async () => {
      const pool = getPool();
      const repo = new OrdersRepository(pool.db);
      const orderId = await insertOrder('placed');

      await expect(
        repo.applyTransition(orderId, (locked) => {
          throw new ConflictError('ORDER_STATE_INVALID', `refused from ${locked.status}`);
        }),
      ).rejects.toBeInstanceOf(ConflictError);

      const rows =
        await pool.sql`SELECT 1 FROM order_transition_outbox WHERE order_id = ${orderId}`;
      expect(rows).toHaveLength(0);
    });

    it('markTransitionDispatched stamps once; dispatched rows are never claimed', async () => {
      const pool = getPool();
      const repo = new OrdersRepository(pool.db);
      const orderId = await insertOrder('placed');
      const applied = await repo.applyTransitionDetailed(orderId, () => ({
        toStatus: 'accepted',
        eventType: 'VENDOR_ACCEPT',
        actorRole: 'vendor',
      }));

      expect(await repo.markTransitionDispatched(applied.eventId)).toBe(true);
      expect(await repo.markTransitionDispatched(applied.eventId)).toBe(false);

      const claimed = await repo.claimUndispatchedTransitions({
        now: new Date(Date.now() + 3_600_000),
        limit: 500,
        leaseMs: 30_000,
      });
      expect(claimed.map((c) => c.id)).not.toContain(applied.eventId);
    });

    it('concurrent drain claims are disjoint and lease the row forward', async () => {
      const pool = getPool();
      const repo = new OrdersRepository(pool.db);
      // Clear anything earlier tests left due.
      await pool.sql`UPDATE order_transition_outbox SET dispatched_at = now() WHERE dispatched_at IS NULL`;

      const ids: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const orderId = await insertOrder('awaiting_driver');
        const applied = await repo.applyTransitionDetailed(orderId, () => ({
          toStatus: 'dispatch_failed',
          eventType: 'DISPATCH_FAILED',
          actorRole: 'system',
        }));
        ids.push(applied.eventId);
      }

      const now = new Date(Date.now() + 1_000);
      const [a, b] = await Promise.all([
        new OrdersRepository(pool.db).claimUndispatchedTransitions({
          now,
          limit: 4,
          leaseMs: 30_000,
        }),
        new OrdersRepository(pool.db).claimUndispatchedTransitions({
          now,
          limit: 4,
          leaseMs: 30_000,
        }),
      ]);
      const aIds = new Set(a.map((r) => r.id));
      const overlap = b.filter((r) => aIds.has(r.id));
      expect(overlap).toHaveLength(0);
      expect(new Set([...a, ...b].map((r) => r.id))).toEqual(new Set(ids));
      for (const row of [...a, ...b]) {
        expect(row.attempts).toBe(1);
        expect(row.nextAttemptAt.getTime()).toBe(now.getTime() + 30_000);
      }

      // Within the lease nothing is claimable again.
      const again = await repo.claimUndispatchedTransitions({ now, limit: 10, leaseMs: 30_000 });
      expect(again).toHaveLength(0);

      // A recorded failure reschedules the row and keeps it undispatched.
      const first = ids[0]!;
      const retryAt = new Date(now.getTime() + 5_000);
      await repo.recordTransitionDispatchFailure(first, 'boom', retryAt);
      const retried = await repo.claimUndispatchedTransitions({
        now: retryAt,
        limit: 10,
        leaseMs: 30_000,
      });
      expect(retried.map((r) => r.id)).toEqual([first]);
      expect(retried[0]!.lastError).toBe('boom');
      expect(retried[0]!.attempts).toBe(2);
    });
  });

  describe('inventory restore (M-13)', () => {
    it.each<[OrderStatus, OrderStatus, string]>([
      ['placed', 'canceled', 'CUSTOMER_CANCEL'],
      ['placed', 'rejected', 'VENDOR_REJECT'],
      ['placed', 'payment_failed', 'PAYMENT_FAILED'],
      ['awaiting_driver', 'dispatch_failed', 'DISPATCH_FAILED'],
      ['id_scan_failed', 'returned_to_store', 'DRIVER_RETURNED'],
    ])('%s -> %s restores every line in the transition tx', async (from, to, eventType) => {
      const pool = getPool();
      const repo = new OrdersRepository(pool.db);
      const [l1, l2] = await pickListings(2);
      const orderId = await insertOrder(from);
      await addItem(orderId, l1!.id, 2);
      await addItem(orderId, l1!.id, 1);
      await addItem(orderId, l2!.id, 4);
      const before1 = await qtyOf(l1!.id);
      const before2 = await qtyOf(l2!.id);

      const applied = await repo.applyTransitionDetailed(orderId, () => ({
        toStatus: to,
        eventType,
        actorRole: 'system',
      }));

      expect(applied.inventoryRestored).toBe(true);
      expect(await qtyOf(l1!.id)).toBe(before1 + 3);
      expect(await qtyOf(l2!.id)).toBe(before2 + 4);
      const [marker] = await pool.sql<{ event_id: string; to_status: string }[]>`
          SELECT event_id, to_status FROM order_inventory_restorations WHERE order_id = ${orderId}
        `;
      expect(marker).toEqual({ event_id: applied.eventId, to_status: to });
    });

    it('is one-shot per order even if a restore state is entered twice', async () => {
      const pool = getPool();
      const repo = new OrdersRepository(pool.db);
      const [l1] = await pickListings(1);
      const orderId = await insertOrder('placed');
      await addItem(orderId, l1!.id, 5);
      const before = await qtyOf(l1!.id);

      await repo.applyTransition(orderId, () => ({
        toStatus: 'canceled',
        eventType: 'CUSTOMER_CANCEL',
        actorRole: 'customer',
      }));
      // The machine forbids leaving `canceled`; force a second entry through
      // the raw repo seam to prove the marker, not the machine, is the guard.
      const second = await repo.applyTransitionDetailed(orderId, () => ({
        toStatus: 'canceled',
        eventType: 'STORE_CANCEL',
        actorRole: 'vendor',
      }));

      expect(second.inventoryRestored).toBe(false);
      expect(await qtyOf(l1!.id)).toBe(before + 5);
    });

    it('does not touch stock on non-restoring transitions', async () => {
      const pool = getPool();
      const repo = new OrdersRepository(pool.db);
      const [l1] = await pickListings(1);
      const orderId = await insertOrder('placed');
      await addItem(orderId, l1!.id, 2);
      const before = await qtyOf(l1!.id);

      const applied = await repo.applyTransitionDetailed(orderId, () => ({
        toStatus: 'accepted',
        eventType: 'VENDOR_ACCEPT',
        actorRole: 'vendor',
      }));

      expect(applied.inventoryRestored).toBe(false);
      expect(await qtyOf(l1!.id)).toBe(before);
    });

    it('rolls the restore back when the enclosing tx rolls back', async () => {
      const pool = getPool();
      const [l1] = await pickListings(1);
      const orderId = await insertOrder('placed');
      await addItem(orderId, l1!.id, 2);
      const before = await qtyOf(l1!.id);

      // Composer path: the transition runs inside an outer tx (as
      // `transitionWithinTx` does) that fails after the restore was written.
      await expect(
        pool.db.transaction(async (tx) => {
          const applied = await new OrdersRepository(tx).applyTransitionDetailed(orderId, () => ({
            toStatus: 'canceled',
            eventType: 'CUSTOMER_CANCEL',
            actorRole: 'customer',
          }));
          expect(applied.inventoryRestored).toBe(true);
          throw new ConflictError('TEST_ROLLBACK', 'outer composer failed after transition');
        }),
      ).rejects.toBeInstanceOf(ConflictError);

      expect(await qtyOf(l1!.id)).toBe(before);
      const markers = await pool.sql`
        SELECT 1 FROM order_inventory_restorations WHERE order_id = ${orderId}
      `;
      expect(markers).toHaveLength(0);
      const outbox = await pool.sql`
        SELECT 1 FROM order_transition_outbox WHERE order_id = ${orderId}
      `;
      expect(outbox).toHaveLength(0);
    });
  });

  describe('ASAP ready_for_pickup sweep (M-16)', () => {
    it('returns only ASAP orders that entered ready_for_pickup before the cutoff', async () => {
      const pool = getPool();
      const repo = new OrdersRepository(pool.db);
      const now = Date.now();
      const stale = await insertOrder('ready_for_pickup', {
        statusChangedAt: new Date(now - 5 * 60_000),
      });
      const fresh = await insertOrder('ready_for_pickup', { statusChangedAt: new Date(now) });
      const scheduled = await insertOrder('ready_for_pickup', {
        statusChangedAt: new Date(now - 5 * 60_000),
        scheduledFor: new Date(now + 3_600_000),
      });
      const moved = await insertOrder('awaiting_driver', {
        statusChangedAt: new Date(now - 5 * 60_000),
      });

      const rows = await repo.listAsapReadyStale(new Date(now - 60_000));
      const ids = rows.map((r) => r.id);
      expect(ids).toContain(stale);
      expect(ids).not.toContain(fresh);
      expect(ids).not.toContain(scheduled);
      expect(ids).not.toContain(moved);
    });
  });

  describe('one-shot rating (M-28)', () => {
    it('lets exactly one of two concurrent ratings through', async () => {
      const pool = getPool();
      const orderId = await insertOrder('delivered');

      const results = await Promise.all([
        new OrdersRepository(pool.db).recordRating(orderId, ALICE, { driverRating: 5 }),
        new OrdersRepository(pool.db).recordRating(orderId, ALICE, { driverRating: 1 }),
      ]);

      const winners = results.filter((r) => r !== null);
      expect(winners).toHaveLength(1);
      expect(winners[0]!.ratedAt).not.toBeNull();
      const [row] = await pool.sql<{ driver_rating: number }[]>`
        SELECT driver_rating FROM orders WHERE id = ${orderId}
      `;
      expect(row?.driver_rating).toBe(winners[0]!.driverRating);
    });

    it('refuses other users, undelivered orders and re-rates', async () => {
      const pool = getPool();
      const repo = new OrdersRepository(pool.db);
      const delivered = await insertOrder('delivered');
      const placed = await insertOrder('placed');

      expect(
        await repo.recordRating(delivered, stableUuid('user', 'customer-2'), { customerRating: 4 }),
      ).toBeNull();
      expect(await repo.recordRating(placed, ALICE, { customerRating: 4 })).toBeNull();
      expect(await repo.recordRating(delivered, ALICE, { customerRating: 4 })).not.toBeNull();
      expect(await repo.recordRating(delivered, ALICE, { customerRating: 2 })).toBeNull();
    });
  });

  describe('one live offer per order (L-19)', () => {
    it('rejects a second offered row for the same order with a unique violation', async () => {
      const pool = getPool();
      const offers = new DispatchOffersRepository(pool.db);
      const orderId = await insertOrder('awaiting_driver');
      const drivers = await pool.sql<{ id: string }[]>`SELECT id FROM drivers ORDER BY id LIMIT 2`;
      const [d1, d2] = drivers;
      const now = new Date();
      const base = {
        orderId,
        offeredAt: now,
        expiresAt: new Date(now.getTime() + 30_000),
        payoutEstimateCents: 500,
        distanceMiles: '1.00',
        status: 'offered' as const,
      };

      const first = await offers.create({ ...base, driverId: d1!.id });
      let caught: unknown;
      try {
        await offers.create({ ...base, driverId: d2!.id });
      } catch (err) {
        caught = err;
      }
      expect(isPgUniqueViolation(caught, 'dispatch_offers_one_live_per_order_uq')).toBe(true);

      // Once the first is no longer live, a new offer is allowed.
      await offers.respond(first.id, 'expired', new Date());
      await expect(offers.create({ ...base, driverId: d2!.id })).resolves.toBeDefined();
    });
  });
});
