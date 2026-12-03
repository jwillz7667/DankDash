/**
 * Row-level security, exercised as the production application role.
 *
 * Every query in this file that asserts policy behaviour runs over
 * `TEST_APP_DATABASE_URL`: a LOGIN role created by global-setup with exactly
 * the `dankdash_app` privileges (NOSUPERUSER NOBYPASSRLS, DML only, not the
 * table owner). The superuser pool from `getPool()` is used only to build
 * fixtures, because a superuser skips RLS entirely and would prove nothing.
 *
 * Covers migration 0035 and the scope-aware client in `client.ts`:
 *   - fail closed: a session with no context sees no tenant rows and cannot
 *     write any;
 *   - a vendor scope sees and writes only its own dispensary's rows, and a
 *     cross-tenant read returns nothing / a cross-tenant write fails;
 *   - a user scope sees and writes only its own cart lines;
 *   - scopes are transaction-local: nothing leaks across pooled
 *     connections, even with interleaved concurrent scopes;
 *   - every tenant table has FORCE ROW LEVEL SECURITY (owner bound too).
 */
import { RepositoryError } from '@dankdash/types';
import { and, eq, sql } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assessDatabaseRole,
  cartItems,
  createPool,
  DatabaseRoleUnsafeError,
  dispensaryListings,
  OrdersRepository,
  orders,
  payouts,
  readDatabaseRoleFacts,
  RLS_ENFORCED_TABLES,
  stableUuid,
  withRlsScope,
  type Pool,
} from '../../src/index.js';
import { getPool, seedDefault } from '../setup.js';

const LOGGER = pino({ level: 'silent' });
const ALICE = stableUuid('user', 'customer-1');
const DEREK = stableUuid('user', 'customer-4');
const MPLS = stableUuid('dispensary', 'mpls');
const STP = stableUuid('dispensary', 'stp');
const ADDR_ALICE = stableUuid('address', 'addr-alice-home');

const TENANT_TABLES = [
  'orders',
  'order_items',
  'cart_items',
  'dispensary_listings',
  'dispensary_staff',
  'payouts',
  'payment_transactions',
  'promo_codes',
  'promo_redemptions',
] as const;

class RlsFixtureError extends RepositoryError {}

function appUrl(): string {
  const url = process.env['TEST_APP_DATABASE_URL'];
  if (url === undefined || url === '') {
    throw new RlsFixtureError('TEST_APP_DATABASE_URL is not set; check test/global-setup.ts');
  }
  return url;
}

function appPool(rlsContext: 'system' | 'none'): Pool {
  return createPool({
    databaseUrl: appUrl(),
    logger: LOGGER,
    maxConnections: 4,
    prepare: false,
    rlsContext,
  });
}

async function insertOrder(dispensaryId: string): Promise<string> {
  const shortCode = `R${Math.floor(Math.random() * 1_000_000_000)}`.slice(0, 7);
  const [row] = await getPool().sql<{ id: string }[]>`
    INSERT INTO orders (
      short_code, user_id, dispensary_id, delivery_address_id,
      status, subtotal_cents, cannabis_tax_cents, sales_tax_cents,
      delivery_fee_cents, total_cents,
      compliance_check_payload, delivery_address_snapshot
    )
    VALUES (
      ${shortCode}, ${ALICE}, ${dispensaryId}, ${ADDR_ALICE},
      'placed', 1000, 100, 100, 0, 1200, '{}'::jsonb, '{}'::jsonb
    )
    RETURNING id
  `;
  if (row === undefined) throw new RlsFixtureError('order insert returned no row');
  return row.id;
}

async function firstListing(dispensaryId: string): Promise<string> {
  const [row] = await getPool().sql<{ id: string }[]>`
    SELECT id FROM dispensary_listings WHERE dispensary_id = ${dispensaryId} ORDER BY id LIMIT 1
  `;
  if (row === undefined) throw new RlsFixtureError(`no listing for ${dispensaryId}`);
  return row.id;
}

async function insertCartWithItem(userId: string, dispensaryId: string): Promise<string> {
  const listingId = await firstListing(dispensaryId);
  const [cart] = await getPool().sql<{ id: string }[]>`
    INSERT INTO carts (user_id, dispensary_id) VALUES (${userId}, ${dispensaryId}) RETURNING id
  `;
  if (cart === undefined) throw new RlsFixtureError('cart insert returned no row');
  await getPool().sql`
    INSERT INTO cart_items (cart_id, listing_id, quantity, unit_price_cents)
    VALUES (${cart.id}, ${listingId}, 1, 1000)
  `;
  return cart.id;
}

async function insertDispensaryPayout(dispensaryId: string): Promise<void> {
  await getPool().sql`
    INSERT INTO payouts (recipient_type, recipient_id, period_start, period_end,
                         gross_cents, net_cents, scheduled_for)
    VALUES ('dispensary', ${dispensaryId}, '2026-11-01', '2026-11-07', 1000, 900, '2026-11-08')
  `;
}

/** Postgres SQLSTATE for "new row violates row-level security policy". */
const RLS_VIOLATION = '42501';

function sqlState(err: unknown): string | undefined {
  let current: unknown = err;
  while (typeof current === 'object' && current !== null) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/u.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

describe('row-level security as the non-superuser application role', () => {
  let none: Pool;
  let system: Pool;
  let mplsOrder: string;
  let stpOrder: string;
  let aliceCart: string;
  let derekCart: string;

  beforeAll(async () => {
    await seedDefault();
    mplsOrder = await insertOrder(MPLS);
    stpOrder = await insertOrder(STP);
    aliceCart = await insertCartWithItem(ALICE, MPLS);
    derekCart = await insertCartWithItem(DEREK, STP);
    await insertDispensaryPayout(MPLS);
    await insertDispensaryPayout(STP);
    none = appPool('none');
    system = appPool('system');
  }, 60_000);

  afterAll(async () => {
    await none.close();
    await system.close();
  });

  it('connects as a role that is neither superuser, BYPASSRLS nor the table owner', async () => {
    const facts = await readDatabaseRoleFacts(none);
    expect(facts.superuser).toBe(false);
    expect(facts.bypassRls).toBe(false);
    expect(facts.ownsTenantTables).toBe(false);
    expect(assessDatabaseRole(facts, { production: true })).toEqual([]);
  });

  it('refuses a superuser connection in production', async () => {
    const facts = await readDatabaseRoleFacts(getPool());
    expect(facts.superuser).toBe(true);
    expect(() => assessDatabaseRole(facts, { production: true })).toThrow(DatabaseRoleUnsafeError);
  });

  it('counts membership in the owner of any RLS table as owning it', async () => {
    // promo_redemptions, not orders: the check must cover every RLS table.
    const appRole = (await readDatabaseRoleFacts(none)).roleName;
    const ownerRole = `rls_owner_probe_${appRole.slice(-12)}`;
    const admin = getPool().sql;
    const [before] = await admin<{ owner: string }[]>`
      SELECT tableowner AS owner FROM pg_catalog.pg_tables
      WHERE schemaname = 'public' AND tablename = 'promo_redemptions'
    `;
    if (before === undefined) throw new RlsFixtureError('promo_redemptions not found');
    await admin.unsafe(`CREATE ROLE "${ownerRole}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    try {
      await admin.unsafe(`ALTER TABLE promo_redemptions OWNER TO "${ownerRole}"`);
      await admin.unsafe(`GRANT "${ownerRole}" TO "${appRole}"`);
      const facts = await readDatabaseRoleFacts(none);
      expect(facts.ownsTenantTables).toBe(true);
      expect(assessDatabaseRole(facts, { production: true })).toHaveLength(1);
    } finally {
      await admin.unsafe(`ALTER TABLE promo_redemptions OWNER TO "${before.owner}"`);
      await admin.unsafe(`DROP OWNED BY "${ownerRole}"`);
      await admin.unsafe(`DROP ROLE "${ownerRole}"`);
    }
    expect((await readDatabaseRoleFacts(none)).ownsTenantTables).toBe(false);
  });

  it('RLS_ENFORCED_TABLES lists exactly the tables migration 0035 FORCEs', () => {
    expect([...RLS_ENFORCED_TABLES].sort()).toEqual([...TENANT_TABLES].sort());
  });

  it('FORCEs row-level security on every tenant table', async () => {
    const rows = await getPool().sql<
      { relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]
    >`
      SELECT relname, relrowsecurity, relforcerowsecurity
      FROM pg_catalog.pg_class
      WHERE relnamespace = 'public'::regnamespace AND relname = ANY(${[...TENANT_TABLES]})
    `;
    expect(rows).toHaveLength(TENANT_TABLES.length);
    for (const row of rows) {
      expect({ table: row.relname, enabled: row.relrowsecurity }).toEqual({
        table: row.relname,
        enabled: true,
      });
      expect({ table: row.relname, forced: row.relforcerowsecurity }).toEqual({
        table: row.relname,
        forced: true,
      });
    }
  });

  it('fails closed: a session with no context reads no tenant rows', async () => {
    const [orderCount] = await none.db.select({ n: sql<number>`count(*)::int` }).from(orders);
    const [itemCount] = await none.db.select({ n: sql<number>`count(*)::int` }).from(cartItems);
    const [listingCount] = await none.db
      .select({ n: sql<number>`count(*)::int` })
      .from(dispensaryListings);
    expect(orderCount?.n).toBe(0);
    expect(itemCount?.n).toBe(0);
    expect(listingCount?.n).toBe(0);
  });

  it('fails closed: a session with no context cannot write a tenant row', async () => {
    const listingId = await firstListing(MPLS);
    const updated = await none.db
      .update(dispensaryListings)
      .set({ quantityAvailable: 0 })
      .where(eq(dispensaryListings.id, listingId))
      .returning({ id: dispensaryListings.id });
    expect(updated).toEqual([]);
  });

  it('the system context sees every tenant', async () => {
    const rows = await system.db.select({ id: orders.id }).from(orders);
    const ids = rows.map((r) => r.id);
    expect(ids).toContain(mplsOrder);
    expect(ids).toContain(stpOrder);
  });

  it('a vendor scope reads its own orders and nothing of another tenant', async () => {
    const repo = new OrdersRepository(none.db);
    await withRlsScope({ kind: 'vendor', dispensaryId: MPLS }, async () => {
      expect((await repo.findById(mplsOrder))?.id).toBe(mplsOrder);
      // Cross-tenant read by primary key: the row is simply not there.
      expect(await repo.findById(stpOrder)).toBeNull();
      const all = await none.db.select({ d: orders.dispensaryId }).from(orders);
      expect(all.length).toBeGreaterThan(0);
      expect(new Set(all.map((r) => r.d))).toEqual(new Set([MPLS]));
      const payoutRows = await none.db.select({ r: payouts.recipientId }).from(payouts);
      expect(new Set(payoutRows.map((r) => r.r))).toEqual(new Set([MPLS]));
    });
  });

  it('a vendor scope cannot update another tenant’s listing (no rows touched)', async () => {
    const stpListing = await firstListing(STP);
    const [before] = await getPool().sql<{ q: number }[]>`
      SELECT quantity_available AS q FROM dispensary_listings WHERE id = ${stpListing}
    `;
    const touched = await withRlsScope({ kind: 'vendor', dispensaryId: MPLS }, () =>
      none.db
        .update(dispensaryListings)
        .set({ quantityAvailable: 0 })
        .where(eq(dispensaryListings.id, stpListing))
        .returning({ id: dispensaryListings.id }),
    );
    expect(touched).toEqual([]);
    const [after] = await getPool().sql<{ q: number }[]>`
      SELECT quantity_available AS q FROM dispensary_listings WHERE id = ${stpListing}
    `;
    expect(after?.q).toBe(before?.q);
  });

  it('a vendor scope cannot move its own row into another tenant (WITH CHECK)', async () => {
    const mplsListing = await firstListing(MPLS);
    const attempt = withRlsScope({ kind: 'vendor', dispensaryId: MPLS }, () =>
      none.db
        .update(dispensaryListings)
        .set({ dispensaryId: STP })
        .where(eq(dispensaryListings.id, mplsListing)),
    );
    await expect(attempt).rejects.toSatisfy((err: unknown) => sqlState(err) === RLS_VIOLATION);
  });

  it('a vendor scope cannot write an order for another tenant inside a transaction', async () => {
    const attempt = withRlsScope({ kind: 'vendor', dispensaryId: MPLS }, () =>
      none.db.transaction(async (tx) => {
        await tx.update(orders).set({ dispensaryId: STP }).where(eq(orders.id, mplsOrder));
      }),
    );
    await expect(attempt).rejects.toSatisfy((err: unknown) => sqlState(err) === RLS_VIOLATION);
    const [row] = await getPool().sql<{ d: string }[]>`
      SELECT dispensary_id AS d FROM orders WHERE id = ${mplsOrder}
    `;
    expect(row?.d).toBe(MPLS);
  });

  it('a user scope sees only its own cart lines and cannot write into another cart', async () => {
    const stpListing = await firstListing(STP);
    await withRlsScope({ kind: 'user', userId: ALICE }, async () => {
      const lines = await none.db.select({ cartId: cartItems.cartId }).from(cartItems);
      expect(new Set(lines.map((l) => l.cartId))).toEqual(new Set([aliceCart]));

      const removed = await none.db
        .delete(cartItems)
        .where(eq(cartItems.cartId, derekCart))
        .returning({ id: cartItems.id });
      expect(removed).toEqual([]);

      const insert = none.db
        .insert(cartItems)
        .values({ cartId: derekCart, listingId: stpListing, quantity: 9, unitPriceCents: 1 });
      await expect(insert).rejects.toSatisfy((err: unknown) => sqlState(err) === RLS_VIOLATION);
    });
    const [derekLines] = await getPool().sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM cart_items WHERE cart_id = ${derekCart}
    `;
    expect(derekLines?.n).toBe(1);
  });

  it('a vendor scope never sees carts', async () => {
    const lines = await withRlsScope({ kind: 'vendor', dispensaryId: MPLS }, () =>
      none.db.select({ id: cartItems.id }).from(cartItems),
    );
    expect(lines).toEqual([]);
  });

  it('an explicit system scope opens a fail-closed pool for trusted work', async () => {
    const rows = await withRlsScope({ kind: 'system' }, () =>
      none.db
        .select({ id: orders.id })
        .from(orders)
        .where(and(eq(orders.userId, ALICE))),
    );
    expect(rows.map((r) => r.id)).toEqual(expect.arrayContaining([mplsOrder, stpOrder]));
  });

  it('scopes are transaction-local and never leak to the next query on a pooled connection', async () => {
    await withRlsScope({ kind: 'vendor', dispensaryId: MPLS }, () =>
      none.db.select({ id: orders.id }).from(orders),
    );
    await withRlsScope({ kind: 'vendor', dispensaryId: MPLS }, () =>
      none.db.transaction(async (tx) => tx.select({ id: orders.id }).from(orders)),
    );
    // Every connection of the pool, unscoped: back to fail closed.
    const settings = await Promise.all(
      [0, 1, 2, 3].map(
        () =>
          none.sql<{ ctx: string | null; d: string | null }[]>`
            SELECT current_setting('app.rls_context', true) AS ctx,
                   current_setting('app.current_dispensary_id', true) AS d
          `,
      ),
    );
    for (const [row] of settings) {
      expect(row?.ctx ?? '').toBe('');
      expect(row?.d ?? '').toBe('');
    }
    const unscoped = await none.db.select({ id: orders.id }).from(orders);
    expect(unscoped).toEqual([]);
  });

  it('interleaved concurrent scopes on one pool each see only their own tenant', async () => {
    const run = (dispensaryId: string): Promise<Set<string>> =>
      withRlsScope({ kind: 'vendor', dispensaryId }, async () => {
        const seen = new Set<string>();
        for (let i = 0; i < 5; i += 1) {
          const rows = await none.db.select({ d: orders.dispensaryId }).from(orders);
          for (const r of rows) seen.add(r.d);
        }
        return seen;
      });
    const results = await Promise.all([run(MPLS), run(STP), run(MPLS), run(STP)]);
    expect(results.map((s) => [...s])).toEqual([[MPLS], [STP], [MPLS], [STP]]);
  });

  it('keeps transaction config working under a scope (SET LOCAL takes no snapshot)', async () => {
    const level = await withRlsScope({ kind: 'vendor', dispensaryId: MPLS }, () =>
      none.db.transaction(
        async (tx) => {
          const [row] = await tx.execute<{ level: string }>(
            sql`SELECT current_setting('transaction_isolation') AS level`,
          );
          return row?.level;
        },
        { isolationLevel: 'serializable' },
      ),
    );
    expect(level).toBe('serializable');
  });
});
