/**
 * Row-level security as defense in depth for the API (audit M-2).
 *
 * The suite's global-setup points the app at a role with exactly the
 * production `dankdash_app` privileges (NOSUPERUSER NOBYPASSRLS, DML only,
 * not the table owner), so the policies of migration 0035 are live for
 * every request in every integration file. This file proves the two things
 * that defense in depth is for:
 *
 *   - when an app-layer tenant filter is wrong, a vendor request still
 *     cannot read another dispensary's rows (cross-tenant read returns
 *     nothing) or write them (cross-tenant write touches nothing / fails);
 *   - the scope comes from the request, via DbRlsScopeInterceptor, not from
 *     anything the service layer has to remember to do.
 *
 * The "broken filter" is simulated by spying on the repository method the
 * route uses and swapping the caller's dispensary id for another tenant's,
 * which is exactly the class of bug RLS exists to contain.
 *
 * It also pins the limit of that protection: customer (and driver) order
 * reads run in the `user` scope, which narrows only `cart_items`, so the
 * same broken filter on a customer route is NOT contained by the database.
 */
import { randomUUID } from 'node:crypto';
import {
  cartItems,
  DispensaryListingsRepository,
  dispensaryListings,
  OrdersRepository,
  readDatabaseRoleFacts,
  sql,
  stableUuid,
  withRlsScope,
  type Database,
  type Pool,
} from '@dankdash/db';
import { RepositoryError } from '@dankdash/types';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DRIZZLE_DB, DRIZZLE_POOL } from '../../src/infrastructure/drizzle.module.js';
import { buildTestApp } from '../helpers/build-app.js';
import { SEED_IDS, bearer, getPool, seedFixtures, signTokenFor } from './setup.js';

const ADDR_ALICE = stableUuid('address', 'addr-alice-home');
const RLS_VIOLATION = '42501';

class RlsFixtureError extends RepositoryError {}

async function insertPlacedOrder(dispensaryId: string): Promise<string> {
  const shortCode = `L${Math.floor(Math.random() * 1_000_000_000)}`.slice(0, 7);
  const [row] = await getPool().sql<{ id: string }[]>`
    INSERT INTO orders (
      short_code, user_id, dispensary_id, delivery_address_id,
      status, subtotal_cents, cannabis_tax_cents, sales_tax_cents,
      delivery_fee_cents, total_cents,
      compliance_check_payload, delivery_address_snapshot
    )
    VALUES (
      ${shortCode}, ${SEED_IDS.user.customer1}, ${dispensaryId}, ${ADDR_ALICE},
      'placed', 1000, 100, 100, 0, 1200, '{}'::jsonb, '{}'::jsonb
    )
    RETURNING id
  `;
  if (row === undefined) throw new RlsFixtureError('order insert returned no row');
  return row.id;
}

function sqlState(err: unknown): string | undefined {
  let current: unknown = err;
  while (typeof current === 'object' && current !== null) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/u.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function vendorHeaders(
  app: NestFastifyApplication,
  userId: string,
  dispensaryId: string,
): Record<string, string> {
  const token = signTokenFor(app, { userId, role: 'owner' });
  return { ...bearer(token), 'x-dispensary-id': dispensaryId };
}

describe('row-level security under the production application role', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    app = await buildTestApp();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await seedFixtures();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('the API connects as a role RLS applies to (not superuser, not BYPASSRLS, not owner)', async () => {
    const facts = await readDatabaseRoleFacts(app.get<Pool>(DRIZZLE_POOL));
    expect(facts).toMatchObject({ superuser: false, bypassRls: false, ownsTenantTables: false });
  });

  it('a vendor read with a broken tenant filter returns nothing of another tenant', async () => {
    const stpOrder = await insertPlacedOrder(SEED_IDS.dispensary.stp);
    const original = OrdersRepository.prototype.listForDispensaryQueue;
    vi.spyOn(OrdersRepository.prototype, 'listForDispensaryQueue').mockImplementation(function (
      this: OrdersRepository,
      _dispensaryId,
      statuses,
      limit,
    ) {
      return original.call(this, SEED_IDS.dispensary.stp, statuses, limit);
    });

    // Control: the STP owner, scoped to STP, sees the order through the same
    // (spied) path, so an empty MPLS response below is RLS, not the spy.
    const control = await app.inject({
      method: 'GET',
      url: '/v1/vendor/orders',
      headers: vendorHeaders(app, SEED_IDS.user.stpOwner, SEED_IDS.dispensary.stp),
    });
    expect(control.statusCode).toBe(200);
    expect(control.json<{ orders: { id: string }[] }>().orders.map((o) => o.id)).toContain(
      stpOrder,
    );

    const probe = await app.inject({
      method: 'GET',
      url: '/v1/vendor/orders',
      headers: vendorHeaders(app, SEED_IDS.user.mplsOwner, SEED_IDS.dispensary.mpls),
    });
    expect(probe.statusCode).toBe(200);
    expect(probe.json<{ orders: unknown[] }>().orders).toEqual([]);
  });

  it('a vendor write with a broken tenant filter cannot touch another tenant’s listing', async () => {
    const target = SEED_IDS.listing.stpNorthernLights7g;
    const original = DispensaryListingsRepository.prototype.softDeleteForDispensary;
    vi.spyOn(DispensaryListingsRepository.prototype, 'softDeleteForDispensary').mockImplementation(
      function (this: DispensaryListingsRepository, id) {
        return original.call(this, id, SEED_IDS.dispensary.stp);
      },
    );

    const res = await app.inject({
      method: 'DELETE',
      url: `/v1/vendor/listings/${target}`,
      headers: vendorHeaders(app, SEED_IDS.user.mplsOwner, SEED_IDS.dispensary.mpls),
    });
    expect(res.statusCode).toBe(404);
    const [row] = await getPool().sql<{ is_active: boolean }[]>`
      SELECT is_active FROM dispensary_listings WHERE id = ${target}
    `;
    expect(row?.is_active).toBe(true);
  });

  it('the app DB handle rejects a cross-tenant insert under a vendor scope', async () => {
    const db = app.get<Database>(DRIZZLE_DB);
    const sku = `RLS-${randomUUID().slice(0, 8)}`;
    const attempt = withRlsScope({ kind: 'vendor', dispensaryId: SEED_IDS.dispensary.mpls }, () =>
      db.insert(dispensaryListings).values({
        dispensaryId: SEED_IDS.dispensary.stp,
        productId: SEED_IDS.product.northernLights7g,
        sku,
        priceCents: 1000,
        quantityAvailable: 1,
      }),
    );
    await expect(attempt).rejects.toSatisfy((err: unknown) => sqlState(err) === RLS_VIOLATION);
    const rows = await getPool().sql`SELECT 1 FROM dispensary_listings WHERE sku = ${sku}`;
    expect(rows).toHaveLength(0);
  });

  it('customer order reads have NO DB-tier isolation: a broken filter leaks (documented gap)', async () => {
    // Contract (docs/runbooks/database-roles.md "What RLS covers"): outside
    // vendor routes and cart lines, the `user` scope does not narrow orders,
    // so customer and driver order access rests on the app-layer filters
    // alone. This pins that gap; if a later migration adds per-user order
    // policies, this test must flip to expect an empty list and the
    // contract must be updated with it.
    const victimOrder = await insertPlacedOrder(SEED_IDS.dispensary.stp); // customer1's
    const original = OrdersRepository.prototype.listForUserCursored;
    vi.spyOn(OrdersRepository.prototype, 'listForUserCursored').mockImplementation(function (
      this: OrdersRepository,
      input,
    ) {
      return original.call(this, { ...input, userId: SEED_IDS.user.customer1 });
    });

    const token = signTokenFor(app, { userId: SEED_IDS.user.customer4, role: 'customer' });
    const res = await app.inject({ method: 'GET', url: '/v1/orders', headers: bearer(token) });

    expect(res.statusCode).toBe(200);
    expect(res.json<{ items: { id: string }[] }>().items.map((o) => o.id)).toContain(victimOrder);
  });

  it('a customer request is scoped to its own cart lines', async () => {
    const db = app.get<Database>(DRIZZLE_DB);
    const [cart] = await getPool().sql<{ id: string }[]>`
      INSERT INTO carts (user_id, dispensary_id)
      VALUES (${SEED_IDS.user.customer4}, ${SEED_IDS.dispensary.stp})
      RETURNING id
    `;
    if (cart === undefined) throw new RlsFixtureError('cart insert returned no row');
    await getPool().sql`
      INSERT INTO cart_items (cart_id, listing_id, quantity, unit_price_cents)
      VALUES (${cart.id}, ${SEED_IDS.listing.stpNorthernLights7g}, 1, 1000)
    `;
    const linesOf = (): Promise<{ id: string }[]> =>
      db
        .select({ id: cartItems.id })
        .from(cartItems)
        .where(sql`${cartItems.cartId} = ${cart.id}`);
    const asOther = await withRlsScope({ kind: 'user', userId: SEED_IDS.user.customer1 }, linesOf);
    expect(asOther).toEqual([]);
    const asOwner = await withRlsScope({ kind: 'user', userId: SEED_IDS.user.customer4 }, linesOf);
    expect(asOwner).toHaveLength(1);
  });
});
