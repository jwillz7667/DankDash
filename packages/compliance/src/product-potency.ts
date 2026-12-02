/**
 * Product potency / weight admissibility.
 *
 * The per-transaction caps (Minn. Stat. § 342.27, subd. (c)) are computed by
 * summing stored per-unit values: grams for the flower and concentrate caps,
 * mg THC for the edible cap. A capped product whose counted quantity is zero
 * therefore escapes its cap entirely — 9,999 units of a "0 g" flower SKU sum
 * to 0 g. This module is the single definition of what a product must carry
 * for the caps to be meaningful:
 *
 *   - flower / preroll / infused_preroll / vape / concentrate:
 *       `weightGramsPerUnit > 0`
 *   - edible / tincture / beverage:
 *       `thcMgPerUnit > 0`
 *   - beverage (Minn. Stat. § 342.27, subd. (e)):
 *       `thcMgPerServing` present and ≤ 10 mg,
 *       `servingCount` present and ≤ 2,
 *       `thcMgPerUnit === thcMgPerServing × servingCount`
 *       (the edible cap sums `thcMgPerUnit`, so it must be the whole
 *       container's THC, not a free-standing number)
 *   - every type: no negative weight or THC.
 *
 * Two callers use it and must agree:
 *   - catalog admission (admin and vendor product create/patch/fork) rejects
 *     an inadmissible product with a 422;
 *   - the engine's product-provenance rule re-runs it on every cart line and
 *     fails closed, so bad data that predates admission (or bypasses it) can
 *     never be sold.
 *
 * The same invariants are also DB CHECK constraints on `products`
 * (migration 0027).
 */
import { Decimal } from 'decimal.js';
import { capCategoryFor } from './cart-math.js';
import { MN_BEVERAGE_LIMITS } from './constants.js';
import type { ProductType } from './types.js';

const ZERO = new Decimal(0);

export interface ProductPotencyInput {
  readonly productType: ProductType;
  readonly weightGramsPerUnit: Decimal;
  readonly thcMgPerUnit: Decimal;
  readonly thcMgPerServing: Decimal | null;
  readonly servingCount: number | null;
}

export type ProductPotencyViolation =
  | { readonly reason: 'weight_not_positive'; readonly value: number }
  | { readonly reason: 'thc_not_positive'; readonly value: number }
  | { readonly reason: 'weight_negative'; readonly value: number }
  | { readonly reason: 'thc_negative'; readonly value: number }
  | { readonly reason: 'beverage_thc_per_serving_missing' }
  | {
      readonly reason: 'beverage_potency_exceeds_cap';
      readonly value: number;
      readonly cap: number;
    }
  | { readonly reason: 'beverage_serving_count_missing' }
  | {
      readonly reason: 'beverage_servings_exceeds_cap';
      readonly value: number;
      readonly cap: number;
    }
  | {
      readonly reason: 'beverage_unit_thc_mismatch';
      readonly value: number;
      readonly expected: number;
    };

export type ProductPotencyViolationReason = ProductPotencyViolation['reason'];

/**
 * Every reason the product fails admission, in a stable order. Empty array =
 * admissible.
 */
export function productPotencyViolations(
  input: ProductPotencyInput,
): readonly ProductPotencyViolation[] {
  const violations: ProductPotencyViolation[] = [];
  const category = capCategoryFor(input.productType);

  if (category === 'flower' || category === 'concentrate') {
    if (input.weightGramsPerUnit.lessThanOrEqualTo(ZERO)) {
      violations.push({
        reason: 'weight_not_positive',
        value: input.weightGramsPerUnit.toNumber(),
      });
    }
  } else if (input.weightGramsPerUnit.lessThan(ZERO)) {
    violations.push({ reason: 'weight_negative', value: input.weightGramsPerUnit.toNumber() });
  }

  if (category === 'edibleThc') {
    if (input.thcMgPerUnit.lessThanOrEqualTo(ZERO)) {
      violations.push({ reason: 'thc_not_positive', value: input.thcMgPerUnit.toNumber() });
    }
  } else if (input.thcMgPerUnit.lessThan(ZERO)) {
    violations.push({ reason: 'thc_negative', value: input.thcMgPerUnit.toNumber() });
  }

  if (input.productType === 'beverage') {
    violations.push(...beverageViolations(input));
  }

  return violations;
}

function beverageViolations(input: ProductPotencyInput): readonly ProductPotencyViolation[] {
  const violations: ProductPotencyViolation[] = [];
  const perServing = input.thcMgPerServing;
  const servings = input.servingCount;

  if (perServing === null) {
    violations.push({ reason: 'beverage_thc_per_serving_missing' });
  } else if (perServing.greaterThan(MN_BEVERAGE_LIMITS.thcMgPerServingMax)) {
    violations.push({
      reason: 'beverage_potency_exceeds_cap',
      value: perServing.toNumber(),
      cap: MN_BEVERAGE_LIMITS.thcMgPerServingMax.toNumber(),
    });
  }

  if (servings === null) {
    violations.push({ reason: 'beverage_serving_count_missing' });
  } else if (servings > MN_BEVERAGE_LIMITS.servingsPerContainerMax) {
    violations.push({
      reason: 'beverage_servings_exceeds_cap',
      value: servings,
      cap: MN_BEVERAGE_LIMITS.servingsPerContainerMax,
    });
  }

  if (perServing !== null && servings !== null) {
    const expected = perServing.times(servings);
    if (!input.thcMgPerUnit.equals(expected)) {
      violations.push({
        reason: 'beverage_unit_thc_mismatch',
        value: input.thcMgPerUnit.toNumber(),
        expected: expected.toNumber(),
      });
    }
  }

  return violations;
}

/**
 * Human-readable explanation of a violation, shared by the API's 422 messages
 * and the vendor portal's form preview so the two always say the same thing.
 * Caps are read from the violation (which reads the constants), never
 * restated.
 */
export function productPotencyViolationMessage(violation: ProductPotencyViolation): string {
  switch (violation.reason) {
    case 'weight_not_positive':
      return 'This product type counts toward a gram limit, so its weight per unit must be greater than 0.';
    case 'thc_not_positive':
      return 'This product type counts toward the THC limit, so its THC per unit must be greater than 0.';
    case 'weight_negative':
      return 'Weight per unit cannot be negative.';
    case 'thc_negative':
      return 'THC per unit cannot be negative.';
    case 'beverage_thc_per_serving_missing':
      return 'Beverages must declare THC per serving.';
    case 'beverage_potency_exceeds_cap':
      return `Beverages cannot exceed ${violation.cap.toString()}mg THC per serving.`;
    case 'beverage_serving_count_missing':
      return 'Beverages must declare servings per container.';
    case 'beverage_servings_exceeds_cap':
      return `Beverages cannot exceed ${violation.cap.toString()} servings per container.`;
    case 'beverage_unit_thc_mismatch':
      return `Beverage THC per unit must equal THC per serving × servings (${violation.expected.toString()}mg).`;
  }
}
