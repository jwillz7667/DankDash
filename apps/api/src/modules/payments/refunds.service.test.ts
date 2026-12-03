/**
 * RefundsService unit tests (M-7).
 *
 * The service owns refund CREATION (role gate, payment-row lock, committed
 * budget incl. pending refunds, cumulative auto-approve limit) and approval
 * (compare-and-set). Finalization (provider call, ledger legs, payment status)
 * is `finalizeRefund` in @dankdash/db, injected here as a fake and covered
 * against a real database by the db and API integration suites.
 */
import {
  type Database,
  type FinalizeRefundOutcome,
  type NewRefund,
  type Order,
  type OrdersRepository,
  type PaymentTransaction,
  type Refund,
  type RefundsRepository,
} from '@dankdash/db';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  PaymentError,
  RepositoryError,
  ValidationError,
} from '@dankdash/types';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { describe, expect, it } from 'vitest';
import { REFUND_ISSUED_EVENT, type RefundIssuedEvent } from './refund-issued.events.js';
import {
  RefundsService,
  type RefundScopedRepos,
  type RefundScopedReposFactory,
} from './refunds.service.js';
import type { AeropayClientLike } from './tokens.js';
import type { VendorContext } from '../listings/vendor/vendor-context.types.js';

const USER_ID = '01935f3d-0000-7000-8000-000000000001';
const VENDOR_USER_ID = '01935f3d-0000-7000-8000-000000000002';
const ADMIN_USER_ID = '01935f3d-0000-7000-8000-000000000003';
const ORDER_ID = '01935f3d-0000-7000-8000-0000000000d1';
const DISPENSARY_ID = '01935f3d-0000-7000-8000-0000000000a1';
const OTHER_DISPENSARY_ID = '01935f3d-0000-7000-8000-0000000000a9';
const DRIVER_ID = '01935f3d-0000-7000-8000-0000000000c1';
const DELIVERY_ADDRESS_ID = '01935f3d-0000-7000-8000-0000000000b1';
const PAYMENT_TX_ID = '01935f3d-0000-7000-8000-0000000000e1';
const AEROPAY_PAYMENT_ID = 'pay_aeropay_abc123';
const AEROPAY_REFUND_ID = 'pay_aeropay_abc123_refund_1';

const VENDOR_CTX: VendorContext = {
  dispensaryId: DISPENSARY_ID,
  userId: VENDOR_USER_ID,
  staffRole: 'manager',
  staffMemberId: '01935f3d-0000-7000-8000-0000000000f0',
};

const ORDER_TOTAL_CENTS = 12_556;

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: ORDER_ID,
    shortCode: 'DD-ABC123',
    userId: USER_ID,
    dispensaryId: DISPENSARY_ID,
    driverId: DRIVER_ID,
    deliveryAddressId: DELIVERY_ADDRESS_ID,
    status: 'delivered',
    statusChangedAt: new Date('2026-05-01T00:00:00.000Z'),
    subtotalCents: 10_000,
    cannabisTaxCents: 1_000,
    salesTaxCents: 756,
    deliveryFeeCents: 500,
    driverTipCents: 300,
    discountCents: 0,
    totalCents: ORDER_TOTAL_CENTS,
    promoCodeId: null,
    discountFundedBy: null,
    complianceCheckPayload: {},
    deliveryAddressSnapshot: {},
    scheduledFor: null,
    placedAt: new Date('2026-05-01T00:00:00.000Z'),
    paymentFailedAt: null,
    acceptedAt: null,
    rejectedAt: null,
    preppingAt: null,
    preparedAt: null,
    awaitingDriverAt: null,
    dispatchFailedAt: null,
    driverAssignedAt: null,
    enRoutePickupAt: null,
    pickedUpAt: null,
    enRouteDropoffAt: null,
    arrivedAtDropoffAt: null,
    idScanPendingAt: null,
    deliveredAt: new Date('2026-05-01T02:00:00.000Z'),
    returnedToStoreAt: null,
    canceledAt: null,
    canceledBy: null,
    cancelReason: null,
    disputedAt: null,
    deliveryIdScanRef: null,
    deliveryIdScanPassed: null,
    deliveryIdScanAt: null,
    customerRating: null,
    customerReview: null,
    dispensaryRating: null,
    driverRating: null,
    ratedAt: null,
    createdAt: new Date('2026-05-01T00:00:00.000Z'),
    updatedAt: new Date('2026-05-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makePaymentTransaction(overrides: Partial<PaymentTransaction> = {}): PaymentTransaction {
  return {
    id: PAYMENT_TX_ID,
    orderId: ORDER_ID,
    paymentMethodId: null,
    provider: 'aeropay',
    providerRef: AEROPAY_PAYMENT_ID,
    amountCents: ORDER_TOTAL_CENTS,
    status: 'settled',
    failureCode: null,
    failureReason: null,
    initiatedAt: new Date('2026-05-01T00:00:00.000Z'),
    authorizedAt: new Date('2026-05-01T00:30:00.000Z'),
    settledAt: new Date('2026-05-02T00:00:00.000Z'),
    failedAt: null,
    canceledAt: null,
    rawResponse: null,
    reviewRequiredAt: null,
    reviewReason: null,
    createdAt: new Date('2026-05-01T00:00:00.000Z'),
    updatedAt: new Date('2026-05-02T00:00:00.000Z'),
    ...overrides,
  };
}

function makeRefund(overrides: Partial<Refund> = {}): Refund {
  return {
    id: '01935f3d-0000-7000-8000-0000000000f1',
    orderId: ORDER_ID,
    amountCents: 3_000,
    reasonCode: 'missing_item',
    reasonNotes: null,
    initiatedBy: VENDOR_USER_ID,
    approvedBy: null,
    providerRef: null,
    status: 'pending',
    createdAt: new Date('2026-05-03T00:00:00.000Z'),
    completedAt: null,
    automatic: false,
    finalizeAttemptedAt: null,
    ...overrides,
  };
}

class FakeOrdersRepo {
  rows: Order[] = [];
  findById = (id: string): Promise<Order | null> =>
    Promise.resolve(this.rows.find((r) => r.id === id) ?? null);
}

class FakePaymentTransactionsRepo {
  rows: PaymentTransaction[] = [];
  lockCalls: string[] = [];
  lockForOrder = (orderId: string): Promise<readonly PaymentTransaction[]> => {
    this.lockCalls.push(orderId);
    return Promise.resolve(this.rows.filter((r) => r.orderId === orderId));
  };
}

class FakeRefundsRepo {
  rows: Refund[] = [];
  private seq = 1;
  create = (input: Omit<NewRefund, 'id'>): Promise<Refund> => {
    const row = makeRefund({
      id: `01935f3d-0000-7000-8000-${String(0x900 + this.seq++).padStart(12, '0')}`,
      amountCents: input.amountCents,
      reasonCode: input.reasonCode,
      reasonNotes: input.reasonNotes ?? null,
      initiatedBy: input.initiatedBy,
      status: input.status ?? 'pending',
    });
    this.rows.push(row);
    return Promise.resolve(row);
  };
  findById = (id: string): Promise<Refund | null> =>
    Promise.resolve(this.rows.find((r) => r.id === id) ?? null);
  committedCents = (orderId: string): Promise<number> =>
    Promise.resolve(
      this.rows
        .filter(
          (r) => r.orderId === orderId && (r.status === 'pending' || r.status === 'completed'),
        )
        .reduce((sum, r) => sum + r.amountCents, 0),
    );
  approveIfPending = (id: string, approver: string): Promise<Refund | null> => {
    const row = this.rows.find((r) => r.id === id);
    if (row?.status !== 'pending' || row.approvedBy !== null) {
      return Promise.resolve(null);
    }
    row.approvedBy = approver;
    return Promise.resolve(row);
  };
}

interface Rig {
  service: RefundsService;
  orders: FakeOrdersRepo;
  payments: FakePaymentTransactionsRepo;
  refunds: FakeRefundsRepo;
  finalized: string[];
  events: Array<{ name: string; payload: RefundIssuedEvent }>;
  /** Next finalize outcome override; defaults to completing the refund. */
  finalizeOverride: ((refundId: string) => Promise<FinalizeRefundOutcome>) | null;
}

function build(): Rig {
  const orders = new FakeOrdersRepo();
  const payments = new FakePaymentTransactionsRepo();
  const refunds = new FakeRefundsRepo();
  const finalized: string[] = [];
  const events: Rig['events'] = [];
  const emitter = new EventEmitter2();
  emitter.on(REFUND_ISSUED_EVENT, (payload: RefundIssuedEvent) => {
    events.push({ name: REFUND_ISSUED_EVENT, payload });
  });
  const db = {
    transaction: <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn({} as Database),
  } as unknown as Database;
  const reposFor: RefundScopedReposFactory = () =>
    ({
      refunds,
      paymentTransactions: payments,
      ledgerEntries: {},
    }) as unknown as RefundScopedRepos;
  const rig: Rig = {
    service: undefined as unknown as RefundsService,
    orders,
    payments,
    refunds,
    finalized,
    events,
    finalizeOverride: null,
  };
  const finalizer = (refundId: string): Promise<FinalizeRefundOutcome> => {
    if (rig.finalizeOverride !== null) return rig.finalizeOverride(refundId);
    finalized.push(refundId);
    const row = refunds.rows.find((r) => r.id === refundId);
    const order = orders.rows[0];
    if (row === undefined || order === undefined) {
      return Promise.reject(new RepositoryError('fake finalize: missing row'));
    }
    row.status = 'completed';
    row.providerRef = AEROPAY_REFUND_ID;
    return Promise.resolve({ kind: 'completed', refund: row, order });
  };
  rig.service = new RefundsService(
    orders as unknown as OrdersRepository,
    refunds as unknown as RefundsRepository,
    db,
    reposFor,
    {} as AeropayClientLike,
    emitter,
    finalizer,
  );
  orders.rows.push(makeOrder());
  payments.rows.push(makePaymentTransaction());
  return rig;
}

describe('RefundsService.initiate', () => {
  it('auto-finalizes a refund at or below the auto-approve limit and notifies the customer', async () => {
    const rig = build();

    const res = await rig.service.initiate(VENDOR_CTX, ORDER_ID, {
      amountCents: 3_000,
      reasonCode: 'missing_item',
      reasonNotes: 'one jar short',
    });

    expect(res).toMatchObject({ status: 'completed', requiresAdminApproval: false });
    expect(rig.payments.lockCalls).toEqual([ORDER_ID]);
    expect(rig.finalized).toHaveLength(1);
    expect(rig.events[0]?.payload).toMatchObject({ userId: USER_ID, amountCents: 3_000 });
  });

  it('leaves a refund above the limit pending for an admin', async () => {
    const rig = build();

    const res = await rig.service.initiate(VENDOR_CTX, ORDER_ID, {
      amountCents: 6_000,
      reasonCode: 'quality',
    });

    expect(res).toMatchObject({ status: 'pending', requiresAdminApproval: true });
    expect(rig.finalized).toHaveLength(0);
  });

  it('applies the auto-approve limit to the cumulative total, so splitting does not bypass it (M-7)', async () => {
    const rig = build();

    const first = await rig.service.initiate(VENDOR_CTX, ORDER_ID, {
      amountCents: 5_000,
      reasonCode: 'quality',
    });
    const second = await rig.service.initiate(VENDOR_CTX, ORDER_ID, {
      amountCents: 1_000,
      reasonCode: 'quality',
    });

    expect(first.requiresAdminApproval).toBe(false);
    expect(second.requiresAdminApproval).toBe(true);
    expect(second.status).toBe('pending');
  });

  it('counts pending refunds against the budget so parallel refunds cannot over-refund (M-7)', async () => {
    const rig = build();
    // An admin-pending refund already reserves most of the charge.
    await rig.service.initiate(VENDOR_CTX, ORDER_ID, {
      amountCents: ORDER_TOTAL_CENTS - 1_000,
      reasonCode: 'quality',
    });

    await expect(
      rig.service.initiate(VENDOR_CTX, ORDER_ID, { amountCents: 2_000, reasonCode: 'quality' }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('refuses a budtender (manager or owner only, M-7)', async () => {
    const rig = build();

    await expect(
      rig.service.initiate({ ...VENDOR_CTX, staffRole: 'budtender' }, ORDER_ID, {
        amountCents: 1_000,
        reasonCode: 'quality',
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(rig.refunds.rows).toHaveLength(0);
  });

  it('returns 404 for an order in another dispensary or a missing order', async () => {
    const rig = build();

    await expect(
      rig.service.initiate({ ...VENDOR_CTX, dispensaryId: OTHER_DISPENSARY_ID }, ORDER_ID, {
        amountCents: 1_000,
        reasonCode: 'quality',
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      rig.service.initiate(VENDOR_CTX, DISPENSARY_ID, {
        amountCents: 1_000,
        reasonCode: 'quality',
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('createPendingRefundInTx refuses an order from another dispensary (dispute path)', async () => {
    const rig = build();
    const order = rig.orders.rows[0];
    if (order === undefined) throw new RepositoryError('fixture order missing');

    await expect(
      rig.service.createPendingRefundInTx(
        {} as Database,
        { ...VENDOR_CTX, dispensaryId: OTHER_DISPENSARY_ID },
        order,
        { amountCents: 1_000, reasonCode: 'quality' },
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(rig.refunds.rows).toHaveLength(0);
  });

  it('rejects when the order has no settled payment', async () => {
    const rig = build();
    rig.payments.rows[0] = makePaymentTransaction({ status: 'authorized' });

    await expect(
      rig.service.initiate(VENDOR_CTX, ORDER_ID, { amountCents: 1_000, reasonCode: 'quality' }),
    ).rejects.toMatchObject({ code: 'NO_REFUNDABLE_PAYMENT' });
  });

  it('surfaces a finalize that lost the race as 409 REFUND_NOT_PENDING', async () => {
    const rig = build();
    rig.finalizeOverride = (refundId) => {
      const row = rig.refunds.rows.find((r) => r.id === refundId);
      if (row === undefined) return Promise.reject(new RepositoryError('missing'));
      row.status = 'failed';
      return Promise.resolve({ kind: 'not_pending', refund: row });
    };

    await expect(
      rig.service.initiate(VENDOR_CTX, ORDER_ID, { amountCents: 1_000, reasonCode: 'quality' }),
    ).rejects.toMatchObject({ code: 'REFUND_NOT_PENDING' });
  });

  it('propagates a provider failure from finalize', async () => {
    const rig = build();
    rig.finalizeOverride = () =>
      Promise.reject(new PaymentError('PAYMENT_PROVIDER_UNAVAILABLE', 'down', {}, 502));

    await expect(
      rig.service.initiate(VENDOR_CTX, ORDER_ID, { amountCents: 1_000, reasonCode: 'quality' }),
    ).rejects.toMatchObject({ code: 'PAYMENT_PROVIDER_UNAVAILABLE', statusCode: 502 });
  });
});

describe('RefundsService.approve', () => {
  async function pendingRefund(rig: Rig): Promise<string> {
    const res = await rig.service.initiate(VENDOR_CTX, ORDER_ID, {
      amountCents: 8_000,
      reasonCode: 'quality',
    });
    return res.id;
  }

  it('approves and finalizes a pending refund', async () => {
    const rig = build();
    const id = await pendingRefund(rig);

    const res = await rig.service.approve(ADMIN_USER_ID, id);

    expect(res).toMatchObject({ status: 'completed', approvedBy: ADMIN_USER_ID });
    expect(rig.finalized).toEqual([id]);
  });

  it('a second concurrent approval loses the compare-and-set and does not finalize again (M-7)', async () => {
    const rig = build();
    const id = await pendingRefund(rig);

    const results = await Promise.allSettled([
      rig.service.approve(ADMIN_USER_ID, id),
      rig.service.approve(ADMIN_USER_ID, id),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect(rejected?.status === 'rejected' ? rejected.reason : null).toBeInstanceOf(ConflictError);
    expect(rig.finalized).toEqual([id]);
  });

  it('returns 404 for an unknown refund', async () => {
    const rig = build();
    await expect(rig.service.approve(ADMIN_USER_ID, DISPENSARY_ID)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('rejects a refund that is no longer pending', async () => {
    const rig = build();
    const id = await pendingRefund(rig);
    const row = rig.refunds.rows.find((r) => r.id === id);
    if (row !== undefined) row.status = 'completed';

    await expect(rig.service.approve(ADMIN_USER_ID, id)).rejects.toMatchObject({
      code: 'REFUND_NOT_PENDING',
    });
  });

  it('enforces separation of duties', async () => {
    const rig = build();
    const id = await pendingRefund(rig);

    await expect(rig.service.approve(VENDOR_USER_ID, id)).rejects.toBeInstanceOf(ValidationError);
  });
});
