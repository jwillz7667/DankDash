import { type Logger } from '@dankdash/config';
import { type FailedOrderReversalOutcome, type Order, type Refund } from '@dankdash/db';
import { describe, expect, it, vi } from 'vitest';
import { runPaymentReversalJob, type PaymentReversalJobDeps } from './payment-reversal.job.js';

const NOW = new Date('2026-05-18T08:00:00.000Z');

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
    ledger: { listOrdersWithHeldDriverEarnings: () => Promise.resolve([]) },
    reverse: () => Promise.resolve({ kind: 'nothing_to_refund' }),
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
    const listFailed = vi.fn().mockResolvedValue([
      { paymentId: 'p1', orderId: 'o1' },
      { paymentId: 'p2', orderId: 'o2' },
      { paymentId: 'p3', orderId: 'o3' },
      { paymentId: 'p4', orderId: 'o4' },
    ]);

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
          listFailedOrderPaymentsNeedingReversal: () =>
            Promise.resolve([
              { paymentId: 'p1', orderId: 'o1' },
              { paymentId: 'p2', orderId: 'o2' },
            ]),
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
});
