/**
 * PaymentReversalListener unit tests (H-10, Payments M9).
 *
 * The listener is a thin router from order transitions to the shared
 * @dankdash/db money flows. The flows themselves are covered by the db
 * integration suite and apps/api/test/integration/payments.refund.test.ts;
 * here they are stubbed so every outcome branch (and the never-throw
 * contract) is pinned without a database.
 */
import {
  type Database,
  type FailedOrderReversalOutcome,
  type PaymentTransaction,
} from '@dankdash/db';
import { type EventEmitter2 } from '@nestjs/event-emitter';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OrderTransitionedEvent } from '../orders/order-transition.events.js';
import { REFUND_ISSUED_EVENT, RefundIssuedEvent } from './refund-issued.events.js';
import { type AeropayClientLike } from './tokens.js';

const reverseFailedOrderPayment = vi.fn<() => Promise<FailedOrderReversalOutcome>>();
const assignHeldDriverEarnings = vi.fn<() => Promise<number>>();

vi.mock('@dankdash/db', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, reverseFailedOrderPayment, assignHeldDriverEarnings };
});

const { PaymentReversalListener } = await import('./payment-reversal.listener.js');

const ORDER_ID = '01935f3d-0000-7000-8000-0000000000aa';

function transition(
  toStatus: OrderTransitionedEvent['toStatus'],
  actorUserId?: string,
): OrderTransitionedEvent {
  return new OrderTransitionedEvent({
    eventId: '01935f3d-0000-7000-8000-0000000000ee',
    orderId: ORDER_ID,
    fromStatus: 'accepted',
    toStatus,
    event: toStatus === 'delivered' ? 'DRIVER_DELIVERED' : 'STORE_CANCEL',
    actor:
      actorUserId === undefined
        ? { role: 'system' }
        : { role: 'vendor', userId: actorUserId, dispensaryId: 'disp' },
    occurredAt: new Date('2026-05-18T20:00:00.000Z'),
  });
}

function payment(id: string, provider: PaymentTransaction['provider']): PaymentTransaction {
  return { id, provider } as PaymentTransaction;
}

interface Rig {
  readonly listener: InstanceType<typeof PaymentReversalListener>;
  readonly emit: ReturnType<typeof vi.fn>;
  readonly logs: { readonly level: 'log' | 'warn' | 'error'; readonly msg: string }[];
}

function build(rows: readonly PaymentTransaction[] | Error): Rig {
  const emit = vi.fn();
  const listForOrder = vi.fn(() =>
    rows instanceof Error ? Promise.reject(rows) : Promise.resolve(rows),
  );
  const listener = new PaymentReversalListener(
    {} as Database,
    { listForOrder },
    {} as AeropayClientLike,
    { emit } as unknown as EventEmitter2,
  );
  const logs: Rig['logs'] = [];
  const logger = (listener as unknown as { logger: Record<string, unknown> }).logger;
  for (const level of ['log', 'warn', 'error'] as const) {
    logger[level] = (msg: string): void => {
      logs.push({ level, msg });
    };
  }
  return { listener, emit, logs };
}

beforeEach(() => {
  reverseFailedOrderPayment.mockReset();
  assignHeldDriverEarnings.mockReset();
});

describe('PaymentReversalListener — failed terminal states', () => {
  it('reverses only Aeropay payments, crediting the actor that failed the order', async () => {
    const rig = build([
      payment('p-cash', 'cash' as PaymentTransaction['provider']),
      payment('p-1', 'aeropay'),
    ]);
    reverseFailedOrderPayment.mockResolvedValue({ kind: 'canceled' });

    await rig.listener.onOrderTransitioned(transition('canceled', 'vendor-user'));

    expect(reverseFailedOrderPayment).toHaveBeenCalledTimes(1);
    expect(reverseFailedOrderPayment.mock.calls[0]).toEqual([
      expect.anything(),
      {
        paymentTransactionId: 'p-1',
        initiatedByUserId: 'vendor-user',
        now: new Date('2026-05-18T20:00:00.000Z'),
      },
    ]);
    expect(rig.logs).toEqual([
      { level: 'log', msg: expect.stringContaining('voided payment p-1') },
    ]);
  });

  it('emits RefundIssuedEvent for a refund, defaulting the reason', async () => {
    const rig = build([payment('p-1', 'aeropay')]);
    reverseFailedOrderPayment.mockResolvedValue({
      kind: 'refunded',
      refund: { id: 'r-1', amountCents: 2_500, reasonNotes: null },
      order: { id: ORDER_ID, userId: 'customer-1' },
    } as unknown as FailedOrderReversalOutcome);

    await rig.listener.onOrderTransitioned(transition('rejected'));

    expect(reverseFailedOrderPayment.mock.calls[0]).toEqual([
      expect.anything(),
      expect.objectContaining({ initiatedByUserId: null }),
    ]);
    expect(rig.emit).toHaveBeenCalledWith(
      REFUND_ISSUED_EVENT,
      new RefundIssuedEvent({
        refundId: 'r-1',
        orderId: ORDER_ID,
        userId: 'customer-1',
        amountCents: 2_500,
        reason: 'Your order was not completed.',
      }),
    );
  });

  it('passes a recorded refund reason through to the notification event', async () => {
    const rig = build([payment('p-1', 'aeropay')]);
    reverseFailedOrderPayment.mockResolvedValue({
      kind: 'refunded',
      refund: { id: 'r-2', amountCents: 100, reasonNotes: 'store closed early' },
      order: { id: ORDER_ID, userId: 'customer-1' },
    } as unknown as FailedOrderReversalOutcome);

    await rig.listener.onOrderTransitioned(transition('canceled'));

    expect(rig.emit.mock.calls[0]?.[1]).toMatchObject({ reason: 'store closed early' });
  });

  it.each<[FailedOrderReversalOutcome, 'log' | 'warn' | 'error', string]>([
    [{ kind: 'cancel_failed', error: 'already settled' }, 'warn', 'could not void payment p-1'],
    [{ kind: 'cancel_raced', status: 'settled' }, 'warn', 'moved to settled while voiding'],
    [{ kind: 'pending_charge_outcome_unknown' }, 'warn', 'reversed by order_ref'],
    [{ kind: 'charge_in_flight' }, 'log', 'may still be in flight'],
    [{ kind: 'refund_pending', refundId: 'r-9', error: 'timeout' }, 'warn', 'refund r-9'],
    [
      { kind: 'refund_rejected', refundId: 'r-7' },
      'error',
      'ALERT payment.automatic_refund_rejected',
    ],
    [{ kind: 'refund_rejected', refundId: null }, 'error', '(earlier attempt)'],
  ])('logs a %o outcome without emitting', async (outcome, level, fragment) => {
    const rig = build([payment('p-1', 'aeropay')]);
    reverseFailedOrderPayment.mockResolvedValue(outcome);

    await rig.listener.onOrderTransitioned(transition('payment_failed'));

    expect(rig.emit).not.toHaveBeenCalled();
    expect(rig.logs).toEqual([{ level, msg: expect.stringContaining(fragment) }]);
  });

  it.each<FailedOrderReversalOutcome>([
    { kind: 'order_not_failed' },
    { kind: 'not_reversible', status: 'refunded' },
    { kind: 'nothing_to_refund' },
  ])('stays silent for a no-op outcome %o', async (outcome) => {
    const rig = build([payment('p-1', 'aeropay')]);
    reverseFailedOrderPayment.mockResolvedValue(outcome);

    await rig.listener.onOrderTransitioned(transition('dispatch_failed'));

    expect(rig.logs).toEqual([]);
    expect(rig.emit).not.toHaveBeenCalled();
  });

  it.each([
    [new Error('pool exhausted'), 'pool exhausted'],
    ['plain string failure', 'plain string failure'],
  ])(
    'logs and swallows a failure (%s) so the committed transition stands',
    async (thrown, text) => {
      const rig = build(thrown instanceof Error ? thrown : [payment('p-1', 'aeropay')]);
      if (!(thrown instanceof Error)) reverseFailedOrderPayment.mockRejectedValue(thrown);

      await expect(
        rig.listener.onOrderTransitioned(transition('returned_to_store')),
      ).resolves.toBeUndefined();

      expect(rig.logs).toEqual([{ level: 'error', msg: expect.stringContaining(text) }]);
    },
  );
});

describe('PaymentReversalListener — delivered', () => {
  it('assigns held driver earnings and logs the amount moved', async () => {
    const rig = build([]);
    assignHeldDriverEarnings.mockResolvedValue(1_250);

    await rig.listener.onOrderTransitioned(transition('delivered'));

    expect(assignHeldDriverEarnings).toHaveBeenCalledWith(
      expect.anything(),
      ORDER_ID,
      new Date('2026-05-18T20:00:00.000Z'),
    );
    expect(rig.logs).toEqual([{ level: 'log', msg: expect.stringContaining('1250¢') }]);
    expect(reverseFailedOrderPayment).not.toHaveBeenCalled();
  });

  it('logs nothing when no held earnings were waiting', async () => {
    const rig = build([]);
    assignHeldDriverEarnings.mockResolvedValue(0);

    await rig.listener.onOrderTransitioned(transition('delivered'));

    expect(rig.logs).toEqual([]);
  });

  it('ignores non-terminal, non-delivered transitions', async () => {
    const rig = build([payment('p-1', 'aeropay')]);

    await rig.listener.onOrderTransitioned(transition('prepping'));

    expect(reverseFailedOrderPayment).not.toHaveBeenCalled();
    expect(assignHeldDriverEarnings).not.toHaveBeenCalled();
  });
});
