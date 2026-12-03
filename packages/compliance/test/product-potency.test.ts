/**
 * Product admissibility (`productPotencyViolations`) as catalog admission
 * sees it, plus the shared violation messages used by the API and portal.
 */
import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  MN_BEVERAGE_LIMITS,
  productPotencyViolationMessage,
  productPotencyViolations,
  type ProductPotencyInput,
  type ProductPotencyViolation,
} from '../src/index.js';

function input(overrides: Partial<ProductPotencyInput>): ProductPotencyInput {
  return {
    productType: 'flower',
    weightGramsPerUnit: new Decimal('3.5'),
    thcMgPerUnit: new Decimal('700'),
    thcMgPerServing: null,
    servingCount: null,
    ...overrides,
  };
}

describe('productPotencyViolations', () => {
  it('admits a well-formed flower product', () => {
    expect(productPotencyViolations(input({}))).toEqual([]);
  });

  it('admits a beverage at the caps with consistent per-unit THC', () => {
    expect(
      productPotencyViolations(
        input({
          productType: 'beverage',
          weightGramsPerUnit: new Decimal('0'),
          thcMgPerUnit: new Decimal('20'),
          thcMgPerServing: new Decimal('10'),
          servingCount: 2,
        }),
      ),
    ).toEqual([]);
  });

  it('compares the beverage cap exactly (Decimal, not float)', () => {
    const reasons = productPotencyViolations(
      input({
        productType: 'beverage',
        thcMgPerUnit: new Decimal('10.000000000000000001'),
        thcMgPerServing: new Decimal('10.000000000000000001'),
        servingCount: 1,
      }),
    ).map((v) => v.reason);
    expect(reasons).toEqual(['beverage_potency_exceeds_cap']);
  });
});

describe('productPotencyViolationMessage', () => {
  const cases: readonly [ProductPotencyViolation, RegExp][] = [
    [{ reason: 'weight_not_positive', value: 0 }, /gram limit/u],
    [{ reason: 'thc_not_positive', value: 0 }, /THC limit/u],
    [{ reason: 'weight_negative', value: -1 }, /Weight per unit cannot be negative/u],
    [{ reason: 'thc_negative', value: -1 }, /THC per unit cannot be negative/u],
    [{ reason: 'beverage_thc_per_serving_missing' }, /THC per serving/u],
    [
      {
        reason: 'beverage_potency_exceeds_cap',
        value: 11,
        cap: MN_BEVERAGE_LIMITS.thcMgPerServingMax.toNumber(),
      },
      /cannot exceed 10mg THC per serving/u,
    ],
    [{ reason: 'beverage_serving_count_missing' }, /servings per container/u],
    [
      {
        reason: 'beverage_servings_exceeds_cap',
        value: 3,
        cap: MN_BEVERAGE_LIMITS.servingsPerContainerMax,
      },
      /cannot exceed 2 servings per container/u,
    ],
    [{ reason: 'beverage_unit_thc_mismatch', value: 1, expected: 20 }, /\(20mg\)/u],
  ];

  it.each(cases)('describes %o', (violation, pattern) => {
    expect(productPotencyViolationMessage(violation)).toMatch(pattern);
  });
});
