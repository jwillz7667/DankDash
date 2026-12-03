/**
 * Catalog governance end-to-end (audit 2026-12-02: L-10, L-11, L-12, L-14,
 * L-16). Runs the full guard chain against a real Postgres; R2 is replaced by
 * an in-memory store so uploads and HEAD checks are observable.
 *
 *   - Image keys: only strict-shape, uploaded, size-checked keys of the
 *     caller's own dispensary bind; encoded traversal keys are refused.
 *   - Forks: copy-on-write keeps lineage, inherits COAs, receives admin
 *     potency corrections and takedowns; admins can list vendor-owned rows.
 *   - Cache: menus and the feed reflect product, fork and settings edits
 *     immediately, not after the 60 s TTL.
 *   - Visibility: a vendor-private product is not readable by id, and a
 *     paused store's menu is not enumerable through scoped search.
 *   - Listings: a deleted listing releases its SKU; re-activating the old
 *     row then collides with a typed 409.
 */
import { randomUUID } from 'node:crypto';
import { DispensariesRepository, ProductsRepository, newId } from '@dankdash/db';
import { R2Storage } from '@dankdash/storage';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MAX_IMAGE_BYTES } from '../../src/modules/storage/dispensary-image-keys.js';
import { InMemoryImageStore } from '../../src/modules/storage/in-memory-image-store.js';
import { buildTestApp } from '../helpers/build-app.js';
import { SEED_IDS, bearer, getPool, resetRateLimit, seedFixtures, signTokenFor } from './setup.js';

const MPLS = SEED_IDS.dispensary.mpls;
const STP = SEED_IDS.dispensary.stp;
const NL = SEED_IDS.product.northernLights7g;

/** Thrown out of a held transaction to roll it back while requests wait on it. */
class HolderRollback extends Error {
  constructor(readonly pending: Promise<Awaited<ReturnType<NestFastifyApplication['inject']>>[]>) {
    super('roll back the SKU holder');
  }
}

interface MenuBody {
  readonly items: readonly {
    readonly listingId: string;
    readonly product: { readonly id: string; readonly name: string };
  }[];
}

describe('catalog governance', () => {
  let app: NestFastifyApplication;
  const store = new InMemoryImageStore();
  let ownerHeaders: Record<string, string>;
  let adminHeaders: Record<string, string>;

  beforeAll(async () => {
    app = await buildTestApp({ overrides: [{ token: R2Storage, value: store.asR2Storage() }] });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await seedFixtures();
    resetRateLimit(app);
    ownerHeaders = {
      ...bearer(signTokenFor(app, { userId: SEED_IDS.user.mplsOwner, role: 'owner' })),
      'x-dispensary-id': MPLS,
    };
    adminHeaders = bearer(signTokenFor(app, { userId: randomUUID(), role: 'admin' }));
  });

  async function menu(dispensaryId: string): Promise<MenuBody> {
    const res = await app.inject({ method: 'GET', url: `/v1/dispensaries/${dispensaryId}/menu` });
    expect(res.statusCode).toBe(200);
    return res.json<MenuBody>();
  }

  async function mintListingUpload(contentLength: number): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/vendor/listings/image-uploads',
      headers: ownerHeaders,
      payload: { contentType: 'image/jpeg', contentLength },
    });
    expect(res.statusCode).toBe(201);
    return res.json<{ objectKey: string }>().objectKey;
  }

  describe('image keys (L-10, L-16)', () => {
    it('binds an uploaded key, refuses oversized and encoded-traversal keys', async () => {
      const listingId = SEED_IDS.listing.mplsNorthernLights7g;
      const key = await mintListingUpload(1234);
      expect(store.presignCalls.at(-1)?.contentLength).toBe(1234);

      // Not uploaded yet.
      let res = await app.inject({
        method: 'PATCH',
        url: `/v1/vendor/listings/${listingId}`,
        headers: ownerHeaders,
        payload: { imageKeys: [key] },
      });
      expect(res.statusCode).toBe(422);

      // Oversized upload: refused and deleted.
      store.put(key, MAX_IMAGE_BYTES + 1, 'image/jpeg');
      res = await app.inject({
        method: 'PATCH',
        url: `/v1/vendor/listings/${listingId}`,
        headers: ownerHeaders,
        payload: { imageKeys: [key] },
      });
      expect(res.statusCode).toBe(422);
      expect(store.deleted).toContain(key);

      const encoded = `dispensaries/${MPLS}/listings/%2e%2e/%2e%2e/${STP}/listings/${newId()}.jpg`;
      res = await app.inject({
        method: 'PATCH',
        url: `/v1/vendor/listings/${listingId}`,
        headers: ownerHeaders,
        payload: { imageKeys: [encoded] },
      });
      expect(res.statusCode).toBe(422);

      const good = await mintListingUpload(2048);
      store.put(good, 2048, 'image/jpeg');
      res = await app.inject({
        method: 'PATCH',
        url: `/v1/vendor/listings/${listingId}`,
        headers: ownerHeaders,
        payload: { imageKeys: [good] },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ imageKeys: string[] }>().imageKeys).toEqual([good]);
    });

    it('rejects a declared upload size above the ceiling at mint time', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/vendor/listings/image-uploads',
        headers: ownerHeaders,
        payload: { contentType: 'image/jpeg', contentLength: MAX_IMAGE_BYTES + 1 },
      });
      expect(res.statusCode).toBe(422);
    });

    it('refuses to mint a ticket without a declared length to sign', async () => {
      const presigned = store.presignCalls.length;
      for (const url of [
        '/v1/vendor/listings/image-uploads',
        '/v1/vendor/products/image-uploads',
        '/v1/vendor/settings/image-uploads',
      ]) {
        const res = await app.inject({
          method: 'POST',
          url,
          headers: ownerHeaders,
          payload: { contentType: 'image/jpeg' },
        });
        expect(res.statusCode).toBe(422);
      }
      expect(store.presignCalls).toHaveLength(presigned);
    });
  });

  describe('forks and admin governance (L-11, L-12)', () => {
    it('forks with lineage, cascades corrections and takedowns, refreshes menus', async () => {
      expect((await menu(MPLS)).items.some((i) => i.product.id === NL)).toBe(true);

      const forkRes = await app.inject({
        method: 'PATCH',
        url: `/v1/vendor/products/${NL}`,
        headers: ownerHeaders,
        payload: { name: 'North Loop Lights' },
      });
      expect(forkRes.statusCode).toBe(200);
      const forkId = forkRes.json<{ id: string }>().id;
      expect(forkId).not.toBe(NL);

      // Menu cache was dropped: the fork's name shows immediately.
      const afterFork = await menu(MPLS);
      expect(afterFork.items.some((i) => i.product.name === 'North Loop Lights')).toBe(true);

      // A vendor cannot diverge a governed column on its fork.
      const potencyRes = await app.inject({
        method: 'PATCH',
        url: `/v1/vendor/products/${forkId}`,
        headers: ownerHeaders,
        payload: { thcMgPerUnit: '1.000' },
      });
      expect(potencyRes.statusCode).toBe(422);

      // Admin finds the fork among vendor-owned products.
      const list = await app.inject({
        method: 'GET',
        url: `/v1/admin/products?ownership=vendor&dispensaryId=${MPLS}`,
        headers: adminHeaders,
      });
      expect(list.statusCode).toBe(200);
      const listed = list
        .json<{ products: { id: string; sourceProductId: string | null }[] }>()
        .products.find((p) => p.id === forkId);
      expect(listed?.sourceProductId).toBe(NL);

      // Potency correction on the source reaches the fork.
      const correct = await app.inject({
        method: 'PATCH',
        url: `/v1/admin/products/${NL}`,
        headers: adminHeaders,
        payload: { thcMgPerUnit: '1234.000' },
      });
      expect(correct.statusCode).toBe(200);
      const products = new ProductsRepository(getPool().db);
      expect((await products.findById(forkId))?.thcMgPerUnit).toBe('1234.000');

      // Warm STP's menu, then take the source down: STP (shared row) and MPLS
      // (fork) both drop it right away.
      expect((await menu(STP)).items.some((i) => i.product.id === NL)).toBe(true);
      const takedown = await app.inject({
        method: 'PATCH',
        url: `/v1/admin/products/${NL}`,
        headers: adminHeaders,
        payload: { isActive: false },
      });
      expect(takedown.statusCode).toBe(200);
      expect((await menu(STP)).items.some((i) => i.product.id === NL)).toBe(false);
      expect((await menu(MPLS)).items.some((i) => i.product.id === forkId)).toBe(false);

      // The vendor cannot switch the fork back on while the source is down.
      const reactivate = await app.inject({
        method: 'PATCH',
        url: `/v1/vendor/products/${forkId}`,
        headers: ownerHeaders,
        payload: { isActive: true },
      });
      expect(reactivate.statusCode).toBe(422);
    });
  });

  describe('settings cache invalidation (L-12)', () => {
    it('reflects isAcceptingOrders in the cached feed immediately', async () => {
      const feed = async (): Promise<boolean | undefined> => {
        const res = await app.inject({ method: 'GET', url: '/v1/dispensaries' });
        const body = res.json<{
          dispensaries: { id: string; isAcceptingOrders: boolean }[];
        }>();
        return body.dispensaries.find((d) => d.id === MPLS)?.isAcceptingOrders;
      };
      expect(await feed()).toBe(true);
      const res = await app.inject({
        method: 'PATCH',
        url: '/v1/vendor/settings',
        headers: ownerHeaders,
        payload: { isAcceptingOrders: false },
      });
      expect(res.statusCode).toBe(200);
      expect(await feed()).toBe(false);
    });
  });

  describe('public visibility (L-12)', () => {
    it('404s a vendor-private product and hides a paused store from scoped search', async () => {
      const products = new ProductsRepository(getPool().db);
      const privateProduct = await products.create({
        categoryId: SEED_IDS.category.flower,
        brand: 'Private',
        name: 'Unlisted Kush',
        productType: 'flower',
        thcMgPerUnit: '500.000',
        weightGramsPerUnit: '3.500',
        createdByDispensaryId: MPLS,
      });
      const detail = await app.inject({ method: 'GET', url: `/v1/products/${privateProduct.id}` });
      expect(detail.statusCode).toBe(404);

      const search = async (): Promise<number> => {
        const res = await app.inject({
          method: 'GET',
          url: `/v1/products/search?dispensary_id=${STP}`,
        });
        expect(res.statusCode).toBe(200);
        return res.json<{ page: { total: number } }>().page.total;
      };
      expect(await search()).toBeGreaterThan(0);
      await new DispensariesRepository(getPool().db).updateStatus(STP, 'paused');
      expect(await search()).toBe(0);
    });
  });

  describe('listing SKU release (L-14)', () => {
    it('lets a new listing reuse a deleted SKU and 409s re-activating the old row', async () => {
      const listingId = SEED_IDS.listing.mplsNorthernLights7g;
      const current = await app.inject({
        method: 'GET',
        url: '/v1/vendor/listings',
        headers: ownerHeaders,
      });
      const sku = current
        .json<{ listings: { id: string; sku: string }[] }>()
        .listings.find((l) => l.id === listingId)?.sku;
      expect(sku).toBeDefined();

      const del = await app.inject({
        method: 'DELETE',
        url: `/v1/vendor/listings/${listingId}`,
        headers: ownerHeaders,
      });
      expect(del.statusCode).toBe(204);

      const recreate = await app.inject({
        method: 'POST',
        url: '/v1/vendor/listings',
        headers: ownerHeaders,
        payload: { productId: NL, sku, priceCents: 5000, quantityAvailable: 3 },
      });
      expect(recreate.statusCode).toBe(201);

      const reactivate = await app.inject({
        method: 'PATCH',
        url: `/v1/vendor/listings/${listingId}`,
        headers: ownerHeaders,
        payload: { isActive: true },
      });
      expect(reactivate.statusCode).toBe(409);
      expect(reactivate.json<{ error: { code: string } }>().error.code).toBe('LISTING_SKU_TAKEN');
    });

    it('maps the active-SKU unique violation of a create race to 409 LISTING_SKU_TAKEN', async () => {
      const sku = `RACE-${newId()}`;
      const create = (priceCents: number): ReturnType<NestFastifyApplication['inject']> =>
        app.inject({
          method: 'POST',
          url: '/v1/vendor/listings',
          headers: ownerHeaders,
          payload: { productId: NL, sku, priceCents, quantityAvailable: 3 },
        });

      let raced: Awaited<ReturnType<typeof create>>[] = [];
      // An uncommitted holder of the SKU lets both requests pass the SKU
      // pre-flight (it cannot see the row) and park on the unique index. When
      // the holder rolls back, one request inserts and the other gets the
      // 23505, so the response comes from the constraint mapping, not the
      // pre-flight.
      await getPool()
        .sql.begin(async (holder) => {
          await holder`
            INSERT INTO dispensary_listings (id, dispensary_id, product_id, sku, price_cents)
            VALUES (${newId()}, ${MPLS}, ${NL}, ${sku}, 100)`;
          const pending = Promise.all([create(5000), create(5100)]);
          await new Promise((resolve) => setTimeout(resolve, 400));
          const done = await Promise.race([
            pending.then(() => true),
            new Promise<false>((resolve) => setTimeout(() => resolve(false), 0)),
          ]);
          expect(done).toBe(false);
          // Roll back the holder while both creates are parked.
          throw new HolderRollback(pending);
        })
        .catch(async (err: unknown) => {
          if (!(err instanceof HolderRollback)) throw err;
          raced = await err.pending;
        });

      const statuses = raced.map((r) => r.statusCode).sort();
      expect(statuses).toEqual([201, 409]);
      const conflict = raced.find((r) => r.statusCode === 409);
      expect(conflict?.json<{ error: { code: string } }>().error.code).toBe('LISTING_SKU_TAKEN');
    });
  });
});
