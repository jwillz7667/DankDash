/**
 * Migration 0027 (audit H-1): product admission CHECK constraints and the
 * product_type lock after first sale.
 *
 *   - Capped flower/concentrate types need weight > 0, capped edible types
 *     need THC > 0, beverages need per-unit THC = per-serving × servings.
 *   - Once an order line was sold through any listing of a product, its
 *     product_type cannot change, and a sold listing cannot be repointed to
 *     a product of a different type (the copy-on-write fork path).
 *   - The constraints are NOT VALID: rows that predate them are left alone,
 *     and they only bind live rows, so such a legacy row can still be retired
 *     or soft-deleted (Postgres re-checks NOT VALID constraints on every
 *     UPDATE's new tuple).
 *   - A shared product's sales survive the vendor fork repointing its
 *     listings: has_sales also matches order_items.product_snapshot.
 */
import { RepositoryError } from '@dankdash/types';
import type { TransactionSql } from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  DispensaryListingsRepository,
  newId,
  ProductCategoriesRepository,
  ProductsRepository,
  stableUuid,
} from '../../src/index.js';
import { getPool, seedDefault } from '../setup.js';

const ALICE = stableUuid('user', 'customer-1');
const MPLS = stableUuid('dispensary', 'mpls');
const ADDR_ALICE = stableUuid('address', 'addr-alice-home');

async function categoryId(slug: string): Promise<string> {
  const cat = await new ProductCategoriesRepository(getPool().db).findBySlug(slug);
  if (cat === null) throw new RepositoryError(`seed missing ${slug} category`);
  return cat.id;
}

async function insertProduct(columns: {
  readonly productType: string;
  readonly thc: string;
  readonly weight?: string;
  readonly perServing?: string | null;
  readonly servings?: number | null;
  readonly slug?: string;
}): Promise<void> {
  const pool = getPool();
  const cat = await categoryId(columns.slug ?? 'flower');
  await pool.sql`
    INSERT INTO products (
      category_id, brand, name, product_type, thc_mg_per_unit,
      weight_grams_per_unit, thc_mg_per_serving, serving_count
    )
    VALUES (
      ${cat}, 'Admission Test', ${`p-${newId()}`}, ${columns.productType}::product_type,
      ${columns.thc}, ${columns.weight ?? '0'}, ${columns.perServing ?? null},
      ${columns.servings ?? null}
    )
  `;
}

type Sql = ReturnType<typeof getPool>['sql'];

async function sellListing(
  listingId: string,
  sql: Sql | TransactionSql = getPool().sql,
  snapshotProductId?: string,
): Promise<void> {
  const shortCode = `PA${Math.floor(Math.random() * 1_000_000)}`;
  const [order] = await sql<{ id: string }[]>`
    INSERT INTO orders (
      short_code, user_id, dispensary_id, delivery_address_id,
      subtotal_cents, cannabis_tax_cents, sales_tax_cents,
      delivery_fee_cents, total_cents,
      compliance_check_payload, delivery_address_snapshot
    )
    VALUES (
      ${shortCode}, ${ALICE}, ${MPLS}, ${ADDR_ALICE},
      4500, 0, 0, 0, 4500, '{}'::jsonb, '{}'::jsonb
    )
    RETURNING id
  `;
  if (order === undefined) throw new RepositoryError('order insert returned no row');
  await sql`
    INSERT INTO order_items (
      order_id, listing_id, product_snapshot, quantity, unit_price_cents,
      line_subtotal_cents, thc_mg_total, weight_grams_total,
      cannabis_tax_cents, sales_tax_cents
    )
    VALUES (
      ${order.id}, ${listingId},
      ${JSON.stringify(snapshotProductId === undefined ? {} : { productId: snapshotProductId })}::jsonb,
      1, 4500, 4500, 600, 3.5, 0, 0
    )
  `;
}

const ADMISSION_CHECKS = [
  'products_capped_weight_positive',
  'products_capped_thc_positive',
  'products_beverage_unit_thc_consistent',
] as const;

/**
 * Insert a product that violates the 0027 CHECKs, as if it predated the
 * migration: in ONE transaction, drop the constraints, insert the row, and
 * re-add each constraint NOT VALID with its exact live definition. ALTER
 * TABLE holds ACCESS EXCLUSIVE until commit, so concurrent suites never see
 * the table without the constraints.
 */
async function insertLegacyProduct(columns: {
  readonly productType: string;
  readonly thc: string;
  readonly weight: string;
  readonly slug: string;
  readonly ownerDispensaryId?: string;
}): Promise<string> {
  const pool = getPool();
  const cat = await categoryId(columns.slug);
  const id = newId();
  await pool.sql.begin(async (tx) => {
    const defs = await tx<{ conname: string; def: string }[]>`
      SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'products'::regclass AND conname = ANY(${[...ADMISSION_CHECKS]})
    `;
    expect(defs).toHaveLength(ADMISSION_CHECKS.length);
    for (const { conname } of defs) {
      await tx.unsafe(`ALTER TABLE products DROP CONSTRAINT "${conname}"`);
    }
    await tx`
      INSERT INTO products (
        id, category_id, brand, name, product_type, thc_mg_per_unit, weight_grams_per_unit,
        created_by_dispensary_id
      )
      VALUES (
        ${id}, ${cat}, 'Legacy', ${`legacy-${id}`}, ${columns.productType}::product_type,
        ${columns.thc}, ${columns.weight}, ${columns.ownerDispensaryId ?? null}
      )
    `;
    for (const { conname, def } of defs) {
      // pg_get_constraintdef already renders a NOT VALID constraint with the
      // NOT VALID suffix.
      await tx.unsafe(`ALTER TABLE products ADD CONSTRAINT "${conname}" ${def}`);
    }
  });
  return id;
}

async function flowerWithListing(): Promise<{ productId: string; listingId: string }> {
  const pool = getPool();
  const product = await new ProductsRepository(pool.db).create({
    categoryId: await categoryId('flower'),
    brand: 'Admission Test',
    name: `Flower ${newId()}`,
    productType: 'flower',
    thcMgPerUnit: '600.000',
    weightGramsPerUnit: '3.500',
  });
  const listing = await new DispensaryListingsRepository(pool.db).create({
    dispensaryId: MPLS,
    productId: product.id,
    sku: `SKU-${newId()}`,
    priceCents: 4500,
    quantityAvailable: 10,
  });
  return { productId: product.id, listingId: listing.id };
}

describe('migration 0027 — product admission CHECK constraints', () => {
  beforeAll(async () => {
    await seedDefault();
  }, 60_000);

  it.each(['flower', 'preroll', 'infused_preroll', 'vape', 'concentrate'])(
    'rejects a %s product with zero weight',
    async (productType) => {
      await expect(insertProduct({ productType, thc: '100', weight: '0' })).rejects.toThrow(
        /products_capped_weight_positive/,
      );
    },
  );

  it.each(['edible', 'tincture'])('rejects a %s product with zero THC', async (productType) => {
    await expect(insertProduct({ productType, thc: '0', slug: 'edibles' })).rejects.toThrow(
      /products_capped_thc_positive/,
    );
  });

  it('rejects a beverage whose per-unit THC is not per-serving × servings', async () => {
    await expect(
      insertProduct({
        productType: 'beverage',
        thc: '5',
        perServing: '10',
        servings: 2,
        slug: 'beverages',
      }),
    ).rejects.toThrow(/products_beverage_unit_thc_consistent/);
  });

  it('rejects a beverage without serving data', async () => {
    await expect(
      insertProduct({ productType: 'beverage', thc: '10', slug: 'beverages' }),
    ).rejects.toThrow(/products_beverage_unit_thc_consistent/);
  });

  it('accepts well-formed capped products and zero-potency exempt products', async () => {
    await insertProduct({ productType: 'flower', thc: '600', weight: '3.5' });
    await insertProduct({ productType: 'edible', thc: '100', slug: 'edibles' });
    await insertProduct({
      productType: 'beverage',
      thc: '20',
      perServing: '10',
      servings: 2,
      slug: 'beverages',
    });
    await insertProduct({ productType: 'topical', thc: '0', weight: '0', slug: 'topicals' });
  });

  it('blocks an UPDATE that zeroes the weight of an existing flower product', async () => {
    const { productId } = await flowerWithListing();
    await expect(
      getPool().sql`UPDATE products SET weight_grams_per_unit = 0 WHERE id = ${productId}`,
    ).rejects.toThrow(/products_capped_weight_positive/);
  });

  it('adds the constraints NOT VALID so pre-existing rows are not checked', async () => {
    const rows = await getPool().sql<{ conname: string; convalidated: boolean }[]>`
      SELECT conname, convalidated FROM pg_constraint
      WHERE conname IN (
        'products_capped_weight_positive',
        'products_capped_thc_positive',
        'products_beverage_unit_thc_consistent'
      )
      ORDER BY conname
    `;
    expect(rows.map((r) => [r.conname, r.convalidated])).toEqual([
      ['products_beverage_unit_thc_consistent', false],
      ['products_capped_thc_positive', false],
      ['products_capped_weight_positive', false],
    ]);
  });
});

describe('migration 0027 — legacy inadmissible rows can still be retired', () => {
  beforeAll(async () => {
    await seedDefault();
  }, 60_000);

  it('lets an isActive=false update through on a legacy 0 g flower', async () => {
    const pool = getPool();
    const id = await insertLegacyProduct({
      productType: 'flower',
      thc: '600',
      weight: '0',
      slug: 'flower',
    });
    const products = new ProductsRepository(pool.db);

    const retired = await products.update(id, { isActive: false });
    expect(retired?.isActive).toBe(false);
    // A retired row may still be edited (e.g. renamed for the audit trail).
    const renamed = await products.update(id, { name: 'Retired legacy flower' });
    expect(renamed?.name).toBe('Retired legacy flower');
  });

  it('lets softDelete through on a legacy 0 mg edible', async () => {
    const pool = getPool();
    const id = await insertLegacyProduct({
      productType: 'edible',
      thc: '0',
      weight: '0',
      slug: 'edibles',
    });
    const products = new ProductsRepository(pool.db);

    await products.softDelete(id);
    const [row] = await pool.sql<{ deleted_at: Date | null; is_active: boolean }[]>`
      SELECT deleted_at, is_active FROM products WHERE id = ${id}
    `;
    expect(row?.deleted_at).not.toBeNull();
    expect(row?.is_active).toBe(false);
  });

  it('lets softDeleteForDispensary through on a vendor-owned legacy row', async () => {
    const pool = getPool();
    const id = await insertLegacyProduct({
      productType: 'vape',
      thc: '500',
      weight: '0',
      slug: 'flower',
      ownerDispensaryId: MPLS,
    });

    expect(await new ProductsRepository(pool.db).softDeleteForDispensary(id, MPLS)).toBe(true);
  });

  it('refuses a rename that keeps a legacy row live, and refuses reactivating it', async () => {
    const pool = getPool();
    const id = await insertLegacyProduct({
      productType: 'flower',
      thc: '600',
      weight: '0',
      slug: 'flower',
    });
    const products = new ProductsRepository(pool.db);

    await expect(products.update(id, { name: 'Still live' })).rejects.toMatchObject({
      cause: { constraint_name: 'products_capped_weight_positive' },
    });
    await products.update(id, { isActive: false });
    await expect(products.update(id, { isActive: true })).rejects.toMatchObject({
      cause: { constraint_name: 'products_capped_weight_positive' },
    });
    const fixed = await products.update(id, { isActive: true, weightGramsPerUnit: '3.500' });
    expect(fixed?.isActive).toBe(true);
  });

  it('still rejects inserting a new live inadmissible row', async () => {
    await expect(insertProduct({ productType: 'flower', thc: '600', weight: '0' })).rejects.toThrow(
      /products_capped_weight_positive/,
    );
  });
});

describe('migration 0027 — product_type locked after first sale', () => {
  beforeAll(async () => {
    await seedDefault();
  }, 60_000);

  it('allows a product_type change before any sale', async () => {
    const pool = getPool();
    const { productId } = await flowerWithListing();
    const products = new ProductsRepository(pool.db);

    expect(await products.hasSales(productId)).toBe(false);
    const updated = await products.update(productId, { productType: 'preroll' });
    expect(updated?.productType).toBe('preroll');
  });

  it('rejects a product_type change once an order line references the product', async () => {
    const pool = getPool();
    const { productId, listingId } = await flowerWithListing();
    await sellListing(listingId);
    const products = new ProductsRepository(pool.db);

    expect(await products.hasSales(productId)).toBe(true);
    await expect(products.update(productId, { productType: 'topical' })).rejects.toThrow(
      /product_type|products_type_locked_after_sale/,
    );
    // Other fields stay editable.
    const renamed = await products.update(productId, { name: 'Renamed after sale' });
    expect(renamed?.productType).toBe('flower');
  });

  it('rejects repointing a sold listing onto a product of a different type', async () => {
    const pool = getPool();
    const { listingId } = await flowerWithListing();
    await sellListing(listingId);
    const topical = await new ProductsRepository(pool.db).create({
      categoryId: await categoryId('topicals'),
      brand: 'Admission Test',
      name: `Topical ${newId()}`,
      productType: 'topical',
      thcMgPerUnit: '0',
    });

    await expect(
      pool.sql`UPDATE dispensary_listings SET product_id = ${topical.id} WHERE id = ${listingId}`,
    ).rejects.toThrow(/dispensary_listings_type_locked_after_sale|has been sold/);
  });

  it('allows repointing a sold listing onto a product of the same type (fork)', async () => {
    const pool = getPool();
    const { listingId } = await flowerWithListing();
    await sellListing(listingId);
    const other = await flowerWithListing();

    await pool.sql`
      UPDATE dispensary_listings SET product_id = ${other.productId} WHERE id = ${listingId}
    `;
    const [row] = await pool.sql<{ product_id: string }[]>`
      SELECT product_id FROM dispensary_listings WHERE id = ${listingId}
    `;
    expect(row?.product_id).toBe(other.productId);
  });

  it('keeps a shared product locked after the vendor fork repoints its sold listing', async () => {
    // Dispensary MPLS sells shared flower S through listing L, then forks S
    // (rename). The fork repoints L onto the private copy F, so S's sale no
    // longer resolves through any listing; the order line's product_snapshot
    // still names S, and the lock must hold.
    const pool = getPool();
    const { productId: sharedId, listingId } = await flowerWithListing();
    await sellListing(listingId, pool.sql, sharedId);
    const products = new ProductsRepository(pool.db);

    const fork = await products.forkSharedProductForDispensary({
      sourceProductId: sharedId,
      dispensaryId: MPLS,
      patch: { name: 'MPLS private copy' },
    });
    expect(fork?.repointedListingCount).toBe(1);
    const [listing] = await pool.sql<{ product_id: string }[]>`
      SELECT product_id FROM dispensary_listings WHERE id = ${listingId}
    `;
    expect(listing?.product_id).toBe(fork?.product.id);

    expect(await products.hasSales(sharedId)).toBe(true);
    await expect(products.update(sharedId, { productType: 'topical' })).rejects.toMatchObject({
      cause: { constraint_name: 'products_type_locked_after_sale' },
    });
  });

  it('serializes against an in-flight checkout: the type change waits, then fails', async () => {
    // Checkout locks the listing FOR UPDATE and inserts order_items in one tx.
    // Without the trigger's FOR SHARE on the product's listings, a concurrent
    // type change would not see the uncommitted sale and would go through.
    const pool = getPool();
    const { productId, listingId } = await flowerWithListing();

    let markLocked: () => void = () => undefined;
    const locked = new Promise<void>((resolve) => {
      markLocked = resolve;
    });
    let releaseCheckout: () => void = () => undefined;
    const release = new Promise<void>((resolve) => {
      releaseCheckout = resolve;
    });

    const checkout = pool.sql.begin(async (tx) => {
      await tx`SELECT 1 FROM dispensary_listings WHERE id = ${listingId} FOR UPDATE`;
      await sellListing(listingId, tx);
      markLocked();
      await release;
    });
    await locked;

    let typeChangeSettled = false;
    const typeChange = pool.sql`
      UPDATE products SET product_type = 'topical' WHERE id = ${productId}
    `
      .execute()
      .finally(() => {
        typeChangeSettled = true;
      });
    const typeChangeOutcome = typeChange.then(
      () => 'committed',
      (error: unknown) => (error instanceof Error ? error.message : 'failed'),
    );

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(typeChangeSettled).toBe(false);

    releaseCheckout();
    await checkout;
    expect(await typeChangeOutcome).toMatch(/has been sold/);

    const [row] = await pool.sql<{ product_type: string }[]>`
      SELECT product_type FROM products WHERE id = ${productId}
    `;
    expect(row?.product_type).toBe('flower');
  });
});
