/**
 * Metrc reconciliation worker — outcome tests.
 *
 * Hand-rolled fakes cover: exact matching on ExternalReceiptNumber,
 * content matching (tag + quantity + amount + sales time), each receipt
 * consumed once, the discrepancy taxonomy, the anti-join backfill,
 * escalation and per-dispensary isolation (audit H-7, H-8, H-9).
 */
import { type Logger } from '@dankdash/config';
import { type Dispensary, type MetrcTransaction, type Order, type OrderItem } from '@dankdash/db';
import { type MetrcReceipt } from '@dankdash/metrc';
import { ExternalServiceError, ValidationError } from '@dankdash/types';
import { describe, expect, it, vi } from 'vitest';
import {
  BACKFILL_HELD_REASON_PREFIX,
  DEFAULT_BACKFILL_LIMIT,
  DEFAULT_BACKFILL_MAX_AGE_HOURS,
  DEFAULT_DISCREPANCY_AFTER_HOURS,
  DEFAULT_WINDOW_DAYS,
  METRC_WINDOW_SKEW_MS,
  __INTERNALS__,
  runMetrcReconciliationJob,
  type MetrcReconciliationJobDeps,
} from './metrc-reconciliation.job.js';

const NOW = new Date('2026-05-19T12:00:00.000Z');
const DISPENSARY_A_ID = '00000000-0000-7000-8000-0000000000a1';
const DISPENSARY_B_ID = '00000000-0000-7000-8000-0000000000b1';
const ORDER_A1_ID = '00000000-0000-7000-8000-000000000a01';
const ORDER_A2_ID = '00000000-0000-7000-8000-000000000a02';
const ORDER_B1_ID = '00000000-0000-7000-8000-000000000b01';
const ROW_A1_ID = '00000000-0000-7000-8000-000000000010';
const ROW_A2_ID = '00000000-0000-7000-8000-000000000011';
const ROW_B1_ID = '00000000-0000-7000-8000-000000000020';
const LICENSE_A = 'MN-CR-AAAA';
const LICENSE_B = 'MN-CR-BBBB';
const USER_KEY_A = 'usr-key-a';
const USER_KEY_B = 'usr-key-b';
const ENC_BYTES_A = new Uint8Array([0xa, 0xa]);
const ENC_BYTES_B = new Uint8Array([0xb, 0xb]);

function makeOrder(id: string, dispensaryId: string, overrides: Partial<Order> = {}): Order {
  // Only `.id` and `.dispensaryId` are read by the reconciliation job;
  // the rest is type-required filler that keeps the cast honest.
  return {
    id,
    shortCode: `D-${id.slice(-4)}`,
    userId: '00000000-0000-7000-8000-0000000000aa',
    dispensaryId,
    driverId: '00000000-0000-7000-8000-0000000000bb',
    deliveryAddressId: '00000000-0000-7000-8000-0000000000cc',
    status: 'delivered',
    statusChangedAt: new Date('2026-05-18T00:00:00.000Z'),
    subtotalCents: 10_000,
    cannabisTaxCents: 1_000,
    salesTaxCents: 825,
    deliveryFeeCents: 500,
    driverTipCents: 0,
    discountCents: 0,
    promoCodeId: null,
    discountFundedBy: null,
    totalCents: 12_325,
    complianceCheckPayload: {},
    deliveryAddressSnapshot: {},
    scheduledFor: null,
    placedAt: new Date('2026-05-18T00:00:00.000Z'),
    paymentFailedAt: null,
    acceptedAt: new Date('2026-05-18T00:05:00.000Z'),
    rejectedAt: null,
    preppingAt: new Date('2026-05-18T00:10:00.000Z'),
    preparedAt: new Date('2026-05-18T00:25:00.000Z'),
    awaitingDriverAt: new Date('2026-05-18T00:30:00.000Z'),
    dispatchFailedAt: null,
    driverAssignedAt: new Date('2026-05-18T00:35:00.000Z'),
    enRoutePickupAt: new Date('2026-05-18T00:40:00.000Z'),
    pickedUpAt: new Date('2026-05-18T01:00:00.000Z'),
    enRouteDropoffAt: new Date('2026-05-18T01:10:00.000Z'),
    arrivedAtDropoffAt: new Date('2026-05-18T01:40:00.000Z'),
    idScanPendingAt: new Date('2026-05-18T01:45:00.000Z'),
    deliveredAt: new Date('2026-05-18T01:50:00.000Z'),
    returnedToStoreAt: null,
    canceledAt: null,
    canceledBy: null,
    cancelReason: null,
    disputedAt: null,
    deliveryIdScanRef: 'scan_abc',
    deliveryIdScanPassed: true,
    deliveryIdScanAt: new Date('2026-05-18T01:48:00.000Z'),
    customerRating: null,
    customerReview: null,
    dispensaryRating: null,
    driverRating: null,
    ratedAt: null,
    createdAt: new Date('2026-05-18T00:00:00.000Z'),
    updatedAt: new Date('2026-05-18T01:50:01.000Z'),
    ...overrides,
  };
}

function makeDispensary(overrides: Partial<Dispensary> = {}): Dispensary {
  return {
    id: DISPENSARY_A_ID,
    legalName: 'Dispensary A LLC',
    dba: null,
    licenseNumber: LICENSE_A,
    licenseType: 'microbusiness',
    licenseIssuedAt: '2025-01-01',
    licenseExpiresAt: '2027-01-01',
    metrcFacilityId: 'MNF-A',
    metrcApiKeyEnc: ENC_BYTES_A,
    posProvider: 'manual',
    posCredentialsEnc: null,
    posLastSyncedAt: null,
    addressLine1: '100 Main St',
    addressLine2: null,
    city: 'Minneapolis',
    region: 'MN',
    postalCode: '55401',
    location: { type: 'Point', coordinates: [-93.265, 44.977] },
    deliveryPolygon: {
      type: 'Polygon',
      coordinates: [
        [
          [-93.3, 44.9],
          [-93.2, 44.9],
          [-93.2, 45.0],
          [-93.3, 45.0],
          [-93.3, 44.9],
        ],
      ],
    },
    hoursJson: {},
    phone: '+16125550100',
    email: 'ops@example.test',
    logoImageKey: null,
    heroImageKey: null,
    brandColorHex: null,
    aeropayAccountRef: null,
    isAcceptingOrders: true,
    ratingAvg: null,
    ratingCount: 0,
    status: 'active',
    createdAt: new Date('2025-01-01T00:00:00.000Z'),
    updatedAt: new Date('2025-01-01T00:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  };
}

function makeRow(overrides: Partial<MetrcTransaction> = {}): MetrcTransaction {
  return {
    id: ROW_A1_ID,
    orderId: ORDER_A1_ID,
    metrcReceiptId: null,
    packageTags: ['TAG-A1-1'],
    reportedAt: new Date('2026-05-17T00:00:00.000Z'),
    status: 'reported',
    retryCount: 0,
    nextRetryAt: new Date('2026-05-17T00:00:00.000Z'),
    responsePayload: { acceptedAt: '2026-05-17T00:00:00.000Z' },
    failureReason: null,
    leaseToken: null,
    outcomeUnknownSince: null,
    escalatedAt: null,
    escalationAttempts: 0,
    escalationNextAttemptAt: null,
    createdAt: new Date('2026-05-17T00:00:00.000Z'),
    updatedAt: new Date('2026-05-17T00:00:00.000Z'),
    ...overrides,
  };
}

function makeReceipt(overrides: Partial<MetrcReceipt> = {}): MetrcReceipt {
  return {
    id: 12345,
    receiptNumber: '0000000012345',
    externalReceiptNumber: null,
    salesDateTime: new Date('2026-05-17T01:50:00.000Z'),
    salesCustomerType: 'Consumer',
    totalPackages: 1,
    totalPrice: '123.25',
    lastModified: new Date('2026-05-17T01:50:05.000Z'),
    transactions: [
      {
        packageId: 9001,
        packageLabel: 'TAG-A1-1',
        productName: 'OG Kush 1g',
        quantity: '1',
        unitOfMeasure: 'Grams',
        totalPrice: '100.00',
      },
    ],
    ...overrides,
  };
}

const DELIVERED_AT = new Date('2026-05-18T01:50:00.000Z');

function makeItem(overrides: Partial<OrderItem> = {}): OrderItem {
  return {
    id: '00000000-0000-7000-8000-000000000f01',
    orderId: ORDER_A1_ID,
    listingId: '00000000-0000-7000-8000-000000000f02',
    productSnapshot: { productType: 'flower' },
    metrcPackageTag: 'TAG-A1-1',
    quantity: 1,
    unitPriceCents: 10_000,
    lineSubtotalCents: 10_000,
    thcMgTotal: '180.000',
    cbdMgTotal: '0.000',
    weightGramsTotal: '1.000',
    cannabisTaxCents: 1_000,
    salesTaxCents: 825,
    createdAt: new Date('2026-05-18T00:00:00.000Z'),
    ...overrides,
  };
}

interface FakeRefs {
  metricTransactions: {
    listReportedSince: ReturnType<typeof vi.fn>;
    markReconciled: ReturnType<typeof vi.fn>;
    listByReceiptIds: ReturnType<typeof vi.fn>;
    listCompletedSalesWithoutRow: ReturnType<typeof vi.fn>;
    createIfAbsent: ReturnType<typeof vi.fn>;
    listByOrderIds: ReturnType<typeof vi.fn>;
  };
  orders: { findManyByIds: ReturnType<typeof vi.fn> };
  orderItems: { listForOrder: ReturnType<typeof vi.fn> };
  dispensaries: { listActive: ReturnType<typeof vi.fn> };
  metrc: {
    listActiveReceipts: ReturnType<typeof vi.fn>;
    listInactiveReceipts: ReturnType<typeof vi.fn>;
  };
  encryption: { decryptString: ReturnType<typeof vi.fn> };
  notifier: {
    reportFailed: ReturnType<typeof vi.fn>;
    reportFailedDigest: ReturnType<typeof vi.fn>;
    reconciliationDiscrepancies: ReturnType<typeof vi.fn>;
  };
  metrics: {
    reportOutcome: ReturnType<typeof vi.fn>;
    discrepancy: ReturnType<typeof vi.fn>;
    escalation: ReturnType<typeof vi.fn>;
    reportingTickCompleted: ReturnType<typeof vi.fn>;
  };
  logger: {
    error: ReturnType<typeof vi.fn>;
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    debug: ReturnType<typeof vi.fn>;
    child: () => FakeRefs['logger'];
  };
}

function makeLogger(): FakeRefs['logger'] {
  const stub: FakeRefs['logger'] = {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    child: () => stub,
  };
  return stub;
}

function buildDeps(): { deps: MetrcReconciliationJobDeps; refs: FakeRefs } {
  const logger = makeLogger();
  const refs: FakeRefs = {
    metricTransactions: {
      listReportedSince: vi.fn().mockResolvedValue([]),
      markReconciled: vi.fn((id: string) => Promise.resolve(makeRow({ id }))),
      listByReceiptIds: vi.fn().mockResolvedValue([]),
      listCompletedSalesWithoutRow: vi.fn().mockResolvedValue([]),
      createIfAbsent: vi.fn((input: { orderId: string }) =>
        Promise.resolve({ row: makeRow({ orderId: input.orderId }), created: true }),
      ),
      listByOrderIds: vi.fn().mockResolvedValue([]),
    },
    orders: { findManyByIds: vi.fn().mockResolvedValue([]) },
    orderItems: { listForOrder: vi.fn().mockResolvedValue([makeItem()]) },
    dispensaries: { listActive: vi.fn().mockResolvedValue([]) },
    metrc: {
      listActiveReceipts: vi.fn().mockResolvedValue([]),
      listInactiveReceipts: vi.fn().mockResolvedValue([]),
    },
    encryption: {
      decryptString: vi.fn().mockImplementation((cipher: unknown) => {
        if (cipher === ENC_BYTES_A) return USER_KEY_A;
        if (cipher === ENC_BYTES_B) return USER_KEY_B;
        return 'usr-key-unknown';
      }),
    },
    notifier: {
      reportFailed: vi.fn().mockResolvedValue(undefined),
      reportFailedDigest: vi.fn().mockResolvedValue(undefined),
      reconciliationDiscrepancies: vi.fn().mockResolvedValue(undefined),
    },
    metrics: {
      reportOutcome: vi.fn(),
      discrepancy: vi.fn(),
      escalation: vi.fn(),
      reportingTickCompleted: vi.fn(),
    },
    logger,
  };
  const deps: MetrcReconciliationJobDeps = {
    metricTransactions:
      refs.metricTransactions as unknown as MetrcReconciliationJobDeps['metricTransactions'],
    orders: refs.orders as unknown as MetrcReconciliationJobDeps['orders'],
    orderItems: refs.orderItems as unknown as MetrcReconciliationJobDeps['orderItems'],
    dispensaries: refs.dispensaries as unknown as MetrcReconciliationJobDeps['dispensaries'],
    metrc: refs.metrc as unknown as MetrcReconciliationJobDeps['metrc'],
    encryption: refs.encryption as unknown as MetrcReconciliationJobDeps['encryption'],
    logger: logger as unknown as Logger,
    notifier: refs.notifier,
    metrics: refs.metrics,
  };
  return { deps, refs };
}

/** One dispensary (A) with the given local rows and upstream receipts. */
function arrangeA(
  refs: FakeRefs,
  rows: readonly MetrcTransaction[],
  receipts: readonly MetrcReceipt[],
): void {
  refs.metricTransactions.listReportedSince.mockResolvedValue(rows);
  refs.orders.findManyByIds.mockResolvedValue(
    [...new Set(rows.map((r) => r.orderId))].map((id) =>
      makeOrder(id, DISPENSARY_A_ID, { deliveredAt: DELIVERED_AT }),
    ),
  );
  refs.dispensaries.listActive.mockResolvedValue([makeDispensary()]);
  refs.metrc.listActiveReceipts.mockResolvedValue(receipts);
}

describe('runMetrcReconciliationJob — orchestration', () => {
  it('returns a zero summary when nothing is active', async () => {
    const { deps } = buildDeps();
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary).toMatchObject({
      backfilled: 0,
      dispensariesProcessed: 0,
      reconciled: 0,
      errors: 0,
      discrepancies: [],
    });
  });

  it('reads [now - 7d, now] locally and pads the Metrc window by the skew', async () => {
    const { deps, refs } = buildDeps();
    arrangeA(refs, [], []);
    await runMetrcReconciliationJob({ now: NOW, deps });
    const start = new Date(NOW.getTime() - DEFAULT_WINDOW_DAYS * 24 * 60 * 60_000);
    expect(refs.metricTransactions.listReportedSince).toHaveBeenCalledWith(start, NOW);
    const window = refs.metrc.listActiveReceipts.mock.calls[0]?.[0] as {
      lastModifiedStart: Date;
      lastModifiedEnd: Date;
      licenseNumber: string;
      userKey: string;
    };
    expect(window.lastModifiedStart.getTime()).toBe(start.getTime() - METRC_WINDOW_SKEW_MS);
    expect(window.lastModifiedEnd.getTime()).toBe(NOW.getTime() + METRC_WINDOW_SKEW_MS);
    expect(window.userKey).toBe(USER_KEY_A);
    expect(refs.metrc.listInactiveReceipts).toHaveBeenCalledWith(window);
  });

  it('rejects bad overrides', async () => {
    const { deps } = buildDeps();
    await expect(
      runMetrcReconciliationJob({ now: NOW, deps: { ...deps, windowDays: 0 } }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      runMetrcReconciliationJob({ now: NOW, deps: { ...deps, discrepancyAfterHours: -1 } }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(DEFAULT_DISCREPANCY_AFTER_HOURS).toBe(24);
  });

  it('skips dispensaries without a Metrc credential', async () => {
    const { deps, refs } = buildDeps();
    refs.dispensaries.listActive.mockResolvedValue([makeDispensary({ metrcApiKeyEnc: null })]);
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.dispensariesSkipped).toBe(1);
    expect(refs.metrc.listActiveReceipts).not.toHaveBeenCalled();
  });

  it('isolates a failing dispensary from the next one', async () => {
    const { deps, refs } = buildDeps();
    refs.dispensaries.listActive.mockResolvedValue([
      makeDispensary(),
      makeDispensary({
        id: DISPENSARY_B_ID,
        licenseNumber: LICENSE_B,
        metrcApiKeyEnc: ENC_BYTES_B,
      }),
    ]);
    refs.encryption.decryptString.mockImplementationOnce(() => {
      throw new Error('bad key');
    });
    refs.metrc.listActiveReceipts.mockRejectedValueOnce(
      new ExternalServiceError('metrc', 'status 500', { status: 500 }),
    );
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.errors).toBe(2);
    expect(refs.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'metrc.reconcile.dispensary_failed' }),
      expect.any(String),
    );
  });
});

describe('runMetrcReconciliationJob — matching (audit H-7)', () => {
  it('matches by ExternalReceiptNumber even when another receipt shares the package tag', async () => {
    const { deps, refs } = buildDeps();
    const rowA1 = makeRow();
    const rowA2 = makeRow({ id: ROW_A2_ID, orderId: ORDER_A2_ID });
    arrangeA(
      refs,
      [rowA1, rowA2],
      [
        makeReceipt({ id: 1, externalReceiptNumber: ORDER_A2_ID }),
        makeReceipt({ id: 2, externalReceiptNumber: ORDER_A1_ID }),
      ],
    );
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.reconciled).toBe(2);
    expect(refs.metricTransactions.markReconciled).toHaveBeenCalledWith(ROW_A1_ID, '2');
    expect(refs.metricTransactions.markReconciled).toHaveBeenCalledWith(ROW_A2_ID, '1');
    expect(summary.discrepancies).toEqual([]);
  });

  it('consumes each receipt once: two orders on one package, one receipt → one missing', async () => {
    const { deps, refs } = buildDeps();
    const old = new Date(NOW.getTime() - 48 * 3_600_000);
    arrangeA(
      refs,
      [
        makeRow({ reportedAt: old }),
        makeRow({ id: ROW_A2_ID, orderId: ORDER_A2_ID, reportedAt: old }),
      ],
      [makeReceipt({ id: 7, externalReceiptNumber: null, salesDateTime: DELIVERED_AT })],
    );
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.reconciled).toBe(1);
    expect(summary.missingUpstream).toBe(1);
    expect(summary.unexpectedUpstream).toBe(0);
  });

  it('a content match requires the same amount and a close sales time', async () => {
    const { deps, refs } = buildDeps();
    arrangeA(
      refs,
      [makeRow({ reportedAt: NOW })],
      [
        makeReceipt({
          id: 8,
          externalReceiptNumber: null,
          salesDateTime: DELIVERED_AT,
          transactions: [
            {
              packageId: 1,
              packageLabel: 'TAG-A1-1',
              productName: 'x',
              quantity: '1',
              unitOfMeasure: 'Grams',
              totalPrice: '99.99',
            },
          ],
        }),
        makeReceipt({
          id: 9,
          externalReceiptNumber: null,
          salesDateTime: new Date(DELIVERED_AT.getTime() + 60 * 60_000),
        }),
      ],
    );
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.reconciled).toBe(0);
    expect(summary.unexpectedUpstream).toBe(2);
  });

  it('never reuses a receipt another row already holds', async () => {
    const { deps, refs } = buildDeps();
    arrangeA(
      refs,
      [makeRow({ reportedAt: NOW })],
      [makeReceipt({ id: 11, externalReceiptNumber: null, salesDateTime: DELIVERED_AT })],
    );
    refs.metricTransactions.listByReceiptIds.mockResolvedValue([
      makeRow({ id: 'other', orderId: 'other-order', metrcReceiptId: '11', status: 'reconciled' }),
    ]);
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.reconciled).toBe(0);
    expect(summary.unexpectedUpstream).toBe(0);
    expect(refs.metricTransactions.markReconciled).not.toHaveBeenCalled();
  });

  it('treats a guarded markReconciled refusal as not matched', async () => {
    const { deps, refs } = buildDeps();
    arrangeA(
      refs,
      [makeRow({ reportedAt: NOW })],
      [makeReceipt({ id: 12, externalReceiptNumber: ORDER_A1_ID })],
    );
    refs.metricTransactions.markReconciled.mockResolvedValueOnce(null);
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.reconciled).toBe(0);
  });

  it('flags duplicate receipts for one order', async () => {
    const { deps, refs } = buildDeps();
    arrangeA(
      refs,
      [makeRow({ reportedAt: NOW })],
      [
        makeReceipt({ id: 21, externalReceiptNumber: ORDER_A1_ID }),
        makeReceipt({ id: 22, externalReceiptNumber: ORDER_A1_ID }),
      ],
    );
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.reconciled).toBe(1);
    expect(summary.duplicateUpstream).toBe(1);
    expect(summary.unexpectedUpstream).toBe(0);
  });

  it('confirms an already-reconciled row, and flags a duplicate next to it', async () => {
    const { deps, refs } = buildDeps();
    arrangeA(
      refs,
      [makeRow({ status: 'reconciled', metrcReceiptId: '31' })],
      [
        makeReceipt({ id: 31, externalReceiptNumber: ORDER_A1_ID }),
        makeReceipt({ id: 32, externalReceiptNumber: ORDER_A1_ID }),
      ],
    );
    refs.metricTransactions.listByReceiptIds.mockResolvedValue([
      makeRow({ status: 'reconciled', metrcReceiptId: '31' }),
    ]);
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.alreadyReconciled).toBe(1);
    expect(summary.duplicateUpstream).toBe(1);
    expect(refs.metricTransactions.markReconciled).not.toHaveBeenCalled();
  });

  it('confirms an already-reconciled row whose receipt left the window', async () => {
    const { deps, refs } = buildDeps();
    arrangeA(refs, [makeRow({ status: 'reconciled', metrcReceiptId: '41' })], []);
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.alreadyReconciled).toBe(1);
    expect(summary.discrepancies).toEqual([]);
  });

  it('flags receipt_id_mismatch when Metrc shows a different receipt for a reconciled order', async () => {
    const { deps, refs } = buildDeps();
    arrangeA(
      refs,
      [makeRow({ status: 'reconciled', metrcReceiptId: '51' })],
      [makeReceipt({ id: 52, externalReceiptNumber: ORDER_A1_ID })],
    );
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.receiptIdMismatches).toBe(1);
    expect(summary.unexpectedUpstream).toBe(0);
  });

  it('does not flag missing_upstream inside the slack window', async () => {
    const { deps, refs } = buildDeps();
    arrangeA(refs, [makeRow({ reportedAt: new Date(NOW.getTime() - 3_600_000) })], []);
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.missingUpstream).toBe(0);
  });

  it('a row whose order items cannot be built can still match by ExternalReceiptNumber', async () => {
    const { deps, refs } = buildDeps();
    arrangeA(
      refs,
      [makeRow({ reportedAt: NOW })],
      [makeReceipt({ id: 61, externalReceiptNumber: ORDER_A1_ID })],
    );
    refs.orderItems.listForOrder.mockResolvedValue([makeItem({ metrcPackageTag: null })]);
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.reconciled).toBe(1);
  });

  it('drops rows whose order is missing from the orders map', async () => {
    const { deps, refs } = buildDeps();
    arrangeA(refs, [makeRow()], []);
    refs.orders.findManyByIds.mockResolvedValue([]);
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.discrepancies).toEqual([]);
  });
});

describe('runMetrcReconciliationJob — backfill (audit H-8)', () => {
  const CUTOFF = new Date(NOW.getTime() - DEFAULT_BACKFILL_MAX_AGE_HOURS * 3_600_000);

  it('enqueues recent completed sales that have no row, idempotently', async () => {
    const { deps, refs } = buildDeps();
    refs.metricTransactions.listCompletedSalesWithoutRow
      .mockResolvedValueOnce([ORDER_A1_ID, ORDER_A2_ID, ORDER_B1_ID])
      .mockResolvedValueOnce([]);
    refs.metricTransactions.createIfAbsent
      .mockResolvedValueOnce({ row: makeRow(), created: true })
      .mockResolvedValueOnce({ row: makeRow(), created: false })
      .mockRejectedValueOnce(new Error('db blip'));
    refs.orderItems.listForOrder.mockResolvedValue([
      makeItem(),
      makeItem({ metrcPackageTag: null }),
    ]);
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.backfilled).toBe(1);
    expect(summary.backfillHeld).toBe(0);
    expect(refs.metricTransactions.listCompletedSalesWithoutRow).toHaveBeenCalledWith(
      DEFAULT_BACKFILL_LIMIT,
      { deliveredAtOrAfter: CUTOFF },
    );
    expect(refs.metricTransactions.createIfAbsent).toHaveBeenCalledWith({
      orderId: ORDER_A1_ID,
      packageTags: ['TAG-A1-1'],
      status: 'pending',
    });
    expect(refs.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'metrc.backfill.failed', orderId: ORDER_B1_ID }),
      expect.any(String),
    );
  });

  it('holds sales older than the cutoff as failed for manual review instead of POSTing them', async () => {
    const { deps, refs } = buildDeps();
    refs.metricTransactions.listCompletedSalesWithoutRow
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([ORDER_A1_ID]);
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(refs.metricTransactions.listCompletedSalesWithoutRow).toHaveBeenCalledWith(
      DEFAULT_BACKFILL_LIMIT,
      { deliveredBefore: CUTOFF },
    );
    expect(summary.backfilled).toBe(0);
    expect(summary.backfillHeld).toBe(1);
    const input = refs.metricTransactions.createIfAbsent.mock.calls[0]?.[0] as {
      status: string;
      failureReason: string;
    };
    expect(input.status).toBe('failed');
    expect(input.failureReason.startsWith(BACKFILL_HELD_REASON_PREFIX)).toBe(true);
    expect(refs.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'metrc.backfill.held', orderId: ORDER_A1_ID }),
      expect.any(String),
    );
  });

  it('honours a configured cutoff and rejects a non-positive one', async () => {
    const { deps, refs } = buildDeps();
    await runMetrcReconciliationJob({ now: NOW, deps: { ...deps, backfillMaxAgeHours: 1 } });
    expect(refs.metricTransactions.listCompletedSalesWithoutRow).toHaveBeenCalledWith(
      DEFAULT_BACKFILL_LIMIT,
      { deliveredAtOrAfter: new Date(NOW.getTime() - 3_600_000) },
    );
    await expect(
      runMetrcReconciliationJob({ now: NOW, deps: { ...deps, backfillMaxAgeHours: 0 } }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('runMetrcReconciliationJob — receipts naming rows outside the window (audit H-7)', () => {
  function arrangeOwned(refs: FakeRefs, owner: MetrcTransaction): void {
    arrangeA(refs, [], [makeReceipt({ id: 77, externalReceiptNumber: owner.orderId })]);
    refs.metricTransactions.listByOrderIds.mockResolvedValue([owner]);
  }

  it('leaves a pending row with an ambiguous attempt to the reporting job', async () => {
    const { deps, refs } = buildDeps();
    arrangeOwned(refs, makeRow({ status: 'pending', reportedAt: null, outcomeUnknownSince: NOW }));
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(refs.metricTransactions.listByOrderIds).toHaveBeenCalledWith([ORDER_A1_ID]);
    expect(summary.discrepancies).toEqual([]);
    expect(refs.metricTransactions.markReconciled).not.toHaveBeenCalled();
  });

  it('flags a failed row whose POST actually landed, not an out-of-band POST', async () => {
    const { deps, refs } = buildDeps();
    arrangeOwned(refs, makeRow({ status: 'failed', reportedAt: null, failureReason: 'timeout' }));
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.unexpectedUpstream).toBe(0);
    expect(summary.failedButPresentUpstream).toBe(1);
    expect(summary.discrepancies[0]).toMatchObject({
      kind: 'failed_but_present_upstream',
      metrcTransactionId: ROW_A1_ID,
      orderId: ORDER_A1_ID,
      upstreamReceiptId: 77,
    });
    expect(refs.notifier.reconciliationDiscrepancies).toHaveBeenCalledWith(
      expect.objectContaining({ kinds: ['failed_but_present_upstream'] }),
    );
  });

  it('flags a pending row with no outstanding attempt whose receipt already exists', async () => {
    const { deps, refs } = buildDeps();
    arrangeOwned(refs, makeRow({ status: 'pending', reportedAt: null }));
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.failedButPresentUpstream).toBe(1);
    expect(summary.unexpectedUpstream).toBe(0);
  });

  it('reconciles a reported row that fell out of the window', async () => {
    const { deps, refs } = buildDeps();
    arrangeOwned(refs, makeRow({ status: 'reported' }));
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(refs.metricTransactions.markReconciled).toHaveBeenCalledWith(ROW_A1_ID, '77');
    expect(summary.reconciled).toBe(1);
    expect(summary.discrepancies).toEqual([]);
  });

  it('flags a second receipt for an order reconciled elsewhere as a duplicate', async () => {
    const { deps, refs } = buildDeps();
    arrangeOwned(refs, makeRow({ status: 'reconciled', metrcReceiptId: '5' }));
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.duplicateUpstream).toBe(1);
    expect(summary.unexpectedUpstream).toBe(0);
  });

  it('still calls a receipt with an unknown or non-uuid external number unexpected', async () => {
    const { deps, refs } = buildDeps();
    arrangeA(
      refs,
      [],
      [
        makeReceipt({ id: 1, externalReceiptNumber: 'POS-123' }),
        makeReceipt({ id: 2, externalReceiptNumber: ORDER_B1_ID }),
      ],
    );
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(refs.metricTransactions.listByOrderIds).toHaveBeenCalledWith([ORDER_B1_ID]);
    expect(summary.unexpectedUpstream).toBe(2);
  });
});

describe('runMetrcReconciliationJob — escalation (audit H-9)', () => {
  it('emails one summary per dispensary with discrepancies and counts each kind', async () => {
    const { deps, refs } = buildDeps();
    arrangeA(
      refs,
      [],
      [
        makeReceipt({ id: 71, externalReceiptNumber: null }),
        makeReceipt({ id: 72, externalReceiptNumber: null }),
      ],
    );
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.unexpectedUpstream).toBe(2);
    expect(refs.notifier.reconciliationDiscrepancies).toHaveBeenCalledWith({
      dispensaryId: DISPENSARY_A_ID,
      kinds: ['unexpected_upstream'],
      discrepancyCount: 2,
    });
    expect(refs.metrics.discrepancy).toHaveBeenCalledTimes(2);
    expect(refs.metrics.escalation).toHaveBeenCalledWith('discrepancy', 'sent');
  });

  it('records a failed escalation without failing the run', async () => {
    const { deps, refs } = buildDeps();
    arrangeA(refs, [], [makeReceipt({ id: 81, externalReceiptNumber: null })]);
    refs.notifier.reconciliationDiscrepancies.mockRejectedValueOnce(new Error('resend down'));
    const summary = await runMetrcReconciliationJob({ now: NOW, deps });
    expect(summary.errors).toBe(0);
    expect(refs.metrics.escalation).toHaveBeenCalledWith('discrepancy', 'failed');
  });

  it('works without a notifier or metrics sink', async () => {
    const { deps, refs } = buildDeps();
    arrangeA(refs, [], [makeReceipt({ id: 91, externalReceiptNumber: null })]);
    const bare: MetrcReconciliationJobDeps = { ...deps };
    delete (bare as { notifier?: unknown }).notifier;
    delete (bare as { metrics?: unknown }).metrics;
    const summary = await runMetrcReconciliationJob({ now: NOW, deps: bare });
    expect(summary.unexpectedUpstream).toBe(1);
  });
});

describe('__INTERNALS__', () => {
  it('groupRowsByDispensary splits rows by their order dispensary', () => {
    const orders = new Map([
      [ORDER_A1_ID, makeOrder(ORDER_A1_ID, DISPENSARY_A_ID)],
      [ORDER_B1_ID, makeOrder(ORDER_B1_ID, DISPENSARY_B_ID)],
    ]);
    const grouped = __INTERNALS__.groupRowsByDispensary(
      [
        makeRow(),
        makeRow({ id: ROW_A2_ID, orderId: ORDER_A1_ID }),
        makeRow({ id: ROW_B1_ID, orderId: ORDER_B1_ID }),
        makeRow({ id: 'orphan', orderId: 'missing' }),
      ],
      orders,
    );
    expect(grouped.get(DISPENSARY_A_ID)?.length).toBe(2);
    expect(grouped.get(DISPENSARY_B_ID)?.length).toBe(1);
  });

  it('formatDurationHours renders one decimal', () => {
    expect(__INTERNALS__.formatDurationHours(5_400_000)).toBe('1.5h');
  });
});
