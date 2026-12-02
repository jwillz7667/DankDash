/**
 * Catalog admission rules shared by every product write path: admin create
 * and patch, vendor create and patch, the vendor copy-on-write fork, and the
 * combined "add a menu item" create in the listings module.
 *
 * The rules themselves live in `@dankdash/compliance`
 * (`productPotencyViolations`) so catalog admission and the engine's
 * product-provenance rule can never disagree (audit H-1):
 *
 *   - flower / preroll / infused_preroll / vape / concentrate: weight > 0
 *   - edible / tincture / beverage: THC > 0
 *   - beverage: ≤ 10 mg/serving, ≤ 2 servings, both present, and
 *     thcMgPerUnit = thcMgPerServing × servingCount
 *   - nothing negative
 *
 * Migration 0027 enforces the same invariants as DB CHECK constraints; this
 * module exists so the caller gets a specific 422 instead of a 500.
 *
 * It also owns the product_type lock: once any order line was sold through a
 * listing of a product, its type cannot change (409 PRODUCT_TYPE_LOCKED).
 * The DB triggers from migration 0027 are the backstop.
 */
import {
  productPotencyViolations,
  type ProductPotencyViolation,
  type ProductType,
} from '@dankdash/compliance';
import { ConflictError, ValidationError } from '@dankdash/types';
import { Decimal } from 'decimal.js';
import type { Product, ProductsRepository } from '@dankdash/db';
import type { z } from 'zod';

/**
 * The admission-relevant columns of a product as they will be persisted.
 * Numeric columns are the decimal strings the DTOs and drizzle use.
 * `weightGramsPerUnit` undefined = the column default ('0') will apply.
 */
export interface ProductAdmissionFields {
  readonly productType: ProductType;
  readonly weightGramsPerUnit?: string | undefined;
  readonly thcMgPerUnit: string;
  readonly thcMgPerServing: string | null;
  readonly servingCount: number | null;
}

/** The subset of a create/patch body that bears on admission. */
export interface ProductAdmissionPatch {
  readonly productType?: ProductType | undefined;
  readonly weightGramsPerUnit?: string | undefined;
  readonly thcMgPerUnit?: string | undefined;
  readonly thcMgPerServing?: string | null | undefined;
  readonly servingCount?: number | null | undefined;
}

const VIOLATION_FIELD: Readonly<Record<ProductPotencyViolation['reason'], string>> = {
  weight_not_positive: 'weightGramsPerUnit',
  weight_negative: 'weightGramsPerUnit',
  thc_not_positive: 'thcMgPerUnit',
  thc_negative: 'thcMgPerUnit',
  beverage_thc_per_serving_missing: 'thcMgPerServing',
  beverage_potency_exceeds_cap: 'thcMgPerServing',
  beverage_serving_count_missing: 'servingCount',
  beverage_servings_exceeds_cap: 'servingCount',
  beverage_unit_thc_mismatch: 'thcMgPerUnit',
};

/** Human-readable message per violation; caps are read from the constants. */
export function admissionViolationMessage(violation: ProductPotencyViolation): string {
  switch (violation.reason) {
    case 'weight_not_positive':
      return 'This product type counts toward a gram limit, so weightGramsPerUnit must be greater than 0';
    case 'thc_not_positive':
      return 'This product type counts toward the THC limit, so thcMgPerUnit must be greater than 0';
    case 'weight_negative':
      return 'weightGramsPerUnit cannot be negative';
    case 'thc_negative':
      return 'thcMgPerUnit cannot be negative';
    case 'beverage_thc_per_serving_missing':
      return 'Beverages must declare thcMgPerServing';
    case 'beverage_potency_exceeds_cap':
      return `Beverages cannot exceed ${violation.cap.toString()}mg THC per serving`;
    case 'beverage_serving_count_missing':
      return 'Beverages must declare servingCount';
    case 'beverage_servings_exceeds_cap':
      return `Beverages cannot exceed ${violation.cap.toString()} servings per container`;
    case 'beverage_unit_thc_mismatch':
      return `Beverage thcMgPerUnit must equal thcMgPerServing × servingCount (${violation.expected.toString()})`;
  }
}

/** Every admission violation for the fields as they will be persisted. */
export function productAdmissionViolations(
  fields: ProductAdmissionFields,
): readonly ProductPotencyViolation[] {
  return productPotencyViolations({
    productType: fields.productType,
    weightGramsPerUnit: new Decimal(fields.weightGramsPerUnit ?? '0'),
    thcMgPerUnit: new Decimal(fields.thcMgPerUnit),
    thcMgPerServing: fields.thcMgPerServing === null ? null : new Decimal(fields.thcMgPerServing),
    servingCount: fields.servingCount,
  });
}

/**
 * Zod `superRefine` body for a complete create request: reports each
 * violation as an issue on the field it concerns, so nestjs-zod returns a 422
 * that points at the right input.
 */
export function refineProductAdmission(fields: ProductAdmissionFields, ctx: z.RefinementCtx): void {
  for (const violation of productAdmissionViolations(fields)) {
    ctx.addIssue({
      code: 'custom',
      message: admissionViolationMessage(violation),
      path: [VIOLATION_FIELD[violation.reason]],
      params: { reason: violation.reason },
    });
  }
}

/** Overlay a patch on a persisted (or source) product. */
export function mergeAdmissionFields(
  base: Pick<
    Product,
    'productType' | 'weightGramsPerUnit' | 'thcMgPerUnit' | 'thcMgPerServing' | 'servingCount'
  >,
  patch: ProductAdmissionPatch,
): ProductAdmissionFields {
  return {
    productType: patch.productType ?? base.productType,
    weightGramsPerUnit: patch.weightGramsPerUnit ?? base.weightGramsPerUnit,
    thcMgPerUnit: patch.thcMgPerUnit ?? base.thcMgPerUnit,
    thcMgPerServing:
      patch.thcMgPerServing !== undefined ? patch.thcMgPerServing : base.thcMgPerServing,
    servingCount: patch.servingCount !== undefined ? patch.servingCount : base.servingCount,
  };
}

/**
 * Throw a 422 ValidationError listing every violation when the merged product
 * would not be admissible.
 */
export function assertProductAdmissible(fields: ProductAdmissionFields, productId?: string): void {
  const violations = productAdmissionViolations(fields);
  const first = violations[0];
  if (first === undefined) return;
  throw new ValidationError(admissionViolationMessage(first), {
    ...(productId !== undefined ? { productId } : {}),
    productType: fields.productType,
    violations: violations.map((v) => ({
      ...v,
      field: VIOLATION_FIELD[v.reason],
      message: admissionViolationMessage(v),
    })),
  });
}

/**
 * Admission check for an in-place patch: runs the rules on the merged
 * (persisted + patch) product whenever the patch touches an admission field.
 * A patch that touches none of them (rename, retire via isActive, images) is
 * let through even on a legacy row that predates the rules, so an operator
 * can always deactivate a bad SKU; the compliance engine keeps such a row
 * unsellable until its numbers are fixed.
 */
export function assertPatchedProductAdmissible(
  existing: Pick<
    Product,
    | 'id'
    | 'productType'
    | 'weightGramsPerUnit'
    | 'thcMgPerUnit'
    | 'thcMgPerServing'
    | 'servingCount'
  >,
  patch: ProductAdmissionPatch,
): void {
  const touches =
    patch.productType !== undefined ||
    patch.weightGramsPerUnit !== undefined ||
    patch.thcMgPerUnit !== undefined ||
    patch.thcMgPerServing !== undefined ||
    patch.servingCount !== undefined;
  if (!touches) return;
  assertProductAdmissible(mergeAdmissionFields(existing, patch), existing.id);
}

/**
 * Reject a product_type change on a product that has already been sold
 * (409 PRODUCT_TYPE_LOCKED). A sold product keeps its type for life; to sell
 * it as another type, create a new product.
 */
export async function assertProductTypeChangeAllowed(
  products: ProductsRepository,
  existing: Pick<Product, 'id' | 'productType'>,
  nextType: ProductType | undefined,
): Promise<void> {
  if (nextType === undefined || nextType === existing.productType) return;
  if (await products.hasSales(existing.id)) {
    throw new ConflictError(
      'PRODUCT_TYPE_LOCKED',
      'This product has been sold, so its product type can no longer change. Create a new product instead.',
      { productId: existing.id, productType: existing.productType, requestedType: nextType },
    );
  }
}
