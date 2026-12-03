/**
 * Unit tests for VendorProductsService — the vendor-scoped product authoring
 * surface. Behaviours pinned (the security + compliance ones especially):
 *   - create() stamps created_by_dispensary_id from the context, defaults
 *     nullable optionals, and projects the ProductResponse with empty labs.
 *   - create()/patch() reject imageKeys outside the dispensary's own prefix.
 *   - create() 422s an unknown categoryId before hitting the FK.
 *   - patch() 404s a product owned by another tenant (findByIdForDispensary
 *     null) and rejects an empty body.
 *   - patch() re-checks the full admission rules (positive weight / THC for
 *     capped types, beverage caps and per-unit consistency) against the
 *     persisted row or the shared fork source, so a one-field patch can't land
 *     a 0 g flower or an out-of-spec beverage (audit H-1).
 *   - patch() refuses a product_type change on a sold product, in place or
 *     via fork (409 PRODUCT_TYPE_LOCKED).
 *   - remove() 404s when nothing was tombstoned (not owned).
 *   - forks keep the source's governed columns, cannot be re-activated once
 *     the source is taken down, and every write drops the cached menus of the
 *     stores listing the product (audit L-11, L-12).
 *   - new image keys must be strict-shape uploads within the size ceiling
 *     (audit L-10, L-16).
 * Repos are faked — pure unit tests, no DB.
 */
import { ConflictError, NotFoundError, ValidationError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import { CatalogCacheService } from '../../catalog-cache/catalog-cache.service.js';
import { MAX_IMAGE_BYTES } from '../../storage/dispensary-image-keys.js';
import { InMemoryImageStore } from '../../storage/in-memory-image-store.js';
import { UploadedImageKeysService } from '../../storage/uploaded-image-keys.service.js';
import { VendorProductsService } from './vendor-products.service.js';
import type { CatalogCacheStore } from '../../catalog-cache/catalog-cache-store.js';
import type {
  NewProduct,
  Product,
  ProductCategoriesRepository,
  ProductCategory,
  ProductsRepository,
  VendorProductUpdateResult,
} from '@dankdash/db';
import type { CreateVendorProductRequest } from './dto/vendor-product.dto.js';
import type { VendorContext } from '../../listings/vendor/vendor-context.types.js';

const DISP = '01935f3d-0000-7000-8000-0000000000d1';
const OTHER_DISP = '01935f3d-0000-7000-8000-0000000000d2';
const CATEGORY_ID = '01935f3d-0000-7000-8000-000000000010';
const PRODUCT_ID = '01935f3d-0000-7000-8000-000000000001';
const OBJ_A = '019a1b2c-3d4e-7f00-8abc-0123456789a1';
const OBJ_B = '019a1b2c-3d4e-7f00-8abc-0123456789a2';

function productKey(dispensaryId: string, objectId: string): string {
  return `dispensaries/${dispensaryId}/products/${objectId}.jpg`;
}

const CTX: VendorContext = {
  dispensaryId: DISP,
  userId: '01935f3d-0000-7000-8000-0000000000a1',
  staffRole: 'owner',
  staffMemberId: '01935f3d-0000-7000-8000-0000000000a2',
};

function makeProduct(overrides: Partial<Product> = {}): Product {
  const at = new Date('2026-01-01T00:00:00.000Z');
  return {
    id: PRODUCT_ID,
    categoryId: CATEGORY_ID,
    brand: 'Boreal Gold',
    name: 'House Blend 3.5g',
    description: null,
    productType: 'flower',
    strainType: 'hybrid',
    thcMgPerUnit: '700.000',
    cbdMgPerUnit: '0',
    weightGramsPerUnit: '3.500',
    servingCount: null,
    thcMgPerServing: null,
    imageKeys: [],
    searchVector: null,
    createdByDispensaryId: DISP,
    sourceProductId: null,
    effectsTags: [],
    flavorTags: [],
    isActive: true,
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
    ...overrides,
  };
}

function makeCreateBody(
  overrides: Partial<CreateVendorProductRequest> = {},
): CreateVendorProductRequest {
  return {
    categoryId: CATEGORY_ID,
    brand: 'Boreal Gold',
    name: 'House Blend 3.5g',
    productType: 'flower',
    strainType: 'hybrid',
    thcMgPerUnit: '700.000',
    weightGramsPerUnit: '3.500',
    ...overrides,
  };
}

class FakeProductsRepo implements Pick<
  ProductsRepository,
  | 'create'
  | 'listForDispensary'
  | 'findByIdForDispensary'
  | 'updateForDispensary'
  | 'softDeleteForDispensary'
  | 'findSharedListedByDispensary'
  | 'forkSharedProductForDispensary'
  | 'hasSales'
  | 'findById'
  | 'listDispensaryIdsListing'
> {
  public rows: Product[] = [];
  public soldIds = new Set<string>();

  hasSales(id: string): Promise<boolean> {
    return Promise.resolve(this.soldIds.has(id));
  }

  public listings: { id: string; dispensaryId: string; productId: string }[] = [];
  public createCalls: (Omit<NewProduct, 'id'> & { id?: string })[] = [];
  public updateCalls: { id: string; dispensaryId: string; patch: Partial<NewProduct> }[] = [];
  public forkCalls: {
    sourceProductId: string;
    dispensaryId: string;
    patch: Partial<NewProduct>;
  }[] = [];

  seed(p: Product): void {
    this.rows.push(p);
  }

  seedListing(id: string, dispensaryId: string, productId: string): void {
    this.listings.push({ id, dispensaryId, productId });
  }

  findById(id: string): Promise<Product | null> {
    return Promise.resolve(this.rows.find((r) => r.id === id) ?? null);
  }

  listDispensaryIdsListing(productIds: readonly string[]): Promise<readonly string[]> {
    return Promise.resolve([
      ...new Set(
        this.listings.filter((l) => productIds.includes(l.productId)).map((l) => l.dispensaryId),
      ),
    ]);
  }

  create(input: Omit<NewProduct, 'id'> & { id?: string }): Promise<Product> {
    this.createCalls.push(input);
    const row = makeProduct({
      categoryId: input.categoryId,
      brand: input.brand,
      name: input.name,
      productType: input.productType,
      strainType: input.strainType ?? null,
      thcMgPerUnit: input.thcMgPerUnit,
      imageKeys: input.imageKeys === undefined ? [] : [...input.imageKeys],
      createdByDispensaryId: input.createdByDispensaryId ?? null,
    });
    this.rows.push(row);
    return Promise.resolve(row);
  }

  listForDispensary(dispensaryId: string): Promise<readonly Product[]> {
    return Promise.resolve(
      this.rows.filter((r) => r.createdByDispensaryId === dispensaryId && r.deletedAt === null),
    );
  }

  findByIdForDispensary(id: string, dispensaryId: string): Promise<Product | null> {
    return Promise.resolve(
      this.rows.find(
        (r) => r.id === id && r.createdByDispensaryId === dispensaryId && r.deletedAt === null,
      ) ?? null,
    );
  }

  updateForDispensary(
    id: string,
    dispensaryId: string,
    patch: Partial<NewProduct>,
  ): Promise<VendorProductUpdateResult> {
    this.updateCalls.push({ id, dispensaryId, patch });
    const idx = this.rows.findIndex(
      (r) => r.id === id && r.createdByDispensaryId === dispensaryId && r.deletedAt === null,
    );
    const current = this.rows[idx];
    if (current === undefined) return Promise.resolve({ kind: 'not_found' });
    // Mirrors the repository's source check for a fork re-activation.
    const { sourceProductId } = current;
    if (sourceProductId !== null && patch.isActive === true) {
      const source = this.rows.find((r) => r.id === sourceProductId);
      if (source === undefined || !source.isActive || source.deletedAt !== null) {
        return Promise.resolve({ kind: 'source_withdrawn', sourceProductId });
      }
    }
    const next = { ...current, ...(patch as Partial<Product>) } as Product;
    this.rows[idx] = next;
    return Promise.resolve({ kind: 'updated', product: next });
  }

  softDeleteForDispensary(id: string, dispensaryId: string): Promise<boolean> {
    const row = this.rows.find(
      (r) => r.id === id && r.createdByDispensaryId === dispensaryId && r.deletedAt === null,
    );
    if (row === undefined) return Promise.resolve(false);
    row.deletedAt = new Date();
    return Promise.resolve(true);
  }

  findSharedListedByDispensary(id: string, dispensaryId: string): Promise<Product | null> {
    const row = this.rows.find(
      (r) => r.id === id && r.createdByDispensaryId === null && r.isActive && r.deletedAt === null,
    );
    if (row === undefined) return Promise.resolve(null);
    const listed = this.listings.some((l) => l.productId === id && l.dispensaryId === dispensaryId);
    return Promise.resolve(listed ? row : null);
  }

  forkSharedProductForDispensary(input: {
    sourceProductId: string;
    dispensaryId: string;
    patch: Partial<NewProduct>;
  }): Promise<{ product: Product; repointedListingCount: number } | null> {
    this.forkCalls.push(input);
    const callerListings = this.listings.filter(
      (l) => l.productId === input.sourceProductId && l.dispensaryId === input.dispensaryId,
    );
    if (callerListings.length === 0) return Promise.resolve(null);
    const source = this.rows.find(
      (r) =>
        r.id === input.sourceProductId &&
        r.createdByDispensaryId === null &&
        r.isActive &&
        r.deletedAt === null,
    );
    if (source === undefined) return Promise.resolve(null);
    const copy = makeProduct({
      ...source,
      ...(input.patch as Partial<Product>),
      id: `${source.id}-fork`,
      createdByDispensaryId: input.dispensaryId,
      sourceProductId: source.id,
    });
    this.rows.push(copy);
    for (const l of callerListings) l.productId = copy.id;
    return Promise.resolve({ product: copy, repointedListingCount: callerListings.length });
  }
}

class FakeCategoriesRepo implements Pick<ProductCategoriesRepository, 'findById'> {
  constructor(private readonly known: ReadonlySet<string>) {}
  findById(id: string): Promise<ProductCategory | null> {
    if (!this.known.has(id)) return Promise.resolve(null);
    return Promise.resolve({
      id,
      slug: 'flower',
      displayName: 'Flower',
      parentId: null,
      displayOrder: 0,
      iconKey: null,
    });
  }
}

class RecordingCacheStore implements CatalogCacheStore {
  public deleted: string[] = [];
  get(): Promise<unknown> {
    return Promise.resolve(null);
  }
  set(): Promise<void> {
    return Promise.resolve();
  }
  del(keys: readonly string[]): Promise<void> {
    this.deleted.push(...keys);
    return Promise.resolve();
  }
  menusDropped(): string[] {
    return this.deleted.map((k) => k.split(':').at(-1) ?? '').sort();
  }
}

function makeService(categories = new Set([CATEGORY_ID])): {
  svc: VendorProductsService;
  products: FakeProductsRepo;
  storage: InMemoryImageStore;
  cache: RecordingCacheStore;
} {
  const products = new FakeProductsRepo();
  const storage = new InMemoryImageStore();
  const cache = new RecordingCacheStore();
  const svc = new VendorProductsService(
    products as unknown as ProductsRepository,
    new FakeCategoriesRepo(categories) as unknown as ProductCategoriesRepository,
    new UploadedImageKeysService(storage.asR2Storage()),
    new CatalogCacheService(cache),
  );
  return { svc, products, storage, cache };
}

describe('VendorProductsService.get', () => {
  it('returns the full product when owned by the dispensary', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ description: 'Small-batch indoor.' }));

    const res = await svc.get(CTX, PRODUCT_ID);

    expect(res.id).toBe(PRODUCT_ID);
    expect(res.description).toBe('Small-batch indoor.');
    expect(res.labResults).toEqual([]);
  });

  it('404s a product owned by another tenant (or a global catalog product)', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: OTHER_DISP }));

    await expect(svc.get(CTX, PRODUCT_ID)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('404s a product that does not exist', async () => {
    const { svc } = makeService();

    await expect(svc.get(CTX, PRODUCT_ID)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('returns a SHARED catalog product the caller lists, flagged shared:true', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: null }));
    products.seedListing('01935f3d-0000-7000-8000-0000000000e1', DISP, PRODUCT_ID);

    const res = await svc.get(CTX, PRODUCT_ID);

    expect(res.id).toBe(PRODUCT_ID);
    expect(res.shared).toBe(true);
  });

  it('flags an owned product shared:false', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: DISP }));

    const res = await svc.get(CTX, PRODUCT_ID);

    expect(res.shared).toBe(false);
  });

  it('404s a SHARED catalog product the caller does not list', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: null }));
    // No listing seeded for CTX.dispensaryId.

    await expect(svc.get(CTX, PRODUCT_ID)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('VendorProductsService.create', () => {
  it('stamps created_by_dispensary_id from the context and returns the product', async () => {
    const { svc, products } = makeService();

    const res = await svc.create(CTX, makeCreateBody());

    expect(products.createCalls[0]?.createdByDispensaryId).toBe(DISP);
    expect(res.brand).toBe('Boreal Gold');
    expect(res.labResults).toEqual([]);
  });

  it('422s an unknown categoryId before the FK', async () => {
    const { svc } = makeService(new Set());
    await expect(svc.create(CTX, makeCreateBody())).rejects.toBeInstanceOf(ValidationError);
  });

  it('rejects an imageKey outside the dispensary prefix', async () => {
    const { svc } = makeService();
    const foreign = `dispensaries/${OTHER_DISP}/products/x.jpg`;
    await expect(svc.create(CTX, makeCreateBody({ imageKeys: [foreign] }))).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('accepts an uploaded imageKey minted under the dispensary prefix', async () => {
    const { svc, storage } = makeService();
    const owned = productKey(DISP, OBJ_A);
    storage.put(owned, 1024, 'image/jpeg');
    const res = await svc.create(CTX, makeCreateBody({ imageKeys: [owned] }));
    expect(res.imageKeys).toContain(owned);
  });

  it('rejects a percent-encoded traversal key under its own prefix', async () => {
    const { svc } = makeService();
    const sneaky = `dispensaries/${DISP}/products/%2e%2e/%2e%2e/${OTHER_DISP}/products/${OBJ_A}.jpg`;
    await expect(svc.create(CTX, makeCreateBody({ imageKeys: [sneaky] }))).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('rejects and deletes an oversized upload', async () => {
    const { svc, storage, products } = makeService();
    const owned = productKey(DISP, OBJ_A);
    storage.put(owned, MAX_IMAGE_BYTES + 1, 'image/jpeg');
    await expect(svc.create(CTX, makeCreateBody({ imageKeys: [owned] }))).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(storage.deleted).toEqual([owned]);
    expect(products.createCalls).toHaveLength(0);
  });
});

describe('VendorProductsService.list', () => {
  it('returns only this dispensary owned products', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ id: PRODUCT_ID, createdByDispensaryId: DISP }));
    products.seed(
      makeProduct({
        id: '01935f3d-0000-7000-8000-000000000002',
        createdByDispensaryId: OTHER_DISP,
      }),
    );

    const list = await svc.list(CTX);

    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(PRODUCT_ID);
  });
});

describe('VendorProductsService.patch', () => {
  it('rejects an empty body', async () => {
    const { svc } = makeService();
    await expect(svc.patch(CTX, PRODUCT_ID, {})).rejects.toBeInstanceOf(ValidationError);
  });

  it('404s a product owned by another tenant', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: OTHER_DISP }));
    await expect(svc.patch(CTX, PRODUCT_ID, { name: 'X' })).rejects.toBeInstanceOf(NotFoundError);
  });

  it('forwards only present fields for an owned product', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: DISP }));
    await svc.patch(CTX, PRODUCT_ID, { name: 'Renamed', thcMgPerUnit: '650.000' });
    expect(products.updateCalls[0]?.patch).toEqual({ name: 'Renamed', thcMgPerUnit: '650.000' });
  });

  it('re-checks the beverage serving cap against the persisted row on a one-field patch', async () => {
    const { svc, products } = makeService();
    products.seed(
      makeProduct({ productType: 'beverage', thcMgPerServing: '5.000', servingCount: 2 }),
    );
    // Patch only bumps servingCount past the cap; productType comes from the row.
    await expect(svc.patch(CTX, PRODUCT_ID, { servingCount: 3 })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('rejects flipping a product to beverage with >10mg THC/serving', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ thcMgPerServing: '25.000', servingCount: 1 }));
    await expect(svc.patch(CTX, PRODUCT_ID, { productType: 'beverage' })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('rejects an imageKey outside the dispensary prefix on patch', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct());
    await expect(
      svc.patch(CTX, PRODUCT_ID, { imageKeys: [`dispensaries/${OTHER_DISP}/products/x.jpg`] }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('rejects a patch that zeroes the weight of an owned flower product (H-1)', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct());
    await expect(
      svc.patch(CTX, PRODUCT_ID, { weightGramsPerUnit: '0.000' }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(products.updateCalls).toEqual([]);
  });

  it('rejects flipping a flower product to an edible with no THC', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ thcMgPerUnit: '0' }));
    await expect(svc.patch(CTX, PRODUCT_ID, { productType: 'edible' })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('refuses a product_type change on a sold owned product (409)', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct());
    products.soldIds.add(PRODUCT_ID);

    const err = await svc
      .patch(CTX, PRODUCT_ID, { productType: 'topical' })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).code).toBe('PRODUCT_TYPE_LOCKED');
    expect(products.updateCalls).toEqual([]);
  });

  it('allows a product_type change on an owned product that was never sold', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct());
    await svc.patch(CTX, PRODUCT_ID, { productType: 'preroll' });
    expect(products.updateCalls[0]?.patch).toEqual({ productType: 'preroll' });
  });

  it('lets a vendor retire an owned legacy 0 g flower without fixing its numbers', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ weightGramsPerUnit: '0.000' }));
    await svc.patch(CTX, PRODUCT_ID, { isActive: false });
    expect(products.updateCalls[0]?.patch).toEqual({ isActive: false });
  });

  it('refuses a rename that keeps an owned legacy 0 g flower live (422)', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ weightGramsPerUnit: '0.000' }));
    await expect(svc.patch(CTX, PRODUCT_ID, { name: 'Renamed' })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(products.updateCalls).toEqual([]);
  });
});

describe('VendorProductsService.patch — copy-on-write fork of a shared product', () => {
  const LISTING_A = '01935f3d-0000-7000-8000-0000000000e1';
  const LISTING_B = '01935f3d-0000-7000-8000-0000000000e2';

  it('forks a shared product the caller lists and returns the new copy (shared:false)', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: null, name: 'Shared Blend' }));
    products.seedListing(LISTING_A, DISP, PRODUCT_ID);

    const res = await svc.patch(CTX, PRODUCT_ID, { name: 'My Blend' });

    expect(products.forkCalls).toHaveLength(1);
    expect(products.forkCalls[0]?.patch).toEqual({ name: 'My Blend' });
    expect(res.id).not.toBe(PRODUCT_ID);
    expect(res.name).toBe('My Blend');
    expect(res.shared).toBe(false);
  });

  it('repoints every one of the callers listings onto the fork', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: null }));
    products.seedListing(LISTING_A, DISP, PRODUCT_ID);
    products.seedListing(LISTING_B, DISP, PRODUCT_ID);
    // Another dispensary's listing for the same shared product stays put.
    products.seedListing('01935f3d-0000-7000-8000-0000000000e3', OTHER_DISP, PRODUCT_ID);

    const res = await svc.patch(CTX, PRODUCT_ID, { brand: 'Mine' });

    const callerListings = products.listings.filter((l) => l.dispensaryId === DISP);
    expect(callerListings.every((l) => l.productId === res.id)).toBe(true);
    const otherListing = products.listings.find((l) => l.dispensaryId === OTHER_DISP);
    expect(otherListing?.productId).toBe(PRODUCT_ID);
  });

  it('404s when the caller neither owns nor lists the product (no fork)', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: null }));
    // No listing for CTX.dispensaryId.

    await expect(svc.patch(CTX, PRODUCT_ID, { name: 'X' })).rejects.toBeInstanceOf(NotFoundError);
    expect(products.forkCalls).toHaveLength(0);
  });

  it('rejects a fork that would exceed the beverage serving cap (Minn. Stat. § 342.46)', async () => {
    const { svc, products } = makeService();
    products.seed(
      makeProduct({
        createdByDispensaryId: null,
        productType: 'beverage',
        thcMgPerServing: '5.000',
        servingCount: 2,
      }),
    );
    products.seedListing(LISTING_A, DISP, PRODUCT_ID);

    await expect(svc.patch(CTX, PRODUCT_ID, { servingCount: 3 })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(products.forkCalls).toHaveLength(0);
  });

  it('rejects a fork that would zero the weight of a shared flower product (H-1)', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: null }));
    products.seedListing(LISTING_A, DISP, PRODUCT_ID);

    await expect(svc.patch(CTX, PRODUCT_ID, { weightGramsPerUnit: '0' })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(products.forkCalls).toHaveLength(0);
  });

  it('refuses a fork that changes the type of a sold shared product (409)', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: null }));
    products.seedListing(LISTING_A, DISP, PRODUCT_ID);
    products.soldIds.add(PRODUCT_ID);

    const err = await svc
      .patch(CTX, PRODUCT_ID, { productType: 'topical' })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).code).toBe('PRODUCT_TYPE_LOCKED');
    expect(products.forkCalls).toHaveLength(0);
  });

  it('still forks a sold shared product when the type is unchanged', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: null }));
    products.seedListing(LISTING_A, DISP, PRODUCT_ID);
    products.soldIds.add(PRODUCT_ID);

    await svc.patch(CTX, PRODUCT_ID, { name: 'Renamed fork' });
    expect(products.forkCalls).toHaveLength(1);
  });

  it('carries inherited foreign imageKeys from the shared source onto the fork', async () => {
    const { svc, products, storage } = makeService();
    const inherited = `dispensaries/${OTHER_DISP}/products/seed.jpg`;
    products.seed(makeProduct({ createdByDispensaryId: null, imageKeys: [inherited] }));
    products.seedListing(LISTING_A, DISP, PRODUCT_ID);

    const owned = productKey(DISP, OBJ_B);
    storage.put(owned, 2048, 'image/jpeg');
    const res = await svc.patch(CTX, PRODUCT_ID, { imageKeys: [inherited, owned] });

    expect(res.imageKeys).toEqual([inherited, owned]);
  });

  it('rejects a new foreign imageKey not present on the shared source', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: null, imageKeys: [] }));
    products.seedListing(LISTING_A, DISP, PRODUCT_ID);

    await expect(
      svc.patch(CTX, PRODUCT_ID, {
        imageKeys: [`dispensaries/${OTHER_DISP}/products/forged.jpg`],
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(products.forkCalls).toHaveLength(0);
  });
});

describe('VendorProductsService.remove', () => {
  it('404s when nothing was tombstoned (not owned)', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: OTHER_DISP }));
    await expect(svc.remove(CTX, PRODUCT_ID)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('soft-deletes an owned product', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: DISP }));
    await svc.remove(CTX, PRODUCT_ID);
    expect(products.rows[0]?.deletedAt).not.toBeNull();
  });
});

describe('VendorProductsService — fork governance (audit L-11)', () => {
  const LISTING_A = '01935f3d-0000-7000-8000-0000000000e1';
  const SOURCE_ID = '01935f3d-0000-7000-8000-0000000000f1';

  it('rejects a fork-and-patch that changes a governed potency column', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: null }));
    products.seedListing(LISTING_A, DISP, PRODUCT_ID);

    await expect(svc.patch(CTX, PRODUCT_ID, { thcMgPerUnit: '900.000' })).rejects.toMatchObject({
      details: { governedColumns: ['thcMgPerUnit'] },
    });
    expect(products.forkCalls).toHaveLength(0);
  });

  it('accepts a governed column re-sent with an equal decimal value', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: null, thcMgPerUnit: '700.000' }));
    products.seedListing(LISTING_A, DISP, PRODUCT_ID);

    const res = await svc.patch(CTX, PRODUCT_ID, { thcMgPerUnit: '700', name: 'Mine' });

    expect(res.name).toBe('Mine');
    // The governed value is copied from the source, not the request.
    expect(res.thcMgPerUnit).toBe('700.000');
    expect(products.forkCalls[0]?.patch).toEqual({ name: 'Mine' });
  });

  it('never writes governed columns on an owned fork, even when unchanged', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ id: SOURCE_ID, createdByDispensaryId: null }));
    products.seed(makeProduct({ sourceProductId: SOURCE_ID }));

    await svc.patch(CTX, PRODUCT_ID, {
      thcMgPerUnit: '700.000',
      productType: 'flower',
      weightGramsPerUnit: '3.5',
      name: 'Renamed',
    });

    expect(products.updateCalls).toHaveLength(1);
    expect(products.updateCalls[0]?.patch).toEqual({ name: 'Renamed' });
  });

  it('rejects changing productType on an owned fork', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ sourceProductId: SOURCE_ID }));

    await expect(svc.patch(CTX, PRODUCT_ID, { productType: 'edible' })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(products.updateCalls).toHaveLength(0);
  });

  it('lets an owned non-fork product edit its own potency', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct());
    await svc.patch(CTX, PRODUCT_ID, { thcMgPerUnit: '650.000' });
    expect(products.updateCalls).toHaveLength(1);
  });

  it('refuses to re-activate a fork whose source was taken down', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ id: SOURCE_ID, createdByDispensaryId: null, isActive: false }));
    products.seed(makeProduct({ sourceProductId: SOURCE_ID, isActive: false }));

    await expect(svc.patch(CTX, PRODUCT_ID, { isActive: true })).rejects.toThrow(
      /withdrawn from the shared catalog/u,
    );
  });

  it('re-activates a fork whose source is live', async () => {
    const { svc, products } = makeService();
    products.seed(makeProduct({ id: SOURCE_ID, createdByDispensaryId: null }));
    products.seed(makeProduct({ sourceProductId: SOURCE_ID, isActive: false }));

    const res = await svc.patch(CTX, PRODUCT_ID, { isActive: true });

    expect(res.id).toBe(PRODUCT_ID);
  });
});

describe('VendorProductsService — menu cache invalidation (audit L-12)', () => {
  const LISTING_A = '01935f3d-0000-7000-8000-0000000000e1';

  it('drops the menus of every store listing an owned product on patch', async () => {
    const { svc, products, cache } = makeService();
    products.seed(makeProduct());
    products.seedListing(LISTING_A, DISP, PRODUCT_ID);

    await svc.patch(CTX, PRODUCT_ID, { name: 'Renamed' });

    expect(cache.menusDropped()).toEqual([DISP]);
  });

  it('drops the caller menu after a fork', async () => {
    const { svc, products, cache } = makeService();
    products.seed(makeProduct({ createdByDispensaryId: null }));
    products.seedListing(LISTING_A, DISP, PRODUCT_ID);

    await svc.patch(CTX, PRODUCT_ID, { name: 'Mine' });

    expect(cache.menusDropped()).toEqual([DISP]);
  });

  it('drops listing menus on remove, and nothing when the remove 404s', async () => {
    const { svc, products, cache } = makeService();
    products.seed(makeProduct());
    products.seedListing(LISTING_A, DISP, PRODUCT_ID);

    await svc.remove(CTX, PRODUCT_ID);
    expect(cache.menusDropped()).toEqual([DISP]);

    await expect(svc.remove(CTX, PRODUCT_ID)).rejects.toBeInstanceOf(NotFoundError);
    expect(cache.menusDropped()).toEqual([DISP]);
  });
});
