import { type Logger } from '@dankdash/config';
import {
  type FailedOrderReversalCursor,
  type FailedOrderReversalOutcome,
  type FailedOrderReversalWorkItem,
  type Order,
  type Refund,
  type RefundRetryOutcome,
} from '@dankdash/db';
import { describe, expect, it, vi } from 'vitest';
import { runPaymentReversalJob, type PaymentReversalJobDeps } from './payment-reversal.job.js';

const NOW = new Date('2026-05-18T08:00:00.000Z');

function item(n: number): FailedOrderReversalWorkItem {
  return {
    paymentId: `p${String(n)}`,
    orderId: `o${String(n)}`,
    orderUpdatedAt: new Date(NOW.getTime() - (100 - n) * 60_000),
  };
}

const silentLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
  child: () => silentLogger,
} as unknown as Logger;

function deps(overrides: Partial<PaymentReversalJobDeps> = {}): PaymentReversalJobDeps {
  return {
    payments: { listFailedOrderPaymentsNeedingReversal: () => Promise.resolve([]) },
    refunds: { listRetryablePending: () => Promise.resolve([]) },
    ledger: { listOrdersWithHeldDriverEarnings: () => Promise.resolve([]) },
    reverse: () => Promise.resolve({ kind: 'nothing_to_refund' }),
    retryRefund: () => Promise.resolve({ kind: 'not_pending' }),
    assignHeld: () => Promise.resolve(0),
    logger: silentLogger,
    ...overrides,
  };
}

describe('runPaymentReversalJob', () => {
  it('reverses every failed-order payment on the work list and tallies outcomes', async () => {
    const outcomes: FailedOrderReversalOutcome[] = [
      { kind: 'canceled' },
      {
        kind: 'refunded',
        refund: { id: 'r1', amountCents: 500 } as Refund,
        order: { id: 'o2' } as Order,
      },
      { kind: 'cancel_failed', error: 'already settled' },
      { kind: 'nothing_to_refund' },
    ];
    const reverse = (): Promise<FailedOrderReversalOutcome> =>
      Promise.resolve(outcomes.shift() ?? { kind: 'canceled' });
    const listFailed = vi.fn().mockResolvedValue([item(1), item(2), item(3), item(4)]);

    const summary = await runPaymentReversalJob({
      now: NOW,
      deps: deps({
        payments: { listFailedOrderPaymentsNeedingReversal: listFailed },
        reverse,
        quietMinutes: 5,
      }),
    });

    expect(listFailed).toHaveBeenCalledWith({
      quietBefore: new Date(NOW.getTime() - 5 * 60_000),
      limit: 200,
      after: null,
      now: NOW,
    });
    expect(summary).toMatchObject({
      scanned: 4,
      canceled: 1,
      refunded: 1,
      retryLater: 1,
      noop: 1,
      errors: 0,
    });
  });

  it('isolates a row that throws', async () => {
    const summary = await runPaymentReversalJob({
      now: NOW,
      deps: deps({
        payments: {
          listFailedOrderPaymentsNeedingReversal: () => Promise.resolve([item(1), item(2)]),
        },
        reverse: (id) =>
          id === 'p1'
            ? Promise.reject(new Error('aeropay down'))
            : Promise.resolve({ kind: 'canceled' }),
      }),
    });

    expect(summary).toMatchObject({ scanned: 2, errors: 1, canceled: 1 });
  });

  it('assigns held driver earnings for delivered orders (Payments M9)', async () => {
    const assignHeld = vi.fn((orderId: string) =>
      orderId === 'bad' ? Promise.reject(new Error('lock timeout')) : Promise.resolve(800),
    );
    const summary = await runPaymentReversalJob({
      now: NOW,
      deps: deps({
        ledger: {
          listOrdersWithHeldDriverEarnings: () =>
            Promise.resolve([{ orderId: 'o1' }, { orderId: 'bad' }]),
        },
        assignHeld,
      }),
    });

    expect(assignHeld).toHaveBeenCalledWith('o1', NOW);
    expect(summary).toMatchObject({ heldAssigned: 1, heldErrors: 1 });
  });

  it('walks every page so failing rows at the head cannot starve the rest (Workers L1)', async () => {
    const pages = [[item(1), item(2)], [item(3), item(4)], [item(5)]];
    const listFailed = vi.fn((input: { readonly after?: FailedOrderReversalCursor | null }) => {
      const index = input.after == null ? 0 : Number(input.after.paymentId.slice(1)) / 2;
      return Promise.resolve(pages[index] ?? []);
    });
    const reverse = vi.fn((id: string) =>
      id === 'p1' || id === 'p2'
        ? Promise.resolve<FailedOrderReversalOutcome>({ kind: 'cancel_failed', error: 'x' })
        : Promise.resolve<FailedOrderReversalOutcome>({ kind: 'canceled' }),
    );

    const summary = await runPaymentReversalJob({
      now: NOW,
      deps: deps({
        payments: { listFailedOrderPaymentsNeedingReversal: listFailed },
        reverse,
        batchLimit: 2,
      }),
    });

    expect(reverse.mock.calls.map((c) => c[0])).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
    expect(listFailed).toHaveBeenCalledTimes(3);
    expect(listFailed.mock.calls[1]?.[0].after).toEqual(item(2));
    expect(summary).toMatchObject({ scanned: 5, retryLater: 2, canceled: 3 });
  });

  it('counts an outcome-unknown pending charge as noop and an in-flight one as retry', async () => {
    const outcomes: FailedOrderReversalOutcome[] = [
      { kind: 'pending_charge_outcome_unknown' },
      { kind: 'charge_in_flight' },
    ];
    const summary = await runPaymentReversalJob({
      now: NOW,
      deps: deps({
        payments: {
          listFailedOrderPaymentsNeedingReversal: () => Promise.resolve([item(1), item(2)]),
        },
        reverse: () => Promise.resolve(outcomes.shift() ?? { kind: 'nothing_to_refund' }),
      }),
    });
    expect(summary).toMatchObject({
      scanned: 2,
      canceled: 0,
      noop: 1,
      retryLater: 1,
      errors: 0,
    });
  });

  it('counts pending and rejected automatic refunds', async () => {
    const outcomes: FailedOrderReversalOutcome[] = [
      { kind: 'refund_pending', refundId: 'r1', error: 'timeout' },
      { kind: 'refund_rejected', refundId: 'r2' },
    ];
    const summary = await runPaymentReversalJob({
      now: NOW,
      deps: deps({
        payments: {
          listFailedOrderPaymentsNeedingReversal: () => Promise.resolve([item(1), item(2)]),
        },
        reverse: () => Promise.resolve(outcomes.shift() ?? { kind: 'nothing_to_refund' }),
      }),
    });
    expect(summary).toMatchObject({ retryLater: 1, rejected: 1, errors: 0 });
  });

  it('retries pending refunds under their own id and isolates failures (H-10)', async () => {
    const refund = (id: string): Refund =>
      ({ id, orderId: `order-${id}`, amountCents: 100, createdAt: NOW }) as Refund;
    const listRetryable = vi
      .fn()
      .mockResolvedValueOnce([refund('r1'), refund('r2')])
      .mockResolvedValueOnce([refund('r3'), refund('r4')])
      .mockResolvedValueOnce([]);
    const results: Record<string, RefundRetryOutcome | Error> = {
      r1: { kind: 'completed', refund: refund('r1'), order: { id: 'o' } as Order },
      r2: { kind: 'still_pending', error: 'timeout' },
      r3: new Error('db blip'),
      r4: { kind: 'rejected', automatic: true },
    };
    const retryRefund = vi.fn((id: string) => {
      const result = results[id];
      return result instanceof Error || result === undefined
        ? Promise.reject(result ?? new Error('unknown'))
        : Promise.resolve(result);
    });

    const summary = await runPaymentReversalJob({
      now: NOW,
      deps: deps({
        refunds: { listRetryablePending: listRetryable },
        retryRefund,
        batchLimit: 2,
        quietMinutes: 10,
      }),
    });

    expect(retryRefund.mock.calls.map((c) => c[0])).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(listRetryable).toHaveBeenNthCalledWith(1, {
      createdBefore: new Date(NOW.getTime() - 10 * 60_000),
      limit: 2,
      after: null,
    });
    expect(summary.refundRetries).toEqual({
      scanned: 4,
      completed: 1,
      stillPending: 1,
      rejected: 1,
      errors: 1,
    });
  });

  it('counts a refund another writer already settled as scanned but not retried', async () => {
    const refund = {
      id: 'r-settled',
      orderId: 'order-x',
      amountCents: 100,
      createdAt: NOW,
    } as Refund;
    const summary = await runPaymentReversalJob({
      now: NOW,
      deps: deps({
        refunds: {
          listRetryablePending: vi.fn().mockResolvedValueOnce([refund]).mockResolvedValue([]),
        },
        retryRefund: () => Promise.resolve({ kind: 'not_pending' }),
      }),
    });

    expect(summary.refundRetries).toEqual({
      scanned: 1,
      completed: 0,
      stillPending: 0,
      rejected: 0,
      errors: 0,
    });
  });
});
