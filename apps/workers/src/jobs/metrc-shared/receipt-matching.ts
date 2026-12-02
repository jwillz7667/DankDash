/**
 * Receipt payload building and matching shared by the Metrc reporting
 * and reconciliation workers.
 *
 * Matching rules (audit H-7):
 *
 *   1. Exact: the receipt's `ExternalReceiptNumber` equals our order id.
 *      Every receipt DankDash POSTs carries it, so this is the normal path.
 *   2. Content: for receipts without an `ExternalReceiptNumber` (created
 *      before the field was sent, or by hand in Metrc), the receipt must
 *      carry exactly the order's lines (same package tag, same quantity,
 *      same amount, as a multiset) and a sales time within
 *      {@link SALES_TIME_TOLERANCE_MS} of the order's `delivered_at`.
 *      Package tags alone are shared by many orders and are never enough.
 *
 * A receipt carrying another order's `ExternalReceiptNumber` never
 * matches. Callers consume each receipt at most once.
 *
 * Quantities and amounts are compared as exact decimal strings (no JS
 * number arithmetic on cannabis weights or money).
 */
import { type OrderItem } from '@dankdash/db';
import {
  type MetrcReceipt,
  type MetrcTransactionLine,
  type MetrcUnitOfMeasure,
} from '@dankdash/metrc';
import { DomainError, type ErrorDetails } from '@dankdash/types';

/**
 * We send `SalesDateTime = delivered_at`; Metrc may round to the second
 * or minute when it stores it. Two minutes absorbs that without letting a
 * different sale of the same products (same tags, same amounts) match.
 */
export const SALES_TIME_TOLERANCE_MS = 2 * 60_000;

/** The order's data cannot be turned into a Metrc receipt; retrying will not help. */
export class ReceiptBuildError extends DomainError {
  public readonly code = 'METRC_RECEIPT_BUILD_FAILED';
  public readonly statusCode = 422;

  constructor(message: string, details: ErrorDetails = {}, cause?: unknown) {
    super(message, details, cause);
  }
}

/**
 * Build the `MetrcTransactionLine[]` payload from one order's items.
 * Returns a `ReceiptBuildError` (not throws) so the caller can route it to
 * the terminate path without losing the structured reason.
 */
export function buildTransactions(
  items: readonly OrderItem[],
): readonly MetrcTransactionLine[] | ReceiptBuildError {
  const lines: MetrcTransactionLine[] = [];
  for (const item of items) {
    if (item.metrcPackageTag === null || item.metrcPackageTag.length === 0) {
      return new ReceiptBuildError(
        `order item ${item.id} has no metrc_package_tag — cannot build receipt line`,
      );
    }
    const productType = readProductType(item.productSnapshot);
    if (productType === null) {
      return new ReceiptBuildError(
        `order item ${item.id} snapshot is missing productType — cannot derive Metrc unit of measure`,
      );
    }
    const unit = unitOfMeasureFor(productType);
    lines.push({
      packageLabel: item.metrcPackageTag,
      // Flower/concentrate is sold by weight; everything else is sold
      // by discrete unit count. Per-line weight is `weightGramsTotal`
      // for the row (already includes the per-unit weight × quantity).
      quantity: unit === 'Grams' ? item.weightGramsTotal : String(item.quantity),
      unitOfMeasure: unit,
      totalAmountCents: item.lineSubtotalCents,
    });
  }
  return lines;
}

function readProductType(snapshot: unknown): string | null {
  if (typeof snapshot !== 'object' || snapshot === null) return null;
  const candidate = (snapshot as { productType?: unknown }).productType;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
}

/**
 * Metrc's UnitOfMeasure enum is exhaustive over a small set; we only
 * ever emit `Grams` or `Each`. Loose flower and concentrate are
 * inventory-tracked by weight in Metrc; everything else by unit count.
 * The default branch picks `Each` so a future product type defaults to
 * over-reporting unit count rather than misreporting weight.
 */
export function unitOfMeasureFor(productType: string): MetrcUnitOfMeasure {
  switch (productType) {
    case 'flower':
    case 'concentrate':
      return 'Grams';
    default:
      return 'Each';
  }
}

/**
 * Canonical form of a non-negative decimal string: no leading zeros in
 * the integer part, no trailing zeros in the fraction. Returns null for
 * anything that is not a plain decimal (exponent notation, signs, junk).
 */
export function normalizeDecimal(value: string): string | null {
  const trimmed = value.trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (match === null) return null;
  const intPart = (match[1] ?? '0').replace(/^0+(?=\d)/, '');
  const fracPart = (match[2] ?? '').replace(/0+$/, '');
  return fracPart.length === 0 ? intPart : `${intPart}.${fracPart}`;
}

/** Integer cents to a canonical dollar decimal string, without float math. */
export function centsToDecimal(cents: number): string | null {
  if (!Number.isSafeInteger(cents) || cents < 0) return null;
  const whole = Math.trunc(cents / 100);
  const frac = String(cents % 100).padStart(2, '0');
  return normalizeDecimal(`${String(whole)}.${frac}`);
}

export interface ExpectedReceipt {
  readonly orderId: string;
  readonly salesDateTime: Date;
  readonly lines: readonly MetrcTransactionLine[];
}

export type ReceiptMatchKind = 'external' | 'content';

/** How (if at all) `receipt` is the receipt for `expected`. */
export function matchReceipt(
  receipt: MetrcReceipt,
  expected: ExpectedReceipt,
): ReceiptMatchKind | null {
  if (receipt.externalReceiptNumber !== null) {
    return receipt.externalReceiptNumber === expected.orderId ? 'external' : null;
  }
  const delta = Math.abs(receipt.salesDateTime.getTime() - expected.salesDateTime.getTime());
  if (delta > SALES_TIME_TOLERANCE_MS) return null;
  return linesEqual(receipt, expected.lines) ? 'content' : null;
}

function lineKey(label: string, quantity: string | null, amount: string | null): string | null {
  if (quantity === null || amount === null) return null;
  return `${label}\u0000${quantity}\u0000${amount}`;
}

function linesEqual(receipt: MetrcReceipt, lines: readonly MetrcTransactionLine[]): boolean {
  if (receipt.transactions.length !== lines.length) return false;
  const remaining = new Map<string, number>();
  for (const line of lines) {
    const key = lineKey(
      line.packageLabel,
      normalizeDecimal(line.quantity),
      centsToDecimal(line.totalAmountCents),
    );
    if (key === null) return false;
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  for (const t of receipt.transactions) {
    const key = lineKey(
      t.packageLabel,
      normalizeDecimal(t.quantity),
      normalizeDecimal(t.totalPrice),
    );
    if (key === null) return false;
    const count = remaining.get(key) ?? 0;
    if (count === 0) return false;
    remaining.set(key, count - 1);
  }
  return true;
}

/**
 * Picks the receipt for `expected` among `receipts`, skipping ids in
 * `consumed`. An exact (`ExternalReceiptNumber`) match always wins; among
 * content matches the one closest in sales time wins.
 */
export function findReceiptFor(
  expected: ExpectedReceipt,
  receipts: readonly MetrcReceipt[],
  consumed: ReadonlySet<number>,
): { readonly receipt: MetrcReceipt; readonly kind: ReceiptMatchKind } | null {
  let best: { receipt: MetrcReceipt; delta: number } | null = null;
  for (const receipt of receipts) {
    if (consumed.has(receipt.id)) continue;
    const kind = matchReceipt(receipt, expected);
    if (kind === 'external') return { receipt, kind };
    if (kind === 'content') {
      const delta = Math.abs(receipt.salesDateTime.getTime() - expected.salesDateTime.getTime());
      if (best === null || delta < best.delta) best = { receipt, delta };
    }
  }
  return best === null ? null : { receipt: best.receipt, kind: 'content' };
}
