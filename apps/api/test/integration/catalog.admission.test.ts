/**
 * Catalog admission over HTTP (audit H-1).
 *
 *   - Vendor and admin product creates reject capped products that would
 *     count as zero toward their per-transaction cap (0 g flower, 0 mg
 *     edible) and beverages whose per-unit THC is not per-serving × servings.
 *   - Once a product was sold, its product_type is locked: an in-place
 *     vendor PATCH and a copy-on-write fork of a shared product both get
 *     409 PRODUCT_TYPE_LOCKED. Other edits keep working.
 *
 * Runs the full guard chain via `app.inject()` against the shared test DB.
 */
import { randomUUID } from 'node:crypto';
import { stableUuid } from '@dankdash/db';
import { RepositoryError } from '@dankdash/types';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildTestApp } from '../helpers/build-app.js';
import { SEED_IDS, bearer, getPool, seedFixtures, signTokenFor } from './setup.js';

const ADDR_ALICE = stableUuid('address', 'addr-alice-home');

function flowerBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    categoryId: SEED_IDS.category.flower,
    brand: 'Admission Co',
    name: `House Flower ${randomUUID().slice(0, 8)}`,
    productType: 'flower',
    strainType: 'hybrid',
    thcMgPerUnit: '700.000',
    weightGramsPerUnit: '3.500',
    ...overrides,
  };
}

/** Record a sale through `listingId` the way checkout would (order + order_items). */
async function sellThroughListing(listingId: string, dispensaryId: string): Promise<void> {
  const sql = getPool().sql;
  const shortCode = `CA${Math.floor(Math.random() * 1_000_000)}`;
  const [order] = await sql<{ id: string }[]>`
    INSERT INTO orders (
      short_code, user_id, dispensary_id, delivery_address_id,
      subtotal_cents, cannabis_tax_cents, sales_tax_cents,
      delivery_fee_cents, total_cents,
      compliance_check_payload, delivery_address_snapshot
    )
    VALUES (
      ${shortCode}, ${SEED_IDS.user.customer1}, ${dispensaryId}, ${ADDR_ALICE},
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
    VALUES (${order.id}, ${listingId}, '{}'::jsonb, 1, 4500, 4500, 700, 7, 0, 0)
  `;
}

describe('catalog admission — HTTP', () => {
  let app: NestFastifyApplication;
  let vendorHeaders: Record<string, string>;
  let adminHeaders: Record<string, string>;

  beforeAll(async () => {
    app = await buildTestApp();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await seedFixtures();
    const ownerToken = signTokenFor(app, { userId: SEED_IDS.user.mplsOwner, role: 'owner' });
    vendorHeaders = { ...bearer(ownerToken), 'x-dispensary-id': SEED_IDS.dispensary.mpls };
    adminHeaders = bearer(signTokenFor(app, { userId: randomUUID(), role: 'admin' }));
  });

  it('422s a vendor flower product without a weight, and accepts it with one', async () => {
    const body = flowerBody();
    delete body['weightGramsPerUnit'];
    const rejected = await app.inject({
      method: 'POST',
      url: '/v1/vendor/products',
      headers: vendorHeaders,
      payload: body,
    });
    expect(rejected.statusCode).toBe(422);
    expect(rejected.body).toMatch(/weightGramsPerUnit/u);

    const accepted = await app.inject({
      method: 'POST',
      url: '/v1/vendor/products',
      headers: vendorHeaders,
      payload: flowerBody(),
    });
    expect(accepted.statusCode).toBe(201);
  });

  it('422s an admin edible with zero THC and a beverage with understated per-unit THC', async () => {
    const edible = await app.inject({
      method: 'POST',
      url: '/v1/admin/products',
      headers: adminHeaders,
      payload: flowerBody({
        categoryId: SEED_IDS.category.edible,
        productType: 'edible',
        thcMgPerUnit: '0',
      }),
    });
    expect(edible.statusCode).toBe(422);

    const beverage = await app.inject({
      method: 'POST',
      url: '/v1/admin/products',
      headers: adminHeaders,
      payload: flowerBody({
        categoryId: SEED_IDS.category.edible,
        productType: 'beverage',
        thcMgPerUnit: '1.000',
        thcMgPerServing: '10.000',
        servingCount: 2,
      }),
    });
    expect(beverage.statusCode).toBe(422);
  });

  it('409s a vendor product_type change after the first sale, in place', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/vendor/products',
      headers: vendorHeaders,
      payload: flowerBody(),
    });
    expect(created.statusCode).toBe(201);
    const productId = created.json<{ id: string }>().id;
    const listingId = randomUUID();
    await getPool().sql`
      INSERT INTO dispensary_listings (id, dispensary_id, product_id, sku, price_cents, quantity_available)
      VALUES (${listingId}, ${SEED_IDS.dispensary.mpls}, ${productId}, ${`SKU-${listingId}`}, 4500, 5)
    `;

    // Before any sale the type is still editable.
    const early = await app.inject({
      method: 'PATCH',
      url: `/v1/vendor/products/${productId}`,
      headers: vendorHeaders,
      payload: { productType: 'preroll' },
    });
    expect(early.statusCode).toBe(200);

    await sellThroughListing(listingId, SEED_IDS.dispensary.mpls);

    const locked = await app.inject({
      method: 'PATCH',
      url: `/v1/vendor/products/${productId}`,
      headers: vendorHeaders,
      payload: { productType: 'topical' },
    });
    expect(locked.statusCode).toBe(409);
    expect(locked.json<{ error: { code: string } }>().error.code).toBe('PRODUCT_TYPE_LOCKED');

    const rename = await app.inject({
      method: 'PATCH',
      url: `/v1/vendor/products/${productId}`,
      headers: vendorHeaders,
      payload: { name: 'Renamed after sale' },
    });
    expect(rename.statusCode).toBe(200);
    expect(rename.json<{ productType: string }>().productType).toBe('preroll');
  });

  it('409s a copy-on-write fork that changes the type of a sold shared product', async () => {
    await sellThroughListing(SEED_IDS.listing.stpNorthernLights7g, SEED_IDS.dispensary.stp);

    const locked = await app.inject({
      method: 'PATCH',
      url: `/v1/vendor/products/${SEED_IDS.product.northernLights7g}`,
      headers: vendorHeaders,
      payload: { productType: 'topical' },
    });
    expect(locked.statusCode).toBe(409);
    expect(locked.json<{ error: { code: string } }>().error.code).toBe('PRODUCT_TYPE_LOCKED');

    const zeroed = await app.inject({
      method: 'PATCH',
      url: `/v1/vendor/products/${SEED_IDS.product.northernLights7g}`,
      headers: vendorHeaders,
      payload: { weightGramsPerUnit: '0' },
    });
    expect(zeroed.statusCode).toBe(422);

    const fork = await app.inject({
      method: 'PATCH',
      url: `/v1/vendor/products/${SEED_IDS.product.northernLights7g}`,
      headers: vendorHeaders,
      payload: { name: 'Our Northern Lights' },
    });
    expect(fork.statusCode).toBe(200);
    expect(fork.json<{ id: string }>().id).not.toBe(SEED_IDS.product.northernLights7g);
  });
});
