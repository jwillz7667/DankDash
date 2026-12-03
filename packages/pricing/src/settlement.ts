/**
 * Settlement distribution and refund reversal math.
 *
 * One pure source for how an order's charge splits between the parties when
 * the payment settles, and how a refund unwinds that split. The API's
 * settlement path, the refund paths (vendor, admin, dispute, failed-order
 * auto-reversal, external chargeback reconciliation) and the workers' reversal
 * sweeper all call these functions, so the ledger can never disagree with
 * itself about who owes what.
 *
 * Distribution (integer cents):
 *   platformFee      = banker_round(subtotal * PLATFORM_FEE_RATE)
 *   platformFunded   = discount if funded_by = 'platform' else 0
 *   dispFunded       = discount - platformFunded
 *   dispensaryShare  = subtotal - platformFee - dispFunded, floored at 0
 *   shortfall        = the part of dispFunded that did not fit (> 0 only for a
 *                      dispensary-funded discount larger than subtotal - fee,
 *                      i.e. a legacy order placed before the promo cap)
 *   platformRevenue  = platformFee - platformFunded - shortfall   (signed)
 *   driverPayout     = deliveryFee + tip
 *
 * dispensaryShare + platformRevenue = subtotal - discount, so the credits always
 * sum to the order total whoever funds the discount and whether or not the
 * shortfall clamp fired. The clamp keeps settlement from throwing (H-13): the
 * platform absorbs a legacy over-sized dispensary promo instead of the whole
 * settlement (and the driver's tip with it) being lost.
 *
 * Refund reversal (M-8): a refund of R cents unwinds each party's share in
 * proportion to what it received, instead of charging the dispensary for the
 * taxes, the platform fee and the tip it never kept:
 *
 *   taxes, platform revenue, driver tip: reversed by share_i * R / total
 *   dispensary (refund reserve):         the remainder
 *
 * Proportions are computed on the CUMULATIVE refunded amount and differenced
 * (target(prior + R) - target(prior)), so a series of partial refunds that
 * adds up to the full charge reverses every leg exactly, with no rounding
 * drift. The delivery fee is not clawed back from the driver (the delivery
 * was performed); its share of a refund stays with the dispensary reserve,
 * which is what every refund paid before this change.
 */
import { InvariantError } from '@dankdash/types';
import { Decimal } from 'decimal.js';
import { computePlatformFeeCents } from './totals.js';

export type DiscountFunder = 'platform' | 'dispensary';

export interface SettlementInput {
  readonly subtotalCents: number;
  readonly cannabisTaxCents: number;
  readonly salesTaxCents: number;
  readonly deliveryFeeCents: number;
  readonly driverTipCents: number;
  readonly discountCents: number;
  /** `null` on legacy / manually discounted orders: treated as dispensary-funded. */
  readonly discountFundedBy: DiscountFunder | null;
}

export interface SettlementDistribution {
  readonly platformFeeCents: number;
  readonly dispensaryShareCents: number;
  /** Signed: negative when a platform-funded promo (or a shortfall) exceeds the fee. */
  readonly platformRevenueCents: number;
  readonly cannabisTaxCents: number;
  readonly salesTaxCents: number;
  readonly deliveryFeeCents: number;
  readonly driverTipCents: number;
  readonly driverPayoutCents: number;
  /** Dispensary-funded discount the dispensary share could not absorb. */
  readonly dispensaryShortfallCents: number;
  /** Sum of every party's share; equals the order total for a consistent order. */
  readonly totalCents: number;
}

export interface RefundReversal {
  readonly cannabisTaxCents: number;
  readonly salesTaxCents: number;
  /** Signed, like the distribution leg it reverses. */
  readonly platformRevenueCents: number;
  readonly driverTipCents: number;
  /** Remainder charged to the dispensary's refund reserve. */
  readonly dispensaryCents: number;
}

function requireNonNegativeInt(value: number, label: string): void {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new InvariantError(
      `pricing.settlement: ${label} must be a non-negative integer (got ${String(value)})`,
    );
  }
}

/**
 * The largest dispensary-funded discount an order with `subtotalCents` can
 * carry without driving the dispensary's share below zero. Promo evaluation
 * caps dispensary-scoped discounts at this value and promo creation rejects
 * percent codes that could exceed it.
 */
export function maxDispensaryFundedDiscountCents(subtotalCents: number): number {
  requireNonNegativeInt(subtotalCents, 'subtotalCents');
  return subtotalCents - computePlatformFeeCents(subtotalCents);
}

/**
 * Largest whole percent a dispensary can fund on a percent promo: 100% less
 * the platform fee (85 at the 15% rate). Derived from the fee math so a rate
 * change moves it automatically. Promo creation (API) and the vendor portal
 * editor both validate against this value.
 */
export const MAX_DISPENSARY_FUNDED_PERCENT: number = Math.floor(
  maxDispensaryFundedDiscountCents(10_000) / 100,
);

export function computeSettlementDistribution(input: SettlementInput): SettlementDistribution {
  requireNonNegativeInt(input.subtotalCents, 'subtotalCents');
  requireNonNegativeInt(input.cannabisTaxCents, 'cannabisTaxCents');
  requireNonNegativeInt(input.salesTaxCents, 'salesTaxCents');
  requireNonNegativeInt(input.deliveryFeeCents, 'deliveryFeeCents');
  requireNonNegativeInt(input.driverTipCents, 'driverTipCents');
  requireNonNegativeInt(input.discountCents, 'discountCents');

  const platformFee = computePlatformFeeCents(input.subtotalCents);
  const platformFunded = input.discountFundedBy === 'platform' ? input.discountCents : 0;
  const dispensaryFunded = input.discountCents - platformFunded;
  const uncappedShare = input.subtotalCents - platformFee - dispensaryFunded;
  const shortfall = uncappedShare < 0 ? -uncappedShare : 0;
  const dispensaryShare = uncappedShare < 0 ? 0 : uncappedShare;
  const platformRevenue = platformFee - platformFunded - shortfall;
  const driverPayout = input.deliveryFeeCents + input.driverTipCents;

  return {
    platformFeeCents: platformFee,
    dispensaryShareCents: dispensaryShare,
    platformRevenueCents: platformRevenue,
    cannabisTaxCents: input.cannabisTaxCents,
    salesTaxCents: input.salesTaxCents,
    deliveryFeeCents: input.deliveryFeeCents,
    driverTipCents: input.driverTipCents,
    driverPayoutCents: driverPayout,
    dispensaryShortfallCents: shortfall,
    totalCents:
      dispensaryShare +
      platformRevenue +
      input.cannabisTaxCents +
      input.salesTaxCents +
      driverPayout,
  };
}

function proportional(amountCents: number, shareCents: number, totalCents: number): number {
  return new Decimal(amountCents)
    .times(shareCents)
    .dividedBy(totalCents)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_EVEN)
    .toNumber();
}

function cumulativeTarget(
  dist: SettlementDistribution,
  refundedCents: number,
): Omit<RefundReversal, 'dispensaryCents'> {
  const total = dist.totalCents;
  return {
    cannabisTaxCents: proportional(refundedCents, dist.cannabisTaxCents, total),
    salesTaxCents: proportional(refundedCents, dist.salesTaxCents, total),
    platformRevenueCents: proportional(refundedCents, dist.platformRevenueCents, total),
    driverTipCents: proportional(refundedCents, dist.driverTipCents, total),
  };
}

/**
 * Split a refund of `refundCents` across the legs of `dist`, given that
 * `priorRefundedCents` of the same charge has already been reversed.
 * `priorRefundedCents + refundCents` must not exceed the distribution total.
 */
export function allocateRefundReversal(
  dist: SettlementDistribution,
  priorRefundedCents: number,
  refundCents: number,
): RefundReversal {
  requireNonNegativeInt(priorRefundedCents, 'priorRefundedCents');
  requireNonNegativeInt(refundCents, 'refundCents');
  if (refundCents === 0) {
    throw new InvariantError('pricing.settlement: refundCents must be positive');
  }
  if (dist.totalCents <= 0) {
    throw new InvariantError('pricing.settlement: cannot reverse a zero-total distribution');
  }
  if (priorRefundedCents + refundCents > dist.totalCents) {
    throw new InvariantError(
      `pricing.settlement: cumulative refund ${String(priorRefundedCents + refundCents)} ` +
        `exceeds the distributed total ${String(dist.totalCents)}`,
    );
  }
  const before = cumulativeTarget(dist, priorRefundedCents);
  const after = cumulativeTarget(dist, priorRefundedCents + refundCents);
  const cannabisTaxCents = after.cannabisTaxCents - before.cannabisTaxCents;
  const salesTaxCents = after.salesTaxCents - before.salesTaxCents;
  const platformRevenueCents = after.platformRevenueCents - before.platformRevenueCents;
  const driverTipCents = after.driverTipCents - before.driverTipCents;
  return {
    cannabisTaxCents,
    salesTaxCents,
    platformRevenueCents,
    driverTipCents,
    dispensaryCents:
      refundCents - cannabisTaxCents - salesTaxCents - platformRevenueCents - driverTipCents,
  };
}
