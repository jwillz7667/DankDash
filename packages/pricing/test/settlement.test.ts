/**
 * Settlement distribution + refund reversal unit tests (H-13, M-8).
 *
 * The cases that matter:
 *   - The distribution always sums to the order total, for either funder.
 *   - A dispensary-funded discount larger than subtotal - fee no longer makes
 *     the dispensary share negative (the old code threw and the settlement was
 *     lost); the platform absorbs the shortfall.
 *   - A refund reverses taxes, platform revenue and tip proportionally, the
 *     dispensary takes the remainder, and a series of partial refunds that
 *     adds up to the full charge reverses each leg exactly.
 */
import { InvariantError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import {
  allocateRefundReversal,
  computeSettlementDistribution,
  MAX_DISPENSARY_FUNDED_PERCENT,
  maxDispensaryFundedDiscountCents,
  type SettlementInput,
} from '../src/index.js';

const base: SettlementInput = {
  subtotalCents: 10_000,
  cannabisTaxCents: 1_000,
  salesTaxCents: 756,
  deliveryFeeCents: 500,
  driverTipCents: 300,
  discountCents: 0,
  discountFundedBy: null,
};

function orderTotal(input: SettlementInput): number {
  return (
    input.subtotalCents -
    input.discountCents +
    input.cannabisTaxCents +
    input.salesTaxCents +
    input.deliveryFeeCents +
    input.driverTipCents
  );
}

describe('computeSettlementDistribution', () => {
  it('splits an undiscounted order and sums to the total', () => {
    const dist = computeSettlementDistribution(base);
    expect(dist).toEqual({
      platformFeeCents: 1_500,
      dispensaryShareCents: 8_500,
      platformRevenueCents: 1_500,
      cannabisTaxCents: 1_000,
      salesTaxCents: 756,
      deliveryFeeCents: 500,
      driverTipCents: 300,
      driverPayoutCents: 800,
      dispensaryShortfallCents: 0,
      totalCents: orderTotal(base),
    });
  });

  it('charges a dispensary-funded discount to the dispensary', () => {
    const input = { ...base, discountCents: 2_000, discountFundedBy: 'dispensary' as const };
    const dist = computeSettlementDistribution(input);
    expect(dist.dispensaryShareCents).toBe(6_500);
    expect(dist.platformRevenueCents).toBe(1_500);
    expect(dist.totalCents).toBe(orderTotal(input));
  });

  it('treats a null funder as dispensary-funded', () => {
    const dist = computeSettlementDistribution({ ...base, discountCents: 100 });
    expect(dist.dispensaryShareCents).toBe(8_400);
  });

  it('charges a platform-funded discount to platform revenue, which may go negative', () => {
    const input = { ...base, discountCents: 2_000, discountFundedBy: 'platform' as const };
    const dist = computeSettlementDistribution(input);
    expect(dist.dispensaryShareCents).toBe(8_500);
    expect(dist.platformRevenueCents).toBe(-500);
    expect(dist.totalCents).toBe(orderTotal(input));
  });

  it('clamps an over-sized dispensary-funded discount instead of going negative (H-13)', () => {
    // 90% off: the dispensary share would be 10000 - 1500 - 9000 = -500.
    const input = { ...base, discountCents: 9_000, discountFundedBy: 'dispensary' as const };
    const dist = computeSettlementDistribution(input);
    expect(dist.dispensaryShareCents).toBe(0);
    expect(dist.dispensaryShortfallCents).toBe(500);
    expect(dist.platformRevenueCents).toBe(1_000);
    expect(dist.totalCents).toBe(orderTotal(input));
  });

  it('rejects non-integer or negative inputs', () => {
    expect(() => computeSettlementDistribution({ ...base, driverTipCents: -1 })).toThrow(
      InvariantError,
    );
    expect(() => computeSettlementDistribution({ ...base, salesTaxCents: 1.5 })).toThrow(
      InvariantError,
    );
  });
});

describe('maxDispensaryFundedDiscountCents', () => {
  it('is the subtotal less the platform fee', () => {
    expect(maxDispensaryFundedDiscountCents(10_000)).toBe(8_500);
    expect(maxDispensaryFundedDiscountCents(0)).toBe(0);
  });

  it('rejects a negative subtotal', () => {
    expect(() => maxDispensaryFundedDiscountCents(-1)).toThrow(InvariantError);
  });
});

describe('MAX_DISPENSARY_FUNDED_PERCENT', () => {
  it('is the whole percent left after the platform fee', () => {
    expect(MAX_DISPENSARY_FUNDED_PERCENT).toBe(85);
    expect(MAX_DISPENSARY_FUNDED_PERCENT).toBe(
      Math.floor(maxDispensaryFundedDiscountCents(10_000) / 100),
    );
  });
});

describe('allocateRefundReversal', () => {
  const dist = computeSettlementDistribution(base);

  it('reverses a full refund leg by leg', () => {
    const r = allocateRefundReversal(dist, 0, dist.totalCents);
    expect(r).toEqual({
      cannabisTaxCents: 1_000,
      salesTaxCents: 756,
      platformRevenueCents: 1_500,
      driverTipCents: 300,
      // dispensary share + delivery fee stay with the dispensary reserve
      dispensaryCents: 8_500 + 500,
    });
  });

  it('reverses a partial refund proportionally', () => {
    const half = dist.totalCents / 2; // 6028
    const r = allocateRefundReversal(dist, 0, half);
    expect(r.cannabisTaxCents).toBe(500);
    expect(r.salesTaxCents).toBe(378);
    expect(r.platformRevenueCents).toBe(750);
    expect(r.driverTipCents).toBe(150);
    expect(
      r.cannabisTaxCents +
        r.salesTaxCents +
        r.platformRevenueCents +
        r.driverTipCents +
        r.dispensaryCents,
    ).toBe(half);
  });

  it('has no rounding drift across many partial refunds', () => {
    const totals = { cannabis: 0, sales: 0, platform: 0, tip: 0, dispensary: 0 };
    let prior = 0;
    const steps = [7, 1_013, 333, 2_999, 1, 4_000];
    for (const step of steps) {
      const r = allocateRefundReversal(dist, prior, step);
      totals.cannabis += r.cannabisTaxCents;
      totals.sales += r.salesTaxCents;
      totals.platform += r.platformRevenueCents;
      totals.tip += r.driverTipCents;
      totals.dispensary += r.dispensaryCents;
      prior += step;
    }
    const last = allocateRefundReversal(dist, prior, dist.totalCents - prior);
    totals.cannabis += last.cannabisTaxCents;
    totals.sales += last.salesTaxCents;
    totals.platform += last.platformRevenueCents;
    totals.tip += last.driverTipCents;
    totals.dispensary += last.dispensaryCents;
    expect(totals).toEqual({
      cannabis: 1_000,
      sales: 756,
      platform: 1_500,
      tip: 300,
      dispensary: 9_000,
    });
  });

  it('reverses a negative platform leg as a credit back to the platform', () => {
    const subsidized = computeSettlementDistribution({
      ...base,
      discountCents: 2_000,
      discountFundedBy: 'platform',
    });
    const r = allocateRefundReversal(subsidized, 0, subsidized.totalCents);
    expect(r.platformRevenueCents).toBe(-500);
    expect(r.dispensaryCents).toBe(8_500 + 500);
  });

  it('rejects a zero refund, an over-refund, or a zero-total distribution', () => {
    expect(() => allocateRefundReversal(dist, 0, 0)).toThrow(InvariantError);
    expect(() => allocateRefundReversal(dist, 10, dist.totalCents)).toThrow(InvariantError);
    expect(() => allocateRefundReversal(dist, -1, 5)).toThrow(InvariantError);
    const empty = computeSettlementDistribution({
      subtotalCents: 0,
      cannabisTaxCents: 0,
      salesTaxCents: 0,
      deliveryFeeCents: 0,
      driverTipCents: 0,
      discountCents: 0,
      discountFundedBy: null,
    });
    expect(() => allocateRefundReversal(empty, 0, 1)).toThrow(InvariantError);
  });
});
