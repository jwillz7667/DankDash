/**
 * Shared vendor product-write helpers.
 *
 * Two write paths author a vendor-owned product from the same request shape:
 * `VendorProductsService.create` (the standalone product surface) and
 * `VendorListingsService.createWithProduct` (the combined "add a menu item"
 * surface that creates a product and its listing in one transaction). These
 * helpers are the single source for the column mapping, the category-existence
 * pre-flight, the product image families and the fork governance guard so the
 * paths cannot drift apart.
 *
 * Compliance note: catalog admission (positive weight / THC for capped types,
 * the beverage caps and per-unit consistency — ../product-admission.ts) is NOT
 * re-checked here. The create request schema (`CreateProductRequestSchema`)
 * runs it in a superRefine and is reused verbatim by every vendor create DTO,
 * so admission validation stays single-sourced at the boundary.
 */
import { type NewProduct, type Product, type ProductCategoriesRepository } from '@dankdash/db';
import { ValidationError } from '@dankdash/types';
import { Decimal } from 'decimal.js';
import type {
  CreateVendorProductRequest,
  PatchVendorProductRequest,
} from './dto/vendor-product.dto.js';
import type { ImageKeyFamily } from '../../storage/dispensary-image-keys.js';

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
 * Image families a vendor product may reference. A product may reuse the
 * dispensary's own listing or brand photos, so all three are allowed; every
 * NEW key must still be a strict-shape key under the caller's own dispensary
 * and pass the upload HEAD check (see UploadedImageKeysService).
 */
export const PRODUCT_IMAGE_FAMILIES: readonly ImageKeyFamily[] = ['products', 'listings', 'brand'];

/**
 * Reject a vendor edit that diverges a copy-on-write fork from its shared
 * source on a governed column (audit L-11). `baseline` is the shared source on
 * a fork-and-patch, or the persisted fork on a later patch (whose governed
 * columns mirror the source, because admin corrections cascade). Numeric
 * columns compare as decimals, so `"10"` and `"10.000"` are the same value.
 */
export function assertGovernedColumnsUnchanged(
  baseline: Product,
  patch: PatchVendorProductRequest,
): void {
  const changed: string[] = [];
  if (patch.productType !== undefined && patch.productType !== baseline.productType) {
    changed.push('productType');
  }
  if (patch.servingCount !== undefined && patch.servingCount !== baseline.servingCount) {
    changed.push('servingCount');
  }
  const decimals = [
    ['thcMgPerUnit', patch.thcMgPerUnit, baseline.thcMgPerUnit],
    ['cbdMgPerUnit', patch.cbdMgPerUnit, baseline.cbdMgPerUnit],
    ['weightGramsPerUnit', patch.weightGramsPerUnit, baseline.weightGramsPerUnit],
    ['thcMgPerServing', patch.thcMgPerServing, baseline.thcMgPerServing],
  ] as const;
  for (const [column, next, current] of decimals) {
    if (next === undefined) continue;
    const same =
      next === null || current === null ? next === current : new Decimal(next).eq(current);
    if (!same) changed.push(column);
  }
  if (changed.length > 0) {
    throw new ValidationError(
      'Potency and product type of a shared catalog product are governed by the catalog and cannot be changed',
      { productId: baseline.id, governedColumns: changed },
    );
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
