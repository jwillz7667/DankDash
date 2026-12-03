/**
 * Runs every named scenario against a real migrated Postgres (audit I-1: the
 * 'minimal' fixture used to insert columns that do not exist, and nothing
 * executed it).
 */
import { setupTestDb, type TestDatabase } from '@dankdash/db/testing';
import { RepositoryError } from '@dankdash/types';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MINIMAL_SCENARIO_IDS, seedScenario } from '../src/scenarios.js';
import { withTransaction } from '../src/transactions.js';

let testDb: TestDatabase;

beforeAll(async () => {
  testDb = await setupTestDb();
});

afterAll(async () => {
  await testDb.stop();
});

async function count(table: string): Promise<number> {
  const rows = await testDb.sql.unsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM "${table}"`,
  );
  return rows[0]?.n ?? -1;
}

describe('seedScenario', () => {
  it("'minimal' inserts one sellable listing at a dispensary that covers its own location", async () => {
    const result = await seedScenario(testDb.db, 'minimal');

    expect(result).toEqual({
      scenario: 'minimal',
      summary: { users: 1, dispensaries: 1, products: 1, listings: 1 },
    });
    expect(await count('users')).toBe(1);
    const [listing] = await testDb.sql<
      { price_cents: number; quantity_available: number; covers: boolean; role: string }[]
    >`
      SELECT l.price_cents, l.quantity_available, u.role::text AS role,
             ST_Covers(d.delivery_polygon, d.location) AS covers
      FROM dispensary_listings l
      JOIN dispensaries d ON d.id = l.dispensary_id
      JOIN products p ON p.id = l.product_id
      CROSS JOIN users u
      WHERE l.id = ${MINIMAL_SCENARIO_IDS.listingId}
        AND u.id = ${MINIMAL_SCENARIO_IDS.userId}
    `;
    expect(listing).toEqual({
      price_cents: 4500,
      quantity_available: 100,
      covers: true,
      role: 'customer',
    });
  });

  it("'minimal' is repeatable: it truncates before inserting", async () => {
    await seedScenario(testDb.db, 'minimal');
    await seedScenario(testDb.db, 'minimal');
    expect(await count('dispensary_listings')).toBe(1);
  });

  it("'empty' leaves every seeded table empty", async () => {
    await seedScenario(testDb.db, 'minimal');
    await expect(seedScenario(testDb.db, 'empty')).resolves.toEqual({
      scenario: 'empty',
      summary: {},
    });
    expect(await count('users')).toBe(0);
    expect(await count('dispensaries')).toBe(0);
  });

  it("'default' loads the full deterministic catalog", async () => {
    const result = await seedScenario(testDb.db, 'default');
    expect(result.scenario).toBe('default');
    expect(result.summary.listings).toBeGreaterThan(0);
    expect(await count('dispensary_listings')).toBe(result.summary.listings);
  });
});

describe('withTransaction', () => {
  it('returns the callback value and rolls every write back', async () => {
    await seedScenario(testDb.db, 'minimal');

    const seen = await withTransaction(testDb.pool, async (tx) => {
      await tx.execute(sql`DELETE FROM dispensary_listings`);
      const rows = await tx.execute(sql`SELECT count(*)::int AS n FROM dispensary_listings`);
      return rows;
    });

    expect(seen[0]).toEqual({ n: 0 });
    expect(await count('dispensary_listings')).toBe(1);
  });

  it('rethrows the callback error after rolling back', async () => {
    await seedScenario(testDb.db, 'minimal');
    const failure = new RepositoryError('boom');

    await expect(
      withTransaction(testDb.pool, async (tx) => {
        await tx.execute(sql`DELETE FROM dispensary_listings`);
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await count('dispensary_listings')).toBe(1);
  });

  it('surfaces a failure of the transaction itself', async () => {
    const broken = {
      db: { transaction: () => Promise.reject(new RepositoryError('connection lost')) },
    } as unknown as Parameters<typeof withTransaction>[0];

    await expect(withTransaction(broken, () => Promise.resolve(1))).rejects.toThrow(
      'connection lost',
    );
  });

  it('refuses to report a result when the callback never ran', async () => {
    const skipped = {
      db: { transaction: () => Promise.resolve(undefined) },
    } as unknown as Parameters<typeof withTransaction>[0];

    await expect(withTransaction(skipped, () => Promise.resolve(1))).rejects.toBeInstanceOf(
      RepositoryError,
    );
  });
});
