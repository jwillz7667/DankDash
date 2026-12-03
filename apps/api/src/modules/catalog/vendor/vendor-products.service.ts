/**
 * Vendor write-side service for dispensary-authored products.
 *
 *   list(ctx)            — every product this dispensary owns (newest first)
 *   create(ctx, body)    — author a new product owned by ctx.dispensaryId
 *   patch(ctx, id, body) — edit one of its own products (404 if not owned)
 *   remove(ctx, id)      — soft-delete one of its own products
 *
 * This is the vendor-scoped twin of AdminProductsService. The crucial
 * differences, all enforced server-side:
 *
 *   - OWNERSHIP. Every write sets / filters on `created_by_dispensary_id =
 *     ctx.dispensaryId` (the *ForDispensary repo methods). A product owned by
 *     another tenant — or an admin-catalog row (NULL owner) — is invisible
 *     here: reads/updates/deletes return null and surface as 404, never
 *     distinguishing "missing" from "not yours". A vendor can therefore never
 *     mutate the shared global catalog.
 *   - IMAGES. Every NEW imageKey must be a strict-shape key minted under the
 *     dispensary's own prefix and an uploaded object within the size ceiling
 *     (UploadedImageKeysService), mirroring listing-image validation; a forged
 *     key for another store's objects is a 422.
 *   - GOVERNANCE. A fork (copy of a shared catalog product) keeps the source's
 *     potency and product type; admin corrections and takedowns cascade to it,
 *     so a vendor can neither diverge those columns nor re-activate a fork
 *     whose source was taken down (audit L-11). A diverging value is a 422
 *     here; the governed columns are then dropped from the write itself, and
 *     the re-activation check runs under a lock on the source in the
 *     repository, so neither can race a concurrent admin correction.
 *   - CACHE. Every write drops the cached menus of the dispensaries listing the
 *     product, so the public menu never serves the pre-edit row (audit L-12).
 *   - COMPLIANCE. The create/patch Zod schemas carry the same beverage refines
 *     as the admin catalog (≤10 mg THC/serving, ≤2 servings/container). For
 *     partial patches the refine only sees the fields present, so
 *     {@link assertBeverageInvariants} re-checks the merged result against the
 *     persisted row — a vendor cannot flip productType→beverage or bump a
 *     serving count past the statutory cap with a one-field patch. Potency and
 *     weight non-negativity remain enforced by the DB CHECK constraints.
 */
import {
  ProductCategoriesRepository,
  ProductsRepository,
  omitGovernedColumns,
  type NewProduct,
  type Product,
} from '@dankdash/db';
import { NotFoundError, ValidationError } from '@dankdash/types';
import { Injectable } from '@nestjs/common';
import { CatalogCacheService } from '../../catalog-cache/catalog-cache.service.js';
import { UploadedImageKeysService } from '../../storage/uploaded-image-keys.service.js';
import { BEVERAGE_LIMITS } from '../admin/dto/index.js';
import {
  PRODUCT_IMAGE_FAMILIES,
  assertGovernedColumnsUnchanged,
  assertProductCategoryExists,
  toNewProductColumns,
} from './vendor-product-write.js';
import type {
  CreateVendorProductRequest,
  PatchVendorProductRequest,
  VendorProductResponse,
} from './dto/vendor-product.dto.js';
import type { VendorContext } from '../../listings/vendor/vendor-context.types.js';

@Injectable()
export class VendorProductsService {
  constructor(
    private readonly products: ProductsRepository,
    private readonly categories: ProductCategoriesRepository,
    private readonly images: UploadedImageKeysService,
    private readonly cache: CatalogCacheService,
  ) {}

  async list(ctx: VendorContext): Promise<readonly VendorProductResponse[]> {
    const rows = await this.products.listForDispensary(ctx.dispensaryId);
    return rows.map((row) => projectProduct(row, false));
  }

  /**
   * Single product with every field, for the unified portal Menu editor to
   * hydrate the full product form (the menu list carries only a compact product
   * summary). Two shapes are addressable here:
   *
   *   - a product this dispensary OWNS → `shared: false`;
   *   - a SHARED admin-catalog product the dispensary merely lists →
   *     `shared: true`. The editor presents it as editable; the first edit
   *     forks a private copy (see {@link patch}).
   *
   * Anything else — another tenant's product, a shared product this store does
   * not list, a tombstone — is a 404, so a probe cannot tell "missing" from
   * "not reachable by you".
   */
  async get(ctx: VendorContext, id: string): Promise<VendorProductResponse> {
    const owned = await this.products.findByIdForDispensary(id, ctx.dispensaryId);
    if (owned !== null) return projectProduct(owned, false);

    const shared = await this.products.findSharedListedByDispensary(id, ctx.dispensaryId);
    if (shared !== null) return projectProduct(shared, true);

    throw new NotFoundError('Product', id);
  }

  async create(
    ctx: VendorContext,
    body: CreateVendorProductRequest,
  ): Promise<VendorProductResponse> {
    await assertProductCategoryExists(this.categories, body.categoryId);
    if (body.imageKeys !== undefined) {
      await this.images.assertBindable({
        dispensaryId: ctx.dispensaryId,
        field: 'imageKeys',
        keys: body.imageKeys,
        families: PRODUCT_IMAGE_FAMILIES,
      });
    }
    // A new product has no listings yet, so no cached menu can contain it.
    const row = await this.products.create(toNewProductColumns(ctx.dispensaryId, body));
    return projectProduct(row, false);
  }

  /**
   * Edit product-level fields. Ownership determines the write path, transparently:
   *
   *   - OWNED product → in-place update (`shared: false` response, same id).
   *   - SHARED catalog product this dispensary lists → copy-on-write FORK: a
   *     vendor-owned copy is created with the patch applied and the caller's
   *     listings are repointed onto it, all in one transaction. The response is
   *     the fork — a NEW product id, `shared: false`. The shared row and other
   *     dispensaries' menus are untouched. Callers must expect the id to change.
   *
   * A product the caller neither owns nor lists is a 404 (unchanged contract).
   */
  async patch(
    ctx: VendorContext,
    id: string,
    body: PatchVendorProductRequest,
  ): Promise<VendorProductResponse> {
    if (Object.keys(body).length === 0) {
      throw new ValidationError('Patch body must include at least one field', { productId: id });
    }

    const owned = await this.products.findByIdForDispensary(id, ctx.dispensaryId);
    if (owned !== null) return this.patchOwned(ctx, owned, body);

    const shared = await this.products.findSharedListedByDispensary(id, ctx.dispensaryId);
    if (shared !== null) return this.forkAndPatch(ctx, shared, body);

    throw new NotFoundError('Product', id);
  }

  private async patchOwned(
    ctx: VendorContext,
    existing: Product,
    body: PatchVendorProductRequest,
  ): Promise<VendorProductResponse> {
    if (body.categoryId !== undefined && body.categoryId !== existing.categoryId) {
      await assertProductCategoryExists(this.categories, body.categoryId);
    }
    assertBeverageInvariants(existing, body);
    const isFork = existing.sourceProductId !== null;
    // Validated against the row read above; the write below never carries the
    // governed columns of a fork (see ProductsRepository.updateForDispensary).
    if (isFork) assertGovernedColumnsUnchanged(existing, body);
    if (body.imageKeys !== undefined) {
      // Baseline = the persisted row, so a product forked earlier can retain the
      // inherited catalog photos while any new key must be this store's upload.
      await this.images.assertBindable({
        dispensaryId: ctx.dispensaryId,
        field: 'imageKeys',
        keys: body.imageKeys,
        families: PRODUCT_IMAGE_FAMILIES,
        baseline: existing.imageKeys,
      });
    }
    const patch = buildProductPatch(body);
    const result = await this.products.updateForDispensary(
      existing.id,
      ctx.dispensaryId,
      isFork ? omitGovernedColumns(patch) : patch,
    );
    if (result.kind === 'not_found') throw new NotFoundError('Product', existing.id);
    if (result.kind === 'source_withdrawn') {
      throw new ValidationError(
        'This product was withdrawn from the shared catalog and cannot be re-activated',
        { productId: existing.id, sourceProductId: result.sourceProductId },
      );
    }
    await this.invalidateMenusListing(existing.id);
    return projectProduct(result.product, false);
  }

  private async forkAndPatch(
    ctx: VendorContext,
    source: Product,
    body: PatchVendorProductRequest,
  ): Promise<VendorProductResponse> {
    if (body.categoryId !== undefined && body.categoryId !== source.categoryId) {
      await assertProductCategoryExists(this.categories, body.categoryId);
    }
    // The forked copy carries the beverage caps of the merged (source + patch)
    // result — a fork can never smuggle an out-of-spec beverage past the
    // statutory limits (also a hard DB CHECK on the products row).
    assertBeverageInvariants(source, body);
    assertGovernedColumnsUnchanged(source, body);
    if (body.imageKeys !== undefined) {
      // Baseline = the shared source's photos, so the vendor keeps the catalog
      // imagery it inherits while any newly-uploaded key must be its own upload.
      await this.images.assertBindable({
        dispensaryId: ctx.dispensaryId,
        field: 'imageKeys',
        keys: body.imageKeys,
        families: PRODUCT_IMAGE_FAMILIES,
        baseline: source.imageKeys,
      });
    }
    // Governed columns are validated above but never written: the fork copies
    // them from the source row it locks, so an admin correction committed
    // after our read of `source` still lands on the fork.
    const result = await this.products.forkSharedProductForDispensary({
      sourceProductId: source.id,
      dispensaryId: ctx.dispensaryId,
      patch: omitGovernedColumns(buildProductPatch(body)),
    });
    // null = the caller's listings were repointed by a concurrent fork between
    // the reachability read and the row lock; surface as 404 like any product
    // the caller no longer reaches.
    if (result === null) throw new NotFoundError('Product', source.id);
    // Only the caller's listings were repointed; other stores still list the
    // shared original, whose row is unchanged.
    await this.cache.invalidateMenus([ctx.dispensaryId]);
    return projectProduct(result.product, false);
  }

  async remove(ctx: VendorContext, id: string): Promise<void> {
    const deleted = await this.products.softDeleteForDispensary(id, ctx.dispensaryId);
    if (!deleted) throw new NotFoundError('Product', id);
    await this.invalidateMenusListing(id);
  }

  private async invalidateMenusListing(productId: string): Promise<void> {
    await this.cache.invalidateMenus(await this.products.listDispensaryIdsListing([productId]));
  }
}

/**
 * Re-check the beverage statutory caps against the merged (persisted + patch)
 * result. Mirrors AdminProductsService.enforceBeverageInvariants and shares the
 * same BEVERAGE_LIMITS constant, so the cap can never drift between the admin
 * and vendor write paths.
 */
function assertBeverageInvariants(existing: Product, patch: PatchVendorProductRequest): void {
  const nextType = patch.productType ?? existing.productType;
  if (nextType !== 'beverage') return;
  const nextThcPerServing =
    patch.thcMgPerServing !== undefined ? patch.thcMgPerServing : existing.thcMgPerServing;
  if (
    nextThcPerServing !== null &&
    Number.parseFloat(nextThcPerServing) > BEVERAGE_LIMITS.MAX_MG_PER_SERVING
  ) {
    throw new ValidationError(
      `Beverages cannot exceed ${BEVERAGE_LIMITS.MAX_MG_PER_SERVING}mg THC per serving`,
      { productId: existing.id, thcMgPerServing: nextThcPerServing },
    );
  }
  const nextServingCount =
    patch.servingCount !== undefined ? patch.servingCount : existing.servingCount;
  if (nextServingCount !== null && nextServingCount > BEVERAGE_LIMITS.MAX_SERVINGS) {
    throw new ValidationError(
      `Beverages cannot exceed ${BEVERAGE_LIMITS.MAX_SERVINGS} servings per container`,
      { productId: existing.id, servingCount: nextServingCount },
    );
  }
}

/**
 * Maps a validated patch request onto the products update columns, keeping only
 * the fields the request actually carries so a partial patch never overwrites an
 * absent field with a default. Shared by the in-place (owned) update and the
 * copy-on-write fork so the two paths apply an identical column mapping.
 */
function buildProductPatch(
  body: PatchVendorProductRequest,
): Partial<Omit<NewProduct, 'id' | 'createdAt' | 'createdByDispensaryId'>> {
  return {
    ...(body.categoryId !== undefined ? { categoryId: body.categoryId } : {}),
    ...(body.brand !== undefined ? { brand: body.brand } : {}),
    ...(body.name !== undefined ? { name: body.name } : {}),
    ...(body.description !== undefined ? { description: body.description } : {}),
    ...(body.productType !== undefined ? { productType: body.productType } : {}),
    ...(body.strainType !== undefined ? { strainType: body.strainType } : {}),
    ...(body.thcMgPerUnit !== undefined ? { thcMgPerUnit: body.thcMgPerUnit } : {}),
    ...(body.cbdMgPerUnit !== undefined ? { cbdMgPerUnit: body.cbdMgPerUnit } : {}),
    ...(body.weightGramsPerUnit !== undefined
      ? { weightGramsPerUnit: body.weightGramsPerUnit }
      : {}),
    ...(body.servingCount !== undefined ? { servingCount: body.servingCount } : {}),
    ...(body.thcMgPerServing !== undefined ? { thcMgPerServing: body.thcMgPerServing } : {}),
    ...(body.imageKeys !== undefined ? { imageKeys: [...body.imageKeys] } : {}),
    ...(body.effectsTags !== undefined ? { effectsTags: [...body.effectsTags] } : {}),
    ...(body.flavorTags !== undefined ? { flavorTags: [...body.flavorTags] } : {}),
    ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
  };
}

function projectProduct(product: Product, shared: boolean): VendorProductResponse {
  return {
    shared,
    id: product.id,
    categoryId: product.categoryId,
    brand: product.brand,
    name: product.name,
    description: product.description,
    productType: product.productType,
    strainType: product.strainType,
    thcMgPerUnit: product.thcMgPerUnit,
    cbdMgPerUnit: product.cbdMgPerUnit,
    weightGramsPerUnit: product.weightGramsPerUnit,
    servingCount: product.servingCount,
    thcMgPerServing: product.thcMgPerServing,
    imageKeys: product.imageKeys,
    effectsTags: product.effectsTags,
    flavorTags: product.flavorTags,
    createdAt: product.createdAt.toISOString(),
    updatedAt: product.updatedAt.toISOString(),
    // Vendors don't author COAs in this surface; lab results stay admin-owned.
    labResults: [],
  };
}
