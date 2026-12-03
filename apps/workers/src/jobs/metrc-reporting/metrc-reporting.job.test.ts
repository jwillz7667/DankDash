/**
 * Metrc reporting worker — per-row outcome tests.
 *
 * Hand-rolled fakes for every dep cover the outcome surface: success,
 * the failure taxonomy (connect / retryable / unknown outcome / rejected),
 * lookup-before-re-POST, lease fencing, data-integrity terminal paths,
 * per-row crash isolation and escalation.
 */
import { type Logger } from '@dankdash/config';
import { type Dispensary, type MetrcTransaction, type Order, type OrderItem } from '@dankdash/db';
import { type CreateReceiptInput, type MetrcReceipt } from '@dankdash/metrc';
import { ExternalServiceError, ValidationError } from '@dankdash/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type MetrcMetrics } from '../../instrumentation/metrc-metrics.js';
import { ESCALATION_BATCH_LIMIT, nextEscalationAttemptAt } from '../metrc-shared/escalation.js';
import { MAX_RETRY_ATTEMPTS, RETRY_DELAYS_MS } from './backoff.js';
import {
  DEFAULT_CLAIM_LIMIT,
  DEFAULT_LEASE_MS,
  LOOKUP_SKEW_MS,
  __INTERNALS__,
  runMetrcReportingJob,
  type MetrcReportingJobDeps,
} from './metrc-reporting.job.js';

const NOW = new Date('2026-05-19T12:00:00.000Z');
const DELIVERED_AT = new Date('2026-05-19T11:50:00.000Z');
const ORDER_ID = '00000000-0000-7000-8000-000000000001';
const DISPENSARY_ID = '00000000-0000-7000-8000-000000000002';
const METRC_TXN_ID = '00000000-0000-7000-8000-000000000003';
const LICENSE_NUMBER = 'MN-CR-0042';
const USER_KEY_PLAINTEXT = 'usr-key-decrypted';
const ENC_KEY_BYTES = new Uint8Array([1, 2, 3, 4]);

function makeOrder(overrides: Partial<Order> = {}): Order {
  // The job only reads .status, .deliveredAt, .dispensaryId; the rest
  // are required-by-type filler. Casting through `as unknown` keeps the
  // type surface honest without forcing every CHECK-constraint field to
  // have a meaningful value here.
  return {
    id: ORDER_ID,
    shortCode: 'D-TEST01',
    userId: '00000000-0000-7000-8000-0000000000aa',
    dispensaryId: DISPENSARY_ID,
    driverId: '00000000-0000-7000-8000-0000000000bb',
    deliveryAddressId: '00000000-0000-7000-8000-0000000000cc',
    status: 'delivered',
    statusChangedAt: DELIVERED_AT,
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
    placedAt: new Date('2026-05-19T10:00:00.000Z'),
    paymentFailedAt: null,
    acceptedAt: new Date('2026-05-19T10:05:00.000Z'),
    rejectedAt: null,
    preppingAt: new Date('2026-05-19T10:10:00.000Z'),
    preparedAt: new Date('2026-05-19T10:25:00.000Z'),
    awaitingDriverAt: new Date('2026-05-19T10:30:00.000Z'),
    dispatchFailedAt: null,
    driverAssignedAt: new Date('2026-05-19T10:35:00.000Z'),
    enRoutePickupAt: new Date('2026-05-19T10:40:00.000Z'),
    pickedUpAt: new Date('2026-05-19T11:00:00.000Z'),
    enRouteDropoffAt: new Date('2026-05-19T11:10:00.000Z'),
    arrivedAtDropoffAt: new Date('2026-05-19T11:40:00.000Z'),
    idScanPendingAt: new Date('2026-05-19T11:45:00.000Z'),
    deliveredAt: DELIVERED_AT,
    returnedToStoreAt: null,
    canceledAt: null,
    canceledBy: null,
    cancelReason: null,
    disputedAt: null,
    deliveryIdScanRef: 'scan_abc',
    deliveryIdScanPassed: true,
    deliveryIdScanAt: new Date('2026-05-19T11:48:00.000Z'),
    customerRating: null,
    customerReview: null,
    dispensaryRating: null,
    driverRating: null,
    ratedAt: null,
    createdAt: new Date('2026-05-19T10:00:00.000Z'),
    updatedAt: new Date('2026-05-19T11:50:01.000Z'),
    ...overrides,
  };
}

function makeDispensary(overrides: Partial<Dispensary> = {}): Dispensary {
  // metrcApiKeyEnc is `bytea | null` (`Uint8Array` in JS). Empty Uint8Array
  // would still be "present" — the job only treats `null` as unprovisioned.
  return {
    id: DISPENSARY_ID,
    legalName: 'Test Dispensary LLC',
    dba: null,
    licenseNumber: LICENSE_NUMBER,
    licenseType: 'microbusiness',
    licenseIssuedAt: '2025-01-01',
    licenseExpiresAt: '2027-01-01',
    metrcFacilityId: 'MNF-001',
    metrcApiKeyEnc: ENC_KEY_BYTES,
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

function makeItem(overrides: Partial<OrderItem> = {}): OrderItem {
  return {
    id: '00000000-0000-7000-8000-000000000010',
    orderId: ORDER_ID,
    listingId: '00000000-0000-7000-8000-000000000020',
    productSnapshot: { productType: 'flower', name: 'OG Kush 1g' },
    metrcPackageTag: '1A4FF01000000220000123',
    quantity: 1,
    unitPriceCents: 10_000,
    lineSubtotalCents: 10_000,
    thcMgTotal: '180.000',
    cbdMgTotal: '0.000',
    weightGramsTotal: '1.000',
    cannabisTaxCents: 1_000,
    salesTaxCents: 825,
    createdAt: new Date('2026-05-19T10:00:00.000Z'),
    ...overrides,
  };
}

function makeRow(overrides: Partial<MetrcTransaction> = {}): MetrcTransaction {
  return {
    id: METRC_TXN_ID,
    orderId: ORDER_ID,
    metrcReceiptId: null,
    packageTags: ['1A4FF01000000220000123'],
    reportedAt: null,
    status: 'pending',
    retryCount: 0,
    nextRetryAt: new Date('2026-05-19T11:55:00.000Z'),
    responsePayload: null,
    failureReason: null,
    leaseToken: 'lease-token-1',
    outcomeUnknownSince: null,
    escalatedAt: null,
    escalationAttempts: 0,
    escalationNextAttemptAt: null,
    createdAt: new Date('2026-05-19T11:50:01.000Z'),
    updatedAt: new Date('2026-05-19T11:50:01.000Z'),
    ...overrides,
  };
}

function silentLogger(): Logger {
  const noop = (): void => undefined;
  const stub: Record<string, unknown> = {
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    trace: noop,
    fatal: noop,
  };
  stub['child'] = (): Logger => stub as unknown as Logger;
  return stub as unknown as Logger;
}

const LEASE = 'lease-token-1';

interface FakeRefs {
  metricTransactions: {
    claimNextDue: ReturnType<typeof vi.fn>;
    markAttemptStarted: ReturnType<typeof vi.fn>;
    markReported: ReturnType<typeof vi.fn>;
    scheduleRetry: ReturnType<typeof vi.fn>;
    markFailedTerminal: ReturnType<typeof vi.fn>;
    listByReceiptIds: ReturnType<typeof vi.fn>;
    listUnescalatedFailed: ReturnType<typeof vi.fn>;
    markEscalated: ReturnType<typeof vi.fn>;
    deferEscalation: ReturnType<typeof vi.fn>;
  };
  orders: { findById: ReturnType<typeof vi.fn> };
  orderItems: { listForOrder: ReturnType<typeof vi.fn> };
  dispensaries: { findById: ReturnType<typeof vi.fn> };
  metrc: {
    createReceipt: ReturnType<typeof vi.fn>;
    listActiveReceipts: ReturnType<typeof vi.fn>;
    listInactiveReceipts: ReturnType<typeof vi.fn>;
  };
  encryption: { decryptString: ReturnType<typeof vi.fn> };
  metrics: {
    reportOutcome: ReturnType<typeof vi.fn>;
    reportingTickCompleted: ReturnType<typeof vi.fn>;
  } & MetrcMetrics;
}

function buildDeps(rows: readonly MetrcTransaction[] = [makeRow()]): {
  deps: MetrcReportingJobDeps;
  refs: FakeRefs;
} {
  const queue = [...rows];
  const ok = (): Promise<MetrcTransaction> => Promise.resolve(makeRow());
  const refs: FakeRefs = {
    metricTransactions: {
      claimNextDue: vi.fn(() => Promise.resolve(queue.shift() ?? null)),
      markAttemptStarted: vi.fn(() => Promise.resolve(true)),
      markReported: vi.fn(ok),
      scheduleRetry: vi.fn(ok),
      markFailedTerminal: vi.fn(ok),
      listByReceiptIds: vi.fn(() => Promise.resolve([])),
      listUnescalatedFailed: vi.fn(() => Promise.resolve([])),
      markEscalated: vi.fn(() => Promise.resolve(true)),
      deferEscalation: vi.fn(() => Promise.resolve(true)),
    },
    orders: { findById: vi.fn(() => Promise.resolve(makeOrder())) },
    orderItems: { listForOrder: vi.fn(() => Promise.resolve([makeItem()])) },
    dispensaries: { findById: vi.fn(() => Promise.resolve(makeDispensary())) },
    metrc: {
      createReceipt: vi.fn(() =>
        Promise.resolve({ acceptedAt: new Date('2026-05-19T12:00:01.000Z') }),
      ),
      listActiveReceipts: vi.fn(() => Promise.resolve([])),
      listInactiveReceipts: vi.fn(() => Promise.resolve([])),
    },
    encryption: { decryptString: vi.fn().mockReturnValue(USER_KEY_PLAINTEXT) },
    metrics: {
      reportOutcome: vi.fn(),
      discrepancy: vi.fn(),
      escalation: vi.fn(),
      reportingTickCompleted: vi.fn(),
    },
  };
  const deps: MetrcReportingJobDeps = {
    metricTransactions:
      refs.metricTransactions as unknown as MetrcReportingJobDeps['metricTransactions'],
    orders: refs.orders as unknown as MetrcReportingJobDeps['orders'],
    orderItems: refs.orderItems as unknown as MetrcReportingJobDeps['orderItems'],
    dispensaries: refs.dispensaries as unknown as MetrcReportingJobDeps['dispensaries'],
    metrc: refs.metrc as unknown as MetrcReportingJobDeps['metrc'],
    encryption: refs.encryption as unknown as MetrcReportingJobDeps['encryption'],
    logger: silentLogger(),
    metrics: refs.metrics,
    clock: () => NOW,
  };
  return { deps, refs };
}

function metrcError(kind: string, extra: Record<string, unknown> = {}): ExternalServiceError {
  return new ExternalServiceError('metrc', `metrc ${kind}`, { failureKind: kind, ...extra });
}

function receipt(overrides: Partial<MetrcReceipt> = {}): MetrcReceipt {
  return {
    id: 501,
    receiptNumber: 'R-501',
    externalReceiptNumber: ORDER_ID,
    salesDateTime: DELIVERED_AT,
    salesCustomerType: 'Consumer',
    totalPackages: 1,
    totalPrice: '100.00',
    transactions: [
      {
        packageId: 1,
        packageLabel: '1A4FF01000000220000123',
        productName: 'OG Kush 1g',
        quantity: '1',
        unitOfMeasure: 'Grams',
        totalPrice: '100',
      },
    ],
    lastModified: NOW,
    ...overrides,
  };
}

describe('runMetrcReportingJob — claiming', () => {
  it('claims one row at a time with the lease, up to the claim limit', async () => {
    const rows = [makeRow({ id: 'r1' }), makeRow({ id: 'r2' }), makeRow({ id: 'r3' })];
    const { deps, refs } = buildDeps(rows);
    const summary = await runMetrcReportingJob({ now: NOW, deps: { ...deps, claimLimit: 2 } });
    expect(summary.claimed).toBe(2);
    expect(summary.reported).toBe(2);
    expect(refs.metricTransactions.claimNextDue).toHaveBeenCalledTimes(2);
    expect(refs.metricTransactions.claimNextDue).toHaveBeenCalledWith(NOW, DEFAULT_LEASE_MS);
    expect(DEFAULT_CLAIM_LIMIT).toBe(25);
  });

  it('returns a zero summary when nothing is due, and still stamps the tick', async () => {
    const { deps, refs } = buildDeps([]);
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary).toEqual({
      claimed: 0,
      reported: 0,
      recovered: 0,
      retried: 0,
      failedTerminal: 0,
      leaseLost: 0,
      errors: 0,
      escalated: 0,
    });
    expect(refs.metrics.reportingTickCompleted).toHaveBeenCalledWith(NOW);
  });

  it('stops claiming once the tick budget is spent', async () => {
    const { deps, refs } = buildDeps([makeRow(), makeRow()]);
    let t = NOW.getTime();
    const clock = (): Date => {
      const d = new Date(t);
      t += 30_000;
      return d;
    };
    const summary = await runMetrcReportingJob({
      now: NOW,
      deps: { ...deps, clock, tickBudgetMs: 20_000 },
    });
    expect(summary.claimed).toBe(1);
    expect(refs.metricTransactions.claimNextDue).toHaveBeenCalledTimes(1);
  });

  it('refuses a row deadline that could outlive the lease', async () => {
    const { deps } = buildDeps();
    await expect(
      runMetrcReportingJob({ now: NOW, deps: { ...deps, leaseMs: 30_000, rowTimeoutMs: 30_000 } }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('counts a claimed row without a lease token as an error and does not touch Metrc', async () => {
    const { deps, refs } = buildDeps([makeRow({ leaseToken: null })]);
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.errors).toBe(1);
    expect(refs.metrc.createReceipt).not.toHaveBeenCalled();
  });
});

describe('runMetrcReportingJob — happy path', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('POSTs with the order id as ExternalReceiptNumber, an abort signal, and a write-ahead marker', async () => {
    const { deps, refs } = buildDeps();
    refs.orderItems.listForOrder.mockResolvedValueOnce([
      makeItem({ metrcPackageTag: 'TAG-A', weightGramsTotal: '1.000' }),
      makeItem({
        id: '00000000-0000-7000-8000-000000000032',
        productSnapshot: { productType: 'edible' },
        metrcPackageTag: 'TAG-B',
        quantity: 2,
        lineSubtotalCents: 4_000,
      }),
    ]);

    const summary = await runMetrcReportingJob({ now: NOW, deps });

    expect(summary.reported).toBe(1);
    const callArg = refs.metrc.createReceipt.mock.calls[0]?.[0] as CreateReceiptInput;
    expect(callArg.externalReceiptNumber).toBe(ORDER_ID);
    expect(callArg.signal).toBeInstanceOf(AbortSignal);
    expect(callArg.salesDateTime).toBe(DELIVERED_AT);
    expect(callArg.userKey).toBe(USER_KEY_PLAINTEXT);
    expect(callArg.transactions).toEqual([
      {
        packageLabel: 'TAG-A',
        quantity: '1.000',
        unitOfMeasure: 'Grams',
        totalAmountCents: 10_000,
      },
      { packageLabel: 'TAG-B', quantity: '2', unitOfMeasure: 'Each', totalAmountCents: 4_000 },
    ]);
    expect(refs.metricTransactions.markAttemptStarted).toHaveBeenCalledWith(
      METRC_TXN_ID,
      LEASE,
      NOW,
    );
    expect(refs.metricTransactions.markReported).toHaveBeenCalledWith(METRC_TXN_ID, LEASE, {
      acceptedAt: '2026-05-19T12:00:01.000Z',
      transactionCount: 2,
    });
    expect(refs.metrics.reportOutcome).toHaveBeenCalledWith('reported');
  });

  it('reports a disputed order that has delivered_at (audit H-6b)', async () => {
    const { deps, refs } = buildDeps();
    refs.orders.findById.mockResolvedValueOnce(makeOrder({ status: 'disputed' }));
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.reported).toBe(1);
    expect(refs.metricTransactions.scheduleRetry).not.toHaveBeenCalled();
  });

  it('aborts the Metrc call when the row deadline passes', async () => {
    vi.useFakeTimers();
    try {
      const { deps, refs } = buildDeps();
      refs.metrc.createReceipt.mockImplementationOnce(
        (input: CreateReceiptInput) =>
          new Promise((_resolve, reject) => {
            input.signal?.addEventListener('abort', () => {
              reject(metrcError('unknown_outcome'));
            });
          }),
      );
      const pending = runMetrcReportingJob({ now: NOW, deps: { ...deps, rowTimeoutMs: 1_000 } });
      await vi.advanceTimersByTimeAsync(1_001);
      const summary = await pending;
      expect(summary.retried).toBe(1);
      const retryArg = refs.metricTransactions.scheduleRetry.mock.calls[0]?.[2] as {
        outcomeUnknownSince: Date;
      };
      expect(retryArg.outcomeUnknownSince).toBe(NOW);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('runMetrcReportingJob — failure taxonomy (audit C-3, M-10)', () => {
  it.each([
    ['connect', null],
    ['retryable_status', null],
  ])('%s failures retry without an unknown-outcome marker', async (kind) => {
    const { deps, refs } = buildDeps();
    refs.metrc.createReceipt.mockRejectedValueOnce(metrcError(kind));
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.retried).toBe(1);
    expect(refs.metricTransactions.scheduleRetry).toHaveBeenCalledWith(
      METRC_TXN_ID,
      LEASE,
      expect.objectContaining({
        nextRetryAt: new Date(NOW.getTime() + RETRY_DELAYS_MS[0]!),
        outcomeUnknownSince: null,
      }),
    );
  });

  it('a connect failure keeps an earlier unknown-outcome marker', async () => {
    const earlier = new Date('2026-05-19T11:58:00.000Z');
    const { deps, refs } = buildDeps([makeRow({ outcomeUnknownSince: earlier })]);
    refs.metrc.listActiveReceipts.mockRejectedValueOnce(metrcError('connect'));
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.retried).toBe(1);
    // Lookup failed: marker untouched and no POST.
    expect(refs.metrc.createReceipt).not.toHaveBeenCalled();
    const arg = refs.metricTransactions.scheduleRetry.mock.calls[0]?.[2] as Record<string, unknown>;
    expect('outcomeUnknownSince' in arg).toBe(false);
    expect(arg['failureReason']).toMatch(/^receipt lookup failed/);
  });

  it('unknown_outcome (post-send timeout, 502/504) retries with the marker set', async () => {
    const { deps, refs } = buildDeps();
    refs.metrc.createReceipt.mockRejectedValueOnce(metrcError('unknown_outcome', { status: 504 }));
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.retried).toBe(1);
    expect(refs.metricTransactions.scheduleRetry).toHaveBeenCalledWith(
      METRC_TXN_ID,
      LEASE,
      expect.objectContaining({
        outcomeUnknownSince: NOW,
        failureReason: expect.stringMatching(/\[504\]/) as unknown,
      }),
    );
  });

  it('a non-Metrc throw from the client is treated as unknown outcome, never terminal', async () => {
    const { deps, refs } = buildDeps();
    refs.metrc.createReceipt.mockRejectedValueOnce(new Error('socket hang up'));
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.retried).toBe(1);
    expect(refs.metricTransactions.markFailedTerminal).not.toHaveBeenCalled();
  });

  it.each(['rejected', 'local'])('%s failures are terminal', async (kind) => {
    const { deps, refs } = buildDeps();
    refs.metrc.createReceipt.mockRejectedValueOnce(metrcError(kind, { status: 422 }));
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.failedTerminal).toBe(1);
    expect(refs.metrics.reportOutcome).toHaveBeenCalledWith('failed_terminal');
  });

  it('terminates once the ladder is exhausted', async () => {
    const { deps, refs } = buildDeps([makeRow({ retryCount: MAX_RETRY_ATTEMPTS })]);
    refs.metrc.createReceipt.mockRejectedValueOnce(metrcError('connect'));
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.failedTerminal).toBe(1);
    expect(refs.metricTransactions.markFailedTerminal.mock.calls[0]?.[2]).toMatch(
      /retry budget exhausted/,
    );
  });
});

describe('runMetrcReportingJob — lookup before re-POST', () => {
  const unknownSince = new Date('2026-05-19T11:59:00.000Z');

  it('finds the earlier receipt by ExternalReceiptNumber and does not re-POST', async () => {
    const { deps, refs } = buildDeps([makeRow({ outcomeUnknownSince: unknownSince })]);
    refs.metrc.listInactiveReceipts.mockResolvedValueOnce([receipt()]);
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.recovered).toBe(1);
    expect(refs.metrc.createReceipt).not.toHaveBeenCalled();
    expect(refs.metricTransactions.markReported).toHaveBeenCalledWith(
      METRC_TXN_ID,
      LEASE,
      expect.objectContaining({ recoveredReceiptId: 501 }),
    );
    const window = refs.metrc.listActiveReceipts.mock.calls[0]?.[0] as {
      lastModifiedStart: Date;
      lastModifiedEnd: Date;
    };
    expect(window.lastModifiedStart.getTime()).toBe(unknownSince.getTime() - LOOKUP_SKEW_MS);
    expect(window.lastModifiedEnd.getTime()).toBe(NOW.getTime() + LOOKUP_SKEW_MS);
    expect(refs.metrics.reportOutcome).toHaveBeenCalledWith('recovered');
  });

  it('ignores a matching-content receipt that another row already holds', async () => {
    const { deps, refs } = buildDeps([makeRow({ outcomeUnknownSince: unknownSince })]);
    refs.metrc.listActiveReceipts.mockResolvedValueOnce([receipt({ externalReceiptNumber: null })]);
    refs.metricTransactions.listByReceiptIds.mockResolvedValueOnce([
      makeRow({ id: 'other', orderId: 'other-order', metrcReceiptId: '501' }),
    ]);
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.reported).toBe(1);
    expect(refs.metrc.createReceipt).toHaveBeenCalledTimes(1);
  });

  it('re-POSTs when Metrc has no receipt for the order', async () => {
    const { deps, refs } = buildDeps([makeRow({ outcomeUnknownSince: unknownSince })]);
    refs.metrc.listActiveReceipts.mockResolvedValueOnce([
      receipt({ id: 9, externalReceiptNumber: 'another-order' }),
    ]);
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.reported).toBe(1);
    expect(refs.metrc.createReceipt).toHaveBeenCalledTimes(1);
  });
});

describe('runMetrcReportingJob — fencing (audit H-6)', () => {
  it('reports lease loss when the outcome write finds another owner', async () => {
    const { deps, refs } = buildDeps();
    refs.metricTransactions.markReported.mockResolvedValueOnce(null);
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.leaseLost).toBe(1);
    expect(refs.metrics.reportOutcome).toHaveBeenCalledWith('lease_lost');
  });

  it('does not POST when the write-ahead marker finds the lease gone', async () => {
    const { deps, refs } = buildDeps();
    refs.metricTransactions.markAttemptStarted.mockResolvedValueOnce(false);
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.leaseLost).toBe(1);
    expect(refs.metrc.createReceipt).not.toHaveBeenCalled();
  });

  it('reports lease loss on fenced retry and terminal writes too', async () => {
    const { deps, refs } = buildDeps([makeRow(), makeRow()]);
    refs.metrc.createReceipt
      .mockRejectedValueOnce(metrcError('connect'))
      .mockRejectedValueOnce(metrcError('rejected'));
    refs.metricTransactions.scheduleRetry.mockResolvedValueOnce(null);
    refs.metricTransactions.markFailedTerminal.mockResolvedValueOnce(null);
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.leaseLost).toBe(2);
  });
});

describe('runMetrcReportingJob — data-integrity terminal paths', () => {
  it.each([
    ['order not found', (r: FakeRefs) => r.orders.findById.mockResolvedValueOnce(null)],
    [
      'is not a completed sale',
      (r: FakeRefs) =>
        r.orders.findById.mockResolvedValueOnce(
          makeOrder({ status: 'canceled', deliveredAt: null }),
        ),
    ],
    ['dispensary not found', (r: FakeRefs) => r.dispensaries.findById.mockResolvedValueOnce(null)],
    [
      'not provisioned',
      (r: FakeRefs) =>
        r.dispensaries.findById.mockResolvedValueOnce(makeDispensary({ metrcApiKeyEnc: null })),
    ],
    ['no order_items', (r: FakeRefs) => r.orderItems.listForOrder.mockResolvedValueOnce([])],
    [
      'no metrc_package_tag',
      (r: FakeRefs) =>
        r.orderItems.listForOrder.mockResolvedValueOnce([makeItem({ metrcPackageTag: null })]),
    ],
    [
      'missing productType',
      (r: FakeRefs) =>
        r.orderItems.listForOrder.mockResolvedValueOnce([makeItem({ productSnapshot: {} })]),
    ],
    [
      'decrypt failed',
      (r: FakeRefs) =>
        r.encryption.decryptString.mockImplementationOnce(() => {
          throw new Error('bad tag');
        }),
    ],
  ])('terminates when %s', async (reason, arrange) => {
    const { deps, refs } = buildDeps();
    arrange(refs);
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.failedTerminal).toBe(1);
    expect(refs.metricTransactions.markFailedTerminal.mock.calls[0]?.[2]).toContain(reason);
    expect(refs.metrc.createReceipt).not.toHaveBeenCalled();
  });

  it('isolates an unexpected per-row crash and keeps going', async () => {
    const { deps, refs } = buildDeps([makeRow(), makeRow()]);
    refs.orders.findById.mockRejectedValueOnce(new Error('pool drained'));
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.errors).toBe(1);
    expect(summary.reported).toBe(1);
    expect(refs.metrics.reportOutcome).toHaveBeenCalledWith('error');
  });

  it('settles a crashed row on the retry ladder with a fenced write (audit H-6/H-9)', async () => {
    const { deps, refs } = buildDeps([makeRow({ retryCount: 2 })]);
    refs.orderItems.listForOrder.mockRejectedValueOnce(new Error('row-specific bug'));
    await runMetrcReportingJob({ now: NOW, deps });
    expect(refs.metricTransactions.scheduleRetry).toHaveBeenCalledTimes(1);
    const [id, lease, input] = refs.metricTransactions.scheduleRetry.mock.calls[0] as [
      string,
      string,
      Record<string, unknown>,
    ];
    expect(id).toBe(METRC_TXN_ID);
    expect(lease).toBe(LEASE);
    expect(input['nextRetryAt']).toEqual(new Date(NOW.getTime() + (RETRY_DELAYS_MS[2] ?? 0)));
    expect(String(input['failureReason'])).toContain('row-specific bug');
    // The write-ahead marker owns outcome_unknown_since; the crash path
    // must not clear or overwrite it.
    expect(input).not.toHaveProperty('outcomeUnknownSince');
  });

  it('keeps the unknown-outcome marker when the crash happens after the POST went out', async () => {
    const { deps, refs } = buildDeps([makeRow()]);
    refs.metricTransactions.markReported.mockRejectedValueOnce(new Error('connection reset'));
    await runMetrcReportingJob({ now: NOW, deps });
    expect(refs.metricTransactions.markAttemptStarted).toHaveBeenCalledTimes(1);
    expect(refs.metrc.createReceipt).toHaveBeenCalledTimes(1);
    const input = refs.metricTransactions.scheduleRetry.mock.calls[0]?.[2] as Record<
      string,
      unknown
    >;
    expect(input).not.toHaveProperty('outcomeUnknownSince');
  });

  it('fails a repeatedly crashing row terminal once the ladder is spent, so it is escalated', async () => {
    const { deps, refs } = buildDeps([makeRow({ retryCount: MAX_RETRY_ATTEMPTS })]);
    refs.orders.findById.mockRejectedValueOnce(new Error('always throws for this row'));
    await runMetrcReportingJob({ now: NOW, deps });
    expect(refs.metricTransactions.scheduleRetry).not.toHaveBeenCalled();
    expect(refs.metricTransactions.markFailedTerminal).toHaveBeenCalledTimes(1);
    expect(refs.metricTransactions.markFailedTerminal.mock.calls[0]?.[2]).toContain(
      'retry budget exhausted',
    );
  });

  it('leaves the row leased when even the settle write fails', async () => {
    const { deps, refs } = buildDeps([makeRow(), makeRow()]);
    refs.orders.findById.mockRejectedValueOnce(new Error('db down'));
    refs.metricTransactions.scheduleRetry.mockRejectedValueOnce(new Error('db down'));
    const summary = await runMetrcReportingJob({ now: NOW, deps });
    expect(summary.errors).toBe(1);
    expect(summary.reported).toBe(1);
  });
});

describe('runMetrcReportingJob — shutdown (audit M-5)', () => {
  it('finishes the current row, claims no more, and skips escalation once shutdown starts', async () => {
    const { deps, refs } = buildDeps([makeRow({ id: 'r1' }), makeRow({ id: 'r2' }), makeRow()]);
    let accepting = true;
    refs.metrc.createReceipt.mockImplementationOnce(() => {
      accepting = false;
      return Promise.resolve({ acceptedAt: NOW });
    });
    const notifier = {
      reportFailed: vi.fn(() => Promise.resolve()),
      reportFailedDigest: vi.fn(() => Promise.resolve()),
      reconciliationDiscrepancies: vi.fn(() => Promise.resolve()),
    };
    const summary = await runMetrcReportingJob({
      now: NOW,
      deps: { ...deps, notifier },
      shouldContinue: () => accepting,
    });
    expect(summary.claimed).toBe(1);
    expect(summary.reported).toBe(1);
    expect(refs.metricTransactions.claimNextDue).toHaveBeenCalledTimes(1);
    expect(refs.metricTransactions.listUnescalatedFailed).not.toHaveBeenCalled();
  });
});

describe('runMetrcReportingJob — escalation (audit H-9)', () => {
  it('escalates unescalated terminal failures after the tick and stamps them', async () => {
    const { deps, refs } = buildDeps([]);
    const failed = makeRow({ status: 'failed', failureReason: '[422] bad tag' });
    refs.metricTransactions.listUnescalatedFailed.mockResolvedValueOnce([failed]);
    const notifier = {
      reportFailed: vi.fn(() => Promise.resolve()),
      reportFailedDigest: vi.fn(() => Promise.resolve()),
      reconciliationDiscrepancies: vi.fn(() => Promise.resolve()),
    };
    const summary = await runMetrcReportingJob({ now: NOW, deps: { ...deps, notifier } });
    expect(summary.escalated).toBe(1);
    expect(notifier.reportFailed).toHaveBeenCalledWith({
      metrcTransactionId: METRC_TXN_ID,
      orderId: ORDER_ID,
      dispensaryId: DISPENSARY_ID,
      reason: '[422] bad tag',
    });
    expect(refs.metricTransactions.markEscalated).toHaveBeenCalledWith(METRC_TXN_ID, NOW);
    expect(refs.metrics.escalation).toHaveBeenCalledWith('report_failed', 'sent');
  });

  it('does not stamp a row whose alert failed, and defers its next attempt with backoff', async () => {
    const { deps, refs } = buildDeps([]);
    refs.metricTransactions.listUnescalatedFailed.mockResolvedValueOnce([
      makeRow({ status: 'failed', failureReason: null, escalationAttempts: 2 }),
    ]);
    refs.orders.findById.mockResolvedValueOnce(null);
    const notifier = {
      reportFailed: vi.fn(() => Promise.reject(new Error('resend down'))),
      reportFailedDigest: vi.fn(() => Promise.resolve()),
      reconciliationDiscrepancies: vi.fn(() => Promise.resolve()),
    };
    const summary = await runMetrcReportingJob({ now: NOW, deps: { ...deps, notifier } });
    expect(summary.escalated).toBe(0);
    expect(notifier.reportFailed).toHaveBeenCalledWith(
      expect.objectContaining({ dispensaryId: null, reason: 'unknown' }),
    );
    expect(refs.metricTransactions.markEscalated).not.toHaveBeenCalled();
    // Third failed attempt: 5 min * 2^2 = 20 min.
    expect(refs.metricTransactions.deferEscalation).toHaveBeenCalledWith(
      METRC_TXN_ID,
      new Date(NOW.getTime() + 20 * 60_000),
    );
    expect(refs.metrics.escalation).toHaveBeenCalledWith('report_failed', 'failed');
  });

  it('reads only rows whose escalation backoff has elapsed', async () => {
    const { deps, refs } = buildDeps([]);
    const notifier = {
      reportFailed: vi.fn(() => Promise.resolve()),
      reportFailedDigest: vi.fn(() => Promise.resolve()),
      reconciliationDiscrepancies: vi.fn(() => Promise.resolve()),
    };
    await runMetrcReportingJob({ now: NOW, deps: { ...deps, notifier } });
    expect(refs.metricTransactions.listUnescalatedFailed).toHaveBeenCalledWith(
      ESCALATION_BATCH_LIMIT,
      NOW,
    );
  });

  it('sends one digest per dispensary for several failures instead of one email each', async () => {
    const { deps, refs } = buildDeps([]);
    const OTHER_DISPENSARY = '00000000-0000-7000-8000-0000000000d2';
    const rows = [
      makeRow({ id: 'f1', orderId: 'o1', status: 'failed', failureReason: 'a' }),
      makeRow({ id: 'f2', orderId: 'o2', status: 'failed', failureReason: 'b' }),
      makeRow({ id: 'f3', orderId: 'o3', status: 'failed', failureReason: 'c' }),
      makeRow({ id: 'f4', orderId: 'o4', status: 'failed', failureReason: 'd' }),
    ];
    refs.metricTransactions.listUnescalatedFailed.mockResolvedValueOnce(rows);
    refs.orders.findById.mockImplementation((id: string) =>
      Promise.resolve(
        makeOrder({ id, dispensaryId: id === 'o4' ? OTHER_DISPENSARY : DISPENSARY_ID }),
      ),
    );
    const notifier = {
      reportFailed: vi.fn(() => Promise.resolve()),
      reportFailedDigest: vi.fn(() => Promise.resolve()),
      reconciliationDiscrepancies: vi.fn(() => Promise.resolve()),
    };
    const summary = await runMetrcReportingJob({ now: NOW, deps: { ...deps, notifier } });
    expect(summary.escalated).toBe(4);
    expect(notifier.reportFailedDigest).toHaveBeenCalledTimes(1);
    expect(notifier.reportFailedDigest).toHaveBeenCalledWith({
      dispensaryId: DISPENSARY_ID,
      failures: [
        { metrcTransactionId: 'f1', orderId: 'o1', dispensaryId: DISPENSARY_ID, reason: 'a' },
        { metrcTransactionId: 'f2', orderId: 'o2', dispensaryId: DISPENSARY_ID, reason: 'b' },
        { metrcTransactionId: 'f3', orderId: 'o3', dispensaryId: DISPENSARY_ID, reason: 'c' },
      ],
    });
    expect(notifier.reportFailed).toHaveBeenCalledTimes(1);
    expect(notifier.reportFailed).toHaveBeenCalledWith(
      expect.objectContaining({ metrcTransactionId: 'f4', dispensaryId: OTHER_DISPENSARY }),
    );
    expect(refs.metricTransactions.markEscalated).toHaveBeenCalledTimes(4);
  });
});

describe('nextEscalationAttemptAt', () => {
  it('doubles from 5 minutes and caps at 6 hours', () => {
    const minutes = (n: number): number =>
      (nextEscalationAttemptAt(NOW, n).getTime() - NOW.getTime()) / 60_000;
    expect(minutes(0)).toBe(5);
    expect(minutes(1)).toBe(10);
    expect(minutes(6)).toBe(320);
    expect(minutes(7)).toBe(360);
    expect(minutes(100)).toBe(360);
  });
});

describe('__INTERNALS__', () => {
  it('maps every failure kind to a decision', () => {
    expect(__INTERNALS__.decide('connect')).toBe('retry');
    expect(__INTERNALS__.decide('retryable_status')).toBe('retry');
    expect(__INTERNALS__.decide('unknown_outcome')).toBe('retry_unknown');
    expect(__INTERNALS__.decide(undefined)).toBe('retry_unknown');
    expect(__INTERNALS__.decide('rejected')).toBe('terminal');
    expect(__INTERNALS__.decide('local')).toBe('terminal');
  });

  it('treats delivered and disputed-with-delivered_at as completed sales only', () => {
    expect(__INTERNALS__.isCompletedSale(makeOrder())).toBe(true);
    expect(__INTERNALS__.isCompletedSale(makeOrder({ status: 'disputed' }))).toBe(true);
    expect(__INTERNALS__.isCompletedSale(makeOrder({ deliveredAt: null }))).toBe(false);
    expect(__INTERNALS__.isCompletedSale(makeOrder({ status: 'returned_to_store' }))).toBe(false);
  });
});
