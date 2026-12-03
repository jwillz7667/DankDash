import { ExternalServiceError, PaymentError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import { canAdvancePaymentStatus, isFailedTerminalOrderStatus } from './payment-status.js';
import {
  isDefinitivePayoutRejection,
  isDefinitiveProviderRejection,
  payoutUpstreamWindow,
} from './payout-settlement.js';
import {
  buildRefundLedgerEntries,
  isOrderDistributed,
  priorRefundedFromLedger,
  type RefundLedgerOrder,
} from './refund-ledger.js';
import type { LedgerEntry } from '../schema/payments.js';

const ORDER: RefundLedgerOrder = {
  id: 'order-1',
  shortCode: 'DD-1',
  userId: 'user-1',
  dispensaryId: 'disp-1',
  driverId: 'driver-1',
  subtotalCents: 10_000,
  cannabisTaxCents: 1_000,
  salesTaxCents: 756,
  deliveryFeeCents: 500,
  driverTipCents: 300,
  discountCents: 0,
  totalCents: 12_556,
  discountFundedBy: null,
};

function leg(overrides: Partial<LedgerEntry>): LedgerEntry {
  return {
    id: 'le',
    orderId: ORDER.id,
    payoutId: null,
    refundId: null,
    accountType: 'customer',
    accountRef: null,
    debitCents: 0,
    creditCents: 0,
    description: 'x',
    occurredAt: new Date(0),
    createdAt: new Date(0),
    ...overrides,
  };
}

const DISTRIBUTED: readonly LedgerEntry[] = [
  leg({ accountType: 'customer', creditCents: 12_556 }),
  leg({ accountType: 'dispensary', accountRef: 'disp-1', creditCents: 8_500 }),
  leg({ accountType: 'driver', accountRef: null, creditCents: 800 }),
];

function net(entries: ReturnType<typeof buildRefundLedgerEntries>, type: string): number {
  return entries
    .filter((e) => e.accountType === type)
    .reduce((s, e) => s + (e.debitCents ?? 0) - (e.creditCents ?? 0), 0);
}

describe('buildRefundLedgerEntries', () => {
  const base = {
    order: ORDER,
    refundId: 'refund-1',
    priorRefundedCents: 0,
    occurredAt: new Date(0),
    label: 'refund',
  };

  it('reverses proportionally and debits the driver account that holds the tip', () => {
    const entries = buildRefundLedgerEntries({
      ...base,
      orderLedger: DISTRIBUTED,
      amountCents: 12_556,
    });
    expect(net(entries, 'cannabis_tax')).toBe(1_000);
    expect(net(entries, 'driver')).toBe(300);
    // The tip still sits on the held account (null ref), so that is what is debited.
    expect(entries.find((e) => e.accountType === 'driver')?.accountRef).toBeNull();
    expect(net(entries, 'customer')).toBe(-12_556);
  });

  it('routes an undistributed order back through clearing', () => {
    const entries = buildRefundLedgerEntries({
      ...base,
      orderLedger: [leg({ accountType: 'customer', creditCents: 12_556 })],
      amountCents: 500,
    });
    expect(entries.map((e) => e.accountType)).toEqual(['aeropay_clearing', 'customer']);
  });

  it('falls back to the dispensary reserve when the header does not reproduce the total', () => {
    const entries = buildRefundLedgerEntries({
      ...base,
      order: { ...ORDER, totalCents: 99 },
      orderLedger: DISTRIBUTED,
      amountCents: 50,
    });
    expect(entries.map((e) => e.accountType)).toEqual(['refund_reserve', 'customer']);
  });

  it('falls back to the dispensary reserve when the cumulative refund would exceed the total', () => {
    const entries = buildRefundLedgerEntries({
      ...base,
      orderLedger: DISTRIBUTED,
      priorRefundedCents: 12_556,
      amountCents: 1,
    });
    expect(entries.map((e) => e.accountType)).toEqual(['refund_reserve', 'customer']);
  });
});

describe('ledger helpers', () => {
  it('detects distribution and prior refunds from the ledger', () => {
    expect(isOrderDistributed(DISTRIBUTED)).toBe(true);
    expect(isOrderDistributed([leg({ accountType: 'aeropay_clearing', debitCents: 1 })])).toBe(
      false,
    );
    expect(
      priorRefundedFromLedger(
        [...DISTRIBUTED, leg({ accountType: 'customer', creditCents: 2_000 })],
        12_556,
      ),
    ).toBe(2_000);
    expect(priorRefundedFromLedger([], 12_556)).toBe(0);
  });

  it('payment status is forward-only', () => {
    expect(canAdvancePaymentStatus('initiated', 'settled')).toBe(true);
    expect(canAdvancePaymentStatus('settled', 'authorized')).toBe(false);
    expect(canAdvancePaymentStatus('canceled', 'settled')).toBe(false);
    expect(isFailedTerminalOrderStatus('returned_to_store')).toBe(true);
    expect(isFailedTerminalOrderStatus('delivered')).toBe(false);
  });

  it('classifies definitive vs indeterminate payout errors', () => {
    expect(isDefinitivePayoutRejection(new PaymentError('PAYMENT_DECLINED', 'x', {}, 402))).toBe(
      true,
    );
    expect(
      isDefinitivePayoutRejection(new PaymentError('PAYMENT_PROVIDER_UNAVAILABLE', 'x', {}, 502)),
    ).toBe(false);
    expect(isDefinitivePayoutRejection(new ExternalServiceError('aeropay', 'timeout'))).toBe(false);
  });

  it('treats a 409 / 422 on a retried idempotency key as indeterminate (M-26)', () => {
    const conflict = new PaymentError('PAYMENT_DECLINED', 'x', { status: 422 }, 402);
    const declined = new PaymentError('PAYMENT_DECLINED', 'x', { status: 402 }, 402);
    expect(isDefinitiveProviderRejection(conflict)).toBe(true);
    expect(isDefinitiveProviderRejection(conflict, { retriedKey: true })).toBe(false);
    expect(isDefinitivePayoutRejection(conflict, { retriedKey: true })).toBe(false);
    expect(isDefinitiveProviderRejection(declined, { retriedKey: true })).toBe(true);
    const local = new PaymentError('PAYMENT_AMOUNT_MISMATCH', 'x', {}, 422);
    expect(isDefinitiveProviderRejection(local, { retriedKey: true })).toBe(true);
  });

  it('derives the upstream payout window from the row only', () => {
    expect(payoutUpstreamWindow({ periodStart: '2026-05-17', periodEnd: '2026-05-18' })).toEqual({
      periodStart: new Date('2026-05-17T00:00:00.000Z'),
      periodEnd: new Date('2026-05-18T00:00:00.000Z'),
    });
  });
});
