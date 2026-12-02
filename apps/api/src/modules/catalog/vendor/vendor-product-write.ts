/**
 * Shared vendor product-write helpers.
 *
 * Two write paths author a vendor-owned product from the same request shape:
 * `VendorProductsService.create` (the standalone product surface) and
 * `VendorListingsService.createWithProduct` (the combined "add a menu item"
 * surface that creates a product and its listing in one transaction). These
 * pure helpers are the single source for the column mapping, the
 * category-existence pre-flight, and the image-key ownership guard so the two
 * paths cannot drift apart.
 *
 * Compliance note: catalog admission (positive weight / THC for capped types,
 * the beverage caps and per-unit consistency — ../product-admission.ts) is NOT
 * re-checked here. The create request schema (`CreateProductRequestSchema`)
 * runs it in a superRefine and is reused verbatim by every vendor create DTO,
 * so admission validation stays single-sourced at the boundary.
 */
import { type NewProduct, type ProductCategoriesRepository } from '@dankdash/db';
import { ValidationError } from '@dankdash/types';
import { isProductImageKeyOwnedBy } from './vendor-product-image-keys.js';
import type { CreateVendorProductRequest } from './dto/vendor-product.dto.js';

/**
 * Maps a validated create request onto the `products` insert columns. Fields
 * with DB defaults (cbd/weight potency, image/effect/flavor arrays) are omitted
 * when absent so the column defaults fire rather than being pinned to a value.
 * `createdByDispensaryId` is derived from the request's dispensary context —
 * never from the body — which is what makes the product vendor-owned.
 */
export function toNewProductColumns(
  dispensaryId: string,
  body: CreateVendorProductRequest,
): Omit<NewProduct, 'id'> {
  return {
    categoryId: body.categoryId,
    brand: body.brand,
    name: body.name,
    description: body.description ?? null,
    productType: body.productType,
    strainType: body.strainType ?? null,
    thcMgPerUnit: body.thcMgPerUnit,
    ...(body.cbdMgPerUnit !== undefined ? { cbdMgPerUnit: body.cbdMgPerUnit } : {}),
    ...(body.weightGramsPerUnit !== undefined
      ? { weightGramsPerUnit: body.weightGramsPerUnit }
      : {}),
    servingCount: body.servingCount ?? null,
    thcMgPerServing: body.thcMgPerServing ?? null,
    ...(body.imageKeys !== undefined ? { imageKeys: [...body.imageKeys] } : {}),
    ...(body.effectsTags !== undefined ? { effectsTags: [...body.effectsTags] } : {}),
    ...(body.flavorTags !== undefined ? { flavorTags: [...body.flavorTags] } : {}),
    createdByDispensaryId: dispensaryId,
  };
}

/**
 * Rejects any imageKey that does not sit under this dispensary's own R2 prefix,
 * so a vendor cannot bind its product to another tenant's (or the admin
 * catalog's) uploaded objects. The presign endpoint only ever mints keys under
 * this prefix, so a legitimate round-trip always passes.
 */
export function assertProductImageKeysOwned(dispensaryId: string, keys: readonly string[]): void {
  const foreign = keys.filter((key) => !isProductImageKeyOwnedBy(dispensaryId, key));
  if (foreign.length > 0) {
    throw new ValidationError('imageKeys must reference objects uploaded under this dispensary', {
      dispensaryId,
      foreign,
    });
  }
}

/**
 * Like {@link assertProductImageKeysOwned} but also admits any key already on a
 * baseline row. The baseline is the persisted product on an owned patch, or the
 * shared source product on a copy-on-write fork. A vendor editing a forked (or
 * about-to-be-forked) product keeps the inherited catalog photos — which live
 * under the admin/seed or another store's R2 namespace — while any NEW key must
 * still sit under its own prefix. Inherited keys are trustworthy: they can only
 * originate from a shared catalog product, never from vendor-supplied input.
 */
export function assertProductImageKeysAllowed(
  dispensaryId: string,
  keys: readonly string[],
  baselineKeys: readonly string[],
): void {
  const inherited = new Set(baselineKeys);
  const foreign = keys.filter(
    (key) => !isProductImageKeyOwnedBy(dispensaryId, key) && !inherited.has(key),
  );
  if (foreign.length > 0) {
    throw new ValidationError('imageKeys must reference objects uploaded under this dispensary', {
      dispensaryId,
      foreign,
    });
  }
}

/**
 * Pre-flights the category FK so a bad `categoryId` surfaces as a typed 422
 * rather than a generic DB constraint 500. Category rows are global (not
 * tenant-scoped), so this read does not need the dispensary transaction scope.
 */
export async function assertProductCategoryExists(
  categories: ProductCategoriesRepository,
  categoryId: string,
): Promise<void> {
  const category = await categories.findById(categoryId);
  if (category === null) {
    throw new ValidationError('categoryId references a category that does not exist', {
      categoryId,
    });
  }
}
