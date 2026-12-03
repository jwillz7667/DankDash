import { type MetrcReceipt } from '@dankdash/metrc';
import { describe, expect, it } from 'vitest';
import {
  SALES_TIME_TOLERANCE_MS,
  centsToDecimal,
  findReceiptFor,
  matchReceipt,
  normalizeDecimal,
  unitOfMeasureFor,
  type ExpectedReceipt,
} from './receipt-matching.js';

const AT = new Date('2026-05-18T01:50:00.000Z');

const EXPECTED: ExpectedReceipt = {
  orderId: 'order-1',
  salesDateTime: AT,
  lines: [
    { packageLabel: 'TAG-A', quantity: '3.500', unitOfMeasure: 'Grams', totalAmountCents: 4_550 },
    { packageLabel: 'TAG-B', quantity: '2', unitOfMeasure: 'Each', totalAmountCents: 1_000 },
  ],
};

function receipt(overrides: Partial<MetrcReceipt> = {}): MetrcReceipt {
  return {
    id: 1,
    receiptNumber: 'R1',
    externalReceiptNumber: null,
    salesDateTime: AT,
    salesCustomerType: 'Consumer',
    totalPackages: 2,
    totalPrice: '55.5',
    transactions: [
      {
        packageId: 2,
        packageLabel: 'TAG-B',
        productName: 'b',
        quantity: '2',
        unitOfMeasure: 'Each',
        totalPrice: '10',
      },
      {
        packageId: 1,
        packageLabel: 'TAG-A',
        productName: 'a',
        quantity: '3.5',
        unitOfMeasure: 'Grams',
        totalPrice: '45.50',
      },
    ],
    lastModified: AT,
    ...overrides,
  };
}

describe('decimal helpers', () => {
  it('normalizes without float math', () => {
    expect(normalizeDecimal('003.500')).toBe('3.5');
    expect(normalizeDecimal('10')).toBe('10');
    expect(normalizeDecimal('0.000')).toBe('0');
    expect(normalizeDecimal('1e3')).toBeNull();
    expect(normalizeDecimal('-1')).toBeNull();
  });

  it('formats cents as a canonical dollar decimal', () => {
    expect(centsToDecimal(4_550)).toBe('45.5');
    expect(centsToDecimal(1_000)).toBe('10');
    expect(centsToDecimal(5)).toBe('0.05');
    expect(centsToDecimal(-1)).toBeNull();
    expect(centsToDecimal(1.5)).toBeNull();
  });

  it('maps product types to units', () => {
    expect(unitOfMeasureFor('flower')).toBe('Grams');
    expect(unitOfMeasureFor('concentrate')).toBe('Grams');
    expect(unitOfMeasureFor('edible')).toBe('Each');
  });
});

describe('matchReceipt', () => {
  it('matches exactly on ExternalReceiptNumber and rejects another order’s', () => {
    expect(matchReceipt(receipt({ externalReceiptNumber: 'order-1' }), EXPECTED)).toBe('external');
    expect(matchReceipt(receipt({ externalReceiptNumber: 'order-2' }), EXPECTED)).toBeNull();
  });

  it('matches on content: same lines in any order within the time tolerance', () => {
    expect(matchReceipt(receipt(), EXPECTED)).toBe('content');
    expect(
      matchReceipt(
        receipt({ salesDateTime: new Date(AT.getTime() + SALES_TIME_TOLERANCE_MS + 1) }),
        EXPECTED,
      ),
    ).toBeNull();
  });

  it('rejects a receipt with a different line count, quantity or amount', () => {
    const [b, a] = receipt().transactions;
    expect(matchReceipt(receipt({ transactions: [a!] }), EXPECTED)).toBeNull();
    expect(
      matchReceipt(receipt({ transactions: [b!, { ...a!, quantity: '3.6' }] }), EXPECTED),
    ).toBeNull();
    expect(
      matchReceipt(receipt({ transactions: [b!, { ...a!, totalPrice: '45.51' }] }), EXPECTED),
    ).toBeNull();
    expect(
      matchReceipt(receipt({ transactions: [b!, { ...a!, totalPrice: 'NaN' }] }), EXPECTED),
    ).toBeNull();
    expect(matchReceipt(receipt({ transactions: [b!, b!] }), EXPECTED)).toBeNull();
  });

  it('rejects expectations it cannot express exactly', () => {
    const bad: ExpectedReceipt = {
      ...EXPECTED,
      lines: [{ ...EXPECTED.lines[0]!, quantity: 'abc' }, EXPECTED.lines[1]!],
    };
    expect(matchReceipt(receipt(), bad)).toBeNull();
  });
});

describe('findReceiptFor', () => {
  it('prefers the external match, then the closest content match, skipping consumed ids', () => {
    const far = receipt({ id: 2, salesDateTime: new Date(AT.getTime() + 60_000) });
    const near = receipt({ id: 3, salesDateTime: new Date(AT.getTime() + 1_000) });
    const external = receipt({ id: 4, externalReceiptNumber: 'order-1' });
    expect(findReceiptFor(EXPECTED, [far, near], new Set())?.receipt.id).toBe(3);
    expect(findReceiptFor(EXPECTED, [far, near, external], new Set())).toEqual({
      receipt: external,
      kind: 'external',
    });
    expect(findReceiptFor(EXPECTED, [far, near], new Set([3]))?.receipt.id).toBe(2);
    expect(findReceiptFor(EXPECTED, [far], new Set([2]))).toBeNull();
  });
});
