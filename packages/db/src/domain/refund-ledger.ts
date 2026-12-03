/**
 * Ledger legs for a refund (M-8), shared by every refund writer: vendor and
 * admin refunds, dispute refunds, the failed-order auto-reversal and the
 * `payment.refunded` external-chargeback reconciliation.
 *
 * Two shapes:
 *
 *   - Distributed order (the settlement credited the parties): the refund
 *     unwinds each party in proportion to what it received, via
 *     `allocateRefundReversal` from @dankdash/pricing — cannabis tax and sales
 *     tax liability are reversed, the platform gives back its share of the fee
 *     (or takes back its share of a subsidy), the driver gives back the tip
 *     share, and the dispensary's refund reserve takes the remainder (its
 *     share, the delivery-fee share). The customer is credited the full
 *     refund. The driver leg targets whichever driver account holds the order's
 *     driver earnings (the assigned driver, or the held account if the tip was
 *     never assigned).
 *
 *   - Undistributed order (settled after the order had already failed, so the
 *     settlement only cleared the payment — see H-10): there is nothing to
 *     unwind; the money goes straight back out of clearing.
 *
 * Fallback: an order whose header does not reproduce its total (legacy data)
 * or whose cumulative refund would exceed the distributed total is reversed
 * entirely against the dispensary reserve — the behaviour every refund had
 * before this change — rather than throwing in the middle of a money movement.
 */
import { allocateRefundReversal, computeSettlementDistribution } from '@dankdash/pricing';
import { type LedgerAccountType } from '../schema/enums.js';
import { type Order } from '../schema/orders.js';
import { type LedgerEntry, type NewLedgerEntry } from '../schema/payments.js';

export type RefundLedgerLeg = Omit<NewLedgerEntry, 'id'> & { readonly id?: string };

/** Account types the settlement distribution credits. */
const DISTRIBUTION_ACCOUNTS: ReadonlySet<LedgerAccountType> = new Set<LedgerAccountType>([
  'dispensary',
  'platform_revenue',
  'cannabis_tax',
  'sales_tax',
  'driver',
]);

export type RefundLedgerOrder = Pick<
  Order,
  | 'id'
  | 'shortCode'
  | 'userId'
  | 'dispensaryId'
  | 'driverId'
  | 'subtotalCents'
  | 'cannabisTaxCents'
  | 'salesTaxCents'
  | 'deliveryFeeCents'
  | 'driverTipCents'
  | 'discountCents'
  | 'totalCents'
  | 'discountFundedBy'
>;

export interface RefundLedgerInput {
  readonly order: RefundLedgerOrder;
  /** Every ledger entry already written for the order. */
  readonly orderLedger: readonly LedgerEntry[];
  /** `refunds.id`, or null for an external refund / chargeback with no refunds row. */
  readonly refundId: string | null;
  readonly amountCents: number;
  /** Amount of the same charge already reversed before this refund. */
  readonly priorRefundedCents: number;
  readonly occurredAt: Date;
  /** Short label for the leg descriptions, e.g. 'refund' or 'external reconciliation'. */
  readonly label: string;
}

/** True when the order's settlement credited the distribution parties. */
export function isOrderDistributed(orderLedger: readonly LedgerEntry[]): boolean {
  return orderLedger.some((e) => DISTRIBUTION_ACCOUNTS.has(e.accountType));
}

/**
 * Amount of an order's charge already returned to the customer: every
 * customer credit on the order beyond the one settlement credit for the
 * charge. Covers RefundsService refunds and external reconciliations alike.
 */
export function priorRefundedFromLedger(
  orderLedger: readonly LedgerEntry[],
  chargeCents: number,
): number {
  const customerCredits = orderLedger
    .filter((e) => e.accountType === 'customer')
    .reduce((sum, e) => sum + e.creditCents, 0);
  return Math.max(0, customerCredits - chargeCents);
}

function driverAccountRef(input: RefundLedgerInput): string | null {
  const netByRef = new Map<string | null, number>();
  for (const e of input.orderLedger) {
    if (e.accountType !== 'driver') continue;
    netByRef.set(e.accountRef, (netByRef.get(e.accountRef) ?? 0) + e.creditCents - e.debitCents);
  }
  let best: string | null = input.order.driverId;
  let bestNet = 0;
  for (const [ref, net] of netByRef) {
    if (net > bestNet) {
      best = ref;
      bestNet = net;
    }
  }
  return best;
}

function signedLeg(
  base: Omit<RefundLedgerLeg, 'debitCents' | 'creditCents'>,
  amountCents: number,
): RefundLedgerLeg[] {
  if (amountCents === 0) return [];
  return [
    {
      ...base,
      debitCents: amountCents > 0 ? amountCents : 0,
      creditCents: amountCents < 0 ? -amountCents : 0,
    },
  ];
}

export function buildRefundLedgerEntries(input: RefundLedgerInput): readonly RefundLedgerLeg[] {
  const { order, refundId, amountCents, occurredAt } = input;
  const prefix = `Order ${order.shortCode} ${input.label}`;
  const common = { orderId: order.id, refundId, occurredAt };
  const customerLeg: RefundLedgerLeg = {
    ...common,
    accountType: 'customer',
    accountRef: order.userId,
    debitCents: 0,
    creditCents: amountCents,
    description: `${prefix} (customer)`,
  };

  if (!isOrderDistributed(input.orderLedger)) {
    return [
      {
        ...common,
        accountType: 'aeropay_clearing',
        accountRef: null,
        debitCents: amountCents,
        creditCents: 0,
        description: `${prefix} (clearing, undistributed order)`,
      },
      customerLeg,
    ];
  }

  const dist = computeSettlementDistribution({
    subtotalCents: order.subtotalCents,
    cannabisTaxCents: order.cannabisTaxCents,
    salesTaxCents: order.salesTaxCents,
    deliveryFeeCents: order.deliveryFeeCents,
    driverTipCents: order.driverTipCents,
    discountCents: order.discountCents,
    discountFundedBy: order.discountFundedBy,
  });
  if (
    dist.totalCents !== order.totalCents ||
    input.priorRefundedCents + amountCents > dist.totalCents
  ) {
    return [
      {
        ...common,
        accountType: 'refund_reserve',
        accountRef: order.dispensaryId,
        debitCents: amountCents,
        creditCents: 0,
        description: `${prefix} (reserve)`,
      },
      customerLeg,
    ];
  }

  const r = allocateRefundReversal(dist, input.priorRefundedCents, amountCents);
  return [
    ...signedLeg(
      {
        ...common,
        accountType: 'refund_reserve',
        accountRef: order.dispensaryId,
        description: `${prefix} (reserve)`,
      },
      r.dispensaryCents,
    ),
    ...signedLeg(
      {
        ...common,
        accountType: 'cannabis_tax',
        accountRef: null,
        description: `${prefix} (cannabis tax)`,
      },
      r.cannabisTaxCents,
    ),
    ...signedLeg(
      {
        ...common,
        accountType: 'sales_tax',
        accountRef: null,
        description: `${prefix} (sales tax)`,
      },
      r.salesTaxCents,
    ),
    ...signedLeg(
      {
        ...common,
        accountType: 'platform_revenue',
        accountRef: null,
        description: `${prefix} (platform fee)`,
      },
      r.platformRevenueCents,
    ),
    ...signedLeg(
      {
        ...common,
        accountType: 'driver',
        accountRef: driverAccountRef(input),
        description: `${prefix} (driver tip)`,
      },
      r.driverTipCents,
    ),
    customerLeg,
  ];
}
