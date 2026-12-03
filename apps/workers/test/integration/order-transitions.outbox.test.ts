/**
 * Worker-originated order transitions against real Postgres (audit M-13,
 * M-14, M-16):
 *
 *   - the scheduled-release tick re-queues an ASAP order stranded in
 *     `ready_for_pickup` and its transition lands in the outbox, due at once
 *     for the API drain;
 *   - the dispatch tick's DISPATCH_FAILED writes the outbox row and puts the
 *     order's stock back in the same transaction.
 */
import {
  DispatchOffersRepository,
  DriversRepository,
  OrdersRepository,
  createPool,
  seed,
  stableUuid,
  type Pool,
} from '@dankdash/db';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runDispatchJob } from '../../src/jobs/dispatch/dispatch.job.js';
import { runScheduledReleaseJob } from '../../src/jobs/scheduled-release/scheduled-release.job.js';

const LOGGER = pino({ level: 'silent' });
const ALICE = stableUuid('user', 'customer-1');
const MPLS = stableUuid('dispensary', 'mpls');
const ADDR_ALICE = stableUuid('address', 'addr-alice-home');

class TestEnvNotSetError extends Error {
  public override readonly name = 'TestEnvNotSetError';
  constructor() {
    super('TEST_DATABASE_URL is not set. Did the vitest globalSetup run?');
  }
}

let pool: Pool;

async function insertOrder(
  status: string,
  opts: { readonly statusChangedAt: string; readonly awaitingDriverAt?: string },
): Promise<string> {
  const shortCode = `W${Math.floor(Math.random() * 1_000_000_000)}`.slice(0, 7);
  const [row] = await pool.sql<{ id: string }[]>`
    INSERT INTO orders (
      short_code, user_id, dispensary_id, delivery_address_id, status,
      status_changed_at, awaiting_driver_at,
      subtotal_cents, cannabis_tax_cents, sales_tax_cents, delivery_fee_cents, total_cents,
      compliance_check_payload, delivery_address_snapshot
    ) VALUES (
      ${shortCode}, ${ALICE}, ${MPLS}, ${ADDR_ALICE}, ${status},
      ${opts.statusChangedAt}::timestamptz, ${opts.awaitingDriverAt ?? null}::timestamptz,
      1000, 100, 100, 0, 1200, '{}'::jsonb, '{}'::jsonb
    ) RETURNING id
  `;
  return row!.id;
}

interface OutboxRow {
  readonly id: string;
  readonly event_type: string;
  readonly to_status: string;
  readonly actor_role: string | null;
  readonly due_now: boolean;
  readonly dispatched_at: string | null;
}

async function outboxFor(orderId: string): Promise<readonly OutboxRow[]> {
  return pool.sql<OutboxRow[]>`
    SELECT id, event_type, to_status, actor_role,
           next_attempt_at <= now() AS due_now, dispatched_at
    FROM order_transition_outbox WHERE order_id = ${orderId}
  `;
}

describe('worker order transitions → outbox', () => {
  beforeAll(async () => {
    const url = process.env['TEST_DATABASE_URL'];
    if (url === undefined || url.length === 0) throw new TestEnvNotSetError();
    pool = createPool({
      databaseUrl: url,
      logger: LOGGER,
      maxConnections: 4,
      prepare: false,
      slowQueryThresholdMs: 10_000,
    });
    await seed({ db: pool.db, logger: LOGGER, truncate: true });
  });

  afterAll(async () => {
    await pool.close();
  });

  it('re-queues an ASAP order stranded in ready_for_pickup and outboxes the transition', async () => {
    const stuck = await insertOrder('ready_for_pickup', {
      statusChangedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    });
    const fresh = await insertOrder('ready_for_pickup', {
      statusChangedAt: new Date().toISOString(),
    });

    const summary = await runScheduledReleaseJob({
      now: new Date(),
      deps: { orders: new OrdersRepository(pool.db), logger: LOGGER },
    });

    expect(summary.asapConsidered).toBeGreaterThanOrEqual(1);
    const orders = new OrdersRepository(pool.db);
    expect((await orders.findById(stuck))?.status).toBe('awaiting_driver');
    expect((await orders.findById(fresh))?.status).toBe('ready_for_pickup');

    const outbox = await outboxFor(stuck);
    expect(outbox).toEqual([
      expect.objectContaining({
        event_type: 'DISPATCH_QUEUE',
        to_status: 'awaiting_driver',
        actor_role: 'system',
        due_now: true,
        dispatched_at: null,
      }),
    ]);
  });

  it('DISPATCH_FAILED from the dispatch tick outboxes the event and restores stock', async () => {
    const longAgo = new Date(Date.now() - 60 * 60_000).toISOString();
    const orderId = await insertOrder('awaiting_driver', {
      statusChangedAt: longAgo,
      awaitingDriverAt: longAgo,
    });
    const [listing] = await pool.sql<{ id: string; quantity_available: number }[]>`
      SELECT id, quantity_available FROM dispensary_listings
      WHERE dispensary_id = ${MPLS} ORDER BY id LIMIT 1
    `;
    await pool.sql`
      INSERT INTO order_items (
        order_id, listing_id, product_snapshot, quantity, unit_price_cents,
        line_subtotal_cents, thc_mg_total, cannabis_tax_cents, sales_tax_cents
      ) VALUES (${orderId}, ${listing!.id}, '{}'::jsonb, 3, 100, 300, '0', 0, 0)
    `;

    const summary = await runDispatchJob({
      now: new Date(),
      deps: {
        orders: new OrdersRepository(pool.db),
        drivers: new DriversRepository(pool.db),
        dispatchOffers: new DispatchOffersRepository(pool.db),
        logger: LOGGER,
        openPoolEnabled: true,
      },
    });

    expect(summary.failedNoDrivers + summary.failedBudgetExhausted).toBeGreaterThanOrEqual(1);
    const order = await new OrdersRepository(pool.db).findById(orderId);
    expect(order?.status).toBe('dispatch_failed');
    const outbox = await outboxFor(orderId);
    expect(outbox).toEqual([
      expect.objectContaining({
        event_type: 'DISPATCH_FAILED',
        to_status: 'dispatch_failed',
        due_now: true,
      }),
    ]);
    const [after] = await pool.sql<{ quantity_available: number }[]>`
      SELECT quantity_available FROM dispensary_listings WHERE id = ${listing!.id}
    `;
    expect(after!.quantity_available).toBe(listing!.quantity_available + 3);
  });
});
