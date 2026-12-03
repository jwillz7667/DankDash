/**
 * PaymentMethodsService unit tests with hand-rolled in-memory fakes for
 * the repository and the Aeropay client surface. Coverage targets every
 * branch the Phase 6 DoD requires (100% on `payments` module):
 *
 *   - list() projects PaymentMethod rows into the response shape.
 *   - linkAeropay() creates a pending row, returns the hosted URL, and
 *     enforces the "one in-flight session per user" conflict.
 *   - delete() refuses cross-user access (NotFoundError), refuses
 *     already-deleted rows, and calls softDelete on the happy path.
 *   - applyWebhook() handles bank_account.linked / bank_account.failed,
 *     payment.authorized / settled / failed / canceled, ignores unrelated
 *     events, handles missing rows gracefully, dedupes replays, and
 *     surfaces the missing-row PaymentError when a bank UPDATE returns
 *     null mid-flight.
 *
 * Fakes are explicit classes (not `vi.fn()`) so the call shapes are
 * inspectable as plain arrays — easier to assert on than mock records.
 */
import {
  type AeropayBankAccount,
  type AeropayLinkSession,
  type AeropayPayment,
  type AeropayWebhookOutcome,
  type RefundPaymentInput,
} from '@dankdash/aeropay';
import {
  buildRefundLedgerEntries,
  canAdvancePaymentStatus,
  type Database,
  type LedgerEntry,
  type NewLedgerEntry,
  type NewPaymentMethod,
  type NewPaymentTransaction,
  type Order,
  type OrdersRepository,
  type PaymentMethod,
  type PaymentMethodsRepository,
  type PaymentStatus,
  type PaymentTransaction,
  type PaymentTransactionsRepository,
} from '@dankdash/db';
import { OrderError } from '@dankdash/orders';
import {
  ConflictError,
  InvariantError,
  NotFoundError,
  PaymentError,
  RepositoryError,
} from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import {
  PaymentMethodsService,
  type SettlementScopedRepos,
  type SettlementScopedReposFactory,
} from './payment-methods.service.js';
import type { AeropayClientLike } from './tokens.js';
import type { DispensaryBankLinkService } from './dispensary-bank-link.service.js';
import type { DriverBankLinkService } from './driver-bank-link.service.js';
import type { PayoutWebhookService } from './payout-webhook.service.js';
import type {
  OrderTransitionService,
  TransitionRequest,
  TransitionResult,
} from '../orders/order-transition.service.js';

type UpsertPatch = Pick<PaymentMethod, 'aeropayPaymentMethodRef' | 'bankName' | 'last4' | 'status'>;
type TxStatusPatch = Partial<
  Pick<
    NewPaymentTransaction,
    | 'authorizedAt'
    | 'settledAt'
    | 'failedAt'
    | 'canceledAt'
    | 'failureCode'
    | 'failureReason'
    | 'rawResponse'
  >
>;

const USER_ID = '01935f3d-0000-7000-8000-000000000001';
const OTHER_USER_ID = '01935f3d-0000-7000-8000-000000000002';
const ORDER_ID = '01935f3d-0000-7000-8000-0000000000d1';
const DISPENSARY_ID = '01935f3d-0000-7000-8000-0000000000a1';
const DRIVER_ID = '01935f3d-0000-7000-8000-0000000000c1';
const PROMO_ID = '01935f3d-0000-7000-8000-0000000000e1';
const DELIVERY_ADDRESS_ID = '01935f3d-0000-7000-8000-0000000000b1';
const PAYMENT_TX_ID = '01935f3d-0000-7000-8000-0000000000e1';
const AEROPAY_PAYMENT_ID = 'pay_aeropay_abc123';
const WEBHOOK_OCCURRED_AT = new Date('2026-05-02T12:00:00.000Z');

// Sample order math (all integer cents):
//   subtotal       = 10_000
//   cannabis_tax   = 10% * 10_000      = 1_000
//   sales_tax      = banker(11_000 * 6.875%) = 756
//   delivery_fee   = 500
//   driver_tip     = 300
//   discount       = 0
//   total          = 12_556
//   platform_fee   = banker(10_000 * 15%)  = 1_500
//   dispensary     = 10_000 - 1_500 - 0    = 8_500
//   driver_payout  = 500 + 300             = 800
// Sum DR = 12_556 (clearing) + 12_556 (customer distribution) = 25_112
// Sum CR = 12_556 (customer settle) + 8_500 + 1_500 + 1_000 + 756 + 800 = 25_112 ✓
const SAMPLE_ORDER_SUBTOTAL_CENTS = 10_000;
const SAMPLE_ORDER_CANNABIS_TAX_CENTS = 1_000;
const SAMPLE_ORDER_SALES_TAX_CENTS = 756;
const SAMPLE_ORDER_DELIVERY_FEE_CENTS = 500;
const SAMPLE_ORDER_DRIVER_TIP_CENTS = 300;
const SAMPLE_ORDER_DISCOUNT_CENTS = 0;
const SAMPLE_ORDER_TOTAL_CENTS = 12_556;
const SAMPLE_ORDER_PLATFORM_FEE_CENTS = 1_500;
const SAMPLE_ORDER_DISPENSARY_SHARE_CENTS = 8_500;
const SAMPLE_ORDER_DRIVER_PAYOUT_CENTS = 800;

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: ORDER_ID,
    shortCode: 'DD-ABC123',
    userId: USER_ID,
    dispensaryId: DISPENSARY_ID,
    driverId: DRIVER_ID,
    deliveryAddressId: DELIVERY_ADDRESS_ID,
    status: 'placed',
    statusChangedAt: new Date('2026-05-01T00:00:00.000Z'),
    subtotalCents: SAMPLE_ORDER_SUBTOTAL_CENTS,
    cannabisTaxCents: SAMPLE_ORDER_CANNABIS_TAX_CENTS,
    salesTaxCents: SAMPLE_ORDER_SALES_TAX_CENTS,
    deliveryFeeCents: SAMPLE_ORDER_DELIVERY_FEE_CENTS,
    driverTipCents: SAMPLE_ORDER_DRIVER_TIP_CENTS,
    discountCents: SAMPLE_ORDER_DISCOUNT_CENTS,
    totalCents: SAMPLE_ORDER_TOTAL_CENTS,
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
    deliveredAt: null,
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

function makeMethod(overrides: Partial<PaymentMethod> = {}): PaymentMethod {
  return {
    id: '01935f3d-0000-7000-8000-000000000aaa',
    userId: USER_ID,
    type: 'aeropay_ach',
    aeropayPaymentMethodRef: 'ba_test_123',
    bankName: 'Test Bank',
    last4: '1234',
    isDefault: false,
    status: 'active',
    createdAt: new Date('2026-05-01T00:00:00.000Z'),
    updatedAt: new Date('2026-05-01T00:00:00.000Z'),
    deletedAt: null,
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
    amountCents: SAMPLE_ORDER_TOTAL_CENTS,
    status: 'initiated',
    failureCode: null,
    failureReason: null,
    initiatedAt: new Date('2026-05-01T00:00:00.000Z'),
    authorizedAt: null,
    settledAt: null,
    failedAt: null,
    canceledAt: null,
    rawResponse: null,
    reviewRequiredAt: null,
    reviewReason: null,
    createdAt: new Date('2026-05-01T00:00:00.000Z'),
    updatedAt: new Date('2026-05-01T00:00:00.000Z'),
    ...overrides,
  };
}

interface UpsertCall {
  readonly id: string;
  readonly patch: UpsertPatch;
}

class FakePaymentMethodsRepo {
  rows: PaymentMethod[] = [];
  softDeleteCalls: string[] = [];
  updateStatusCalls: Array<{ id: string; status: PaymentMethod['status'] }> = [];
  updateBankAccountDetailsCalls: UpsertCall[] = [];
  returnNullOnUpdate = false;

  findById = (id: string): Promise<PaymentMethod | null> =>
    Promise.resolve(this.rows.find((r) => r.id === id) ?? null);

  listForUser = (userId: string): Promise<readonly PaymentMethod[]> =>
    Promise.resolve(
      [...this.rows]
        .filter((r) => r.userId === userId && r.deletedAt === null)
        .sort((a, b) => {
          if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
          return b.createdAt.getTime() - a.createdAt.getTime();
        }),
    );

  findByAeropayRef = (ref: string): Promise<PaymentMethod | null> =>
    Promise.resolve(this.rows.find((r) => r.aeropayPaymentMethodRef === ref) ?? null);

  create = (
    input: Omit<NewPaymentMethod, 'id'> & { readonly id?: string },
  ): Promise<PaymentMethod> => {
    const row: PaymentMethod = makeMethod({
      id: input.id ?? `01935f3d-0000-7000-8000-${String(this.rows.length).padStart(12, '0')}`,
      userId: input.userId,
      type: input.type,
      aeropayPaymentMethodRef: input.aeropayPaymentMethodRef ?? null,
      bankName: input.bankName ?? null,
      last4: input.last4 ?? null,
      isDefault: input.isDefault ?? false,
      status: input.status ?? 'pending',
      createdAt: new Date('2026-05-01T00:00:00.000Z'),
      updatedAt: new Date('2026-05-01T00:00:00.000Z'),
      deletedAt: null,
    });
    this.rows.push(row);
    return Promise.resolve(row);
  };

  softDelete = (id: string): Promise<void> => {
    this.softDeleteCalls.push(id);
    const row = this.rows.find((r) => r.id === id);
    if (row !== undefined) {
      row.deletedAt = new Date('2026-05-01T01:00:00.000Z');
      row.isDefault = false;
    }
    return Promise.resolve();
  };

  setDefaultCalls: Array<{ userId: string; paymentMethodId: string }> = [];
  // When true, the target row is dropped during setDefault so the service's
  // follow-up findById returns null — exercises the "row vanished mid-flight"
  // PaymentError branch.
  vanishOnSetDefault = false;

  setDefault = (userId: string, paymentMethodId: string): Promise<void> => {
    this.setDefaultCalls.push({ userId, paymentMethodId });
    // Mirror the repo: clear the user's current default first, then promote
    // the target keyed by id within the same user scope.
    for (const r of this.rows) {
      if (r.userId === userId && r.isDefault) {
        r.isDefault = false;
        r.updatedAt = new Date('2026-05-01T02:00:00.000Z');
      }
    }
    if (this.vanishOnSetDefault) {
      this.rows = this.rows.filter((r) => r.id !== paymentMethodId);
      return Promise.resolve();
    }
    const row = this.rows.find((r) => r.id === paymentMethodId && r.userId === userId);
    if (row !== undefined) {
      row.isDefault = true;
      row.updatedAt = new Date('2026-05-01T02:00:00.000Z');
    }
    return Promise.resolve();
  };

  updateStatus = (id: string, status: PaymentMethod['status']): Promise<PaymentMethod | null> => {
    this.updateStatusCalls.push({ id, status });
    if (this.returnNullOnUpdate) return Promise.resolve(null);
    const row = this.rows.find((r) => r.id === id);
    if (row === undefined) return Promise.resolve(null);
    row.status = status;
    row.updatedAt = new Date('2026-05-01T02:00:00.000Z');
    return Promise.resolve(row);
  };

  updateBankAccountDetails = (
    id: string,
    patch: UpsertCall['patch'],
  ): Promise<PaymentMethod | null> => {
    this.updateBankAccountDetailsCalls.push({ id, patch });
    if (this.returnNullOnUpdate) return Promise.resolve(null);
    const row = this.rows.find((r) => r.id === id);
    if (row === undefined) return Promise.resolve(null);
    row.aeropayPaymentMethodRef = patch.aeropayPaymentMethodRef ?? null;
    row.bankName = patch.bankName ?? null;
    row.last4 = patch.last4 ?? null;
    row.status = patch.status;
    row.updatedAt = new Date('2026-05-01T02:00:00.000Z');
    return Promise.resolve(row);
  };
}

class FakeAeropayClient implements AeropayClientLike {
  linkCalls: Array<{ customerRef: string; returnUrl: string }> = [];
  getBankAccountCalls: string[] = [];
  nextLinkSession: AeropayLinkSession = {
    id: 'link_session_test_1',
    hostedUrl: 'https://link.aeropay.com/session/test_1',
    expiresAt: new Date('2026-05-01T03:00:00.000Z'),
  };
  bankAccountsById = new Map<string, AeropayBankAccount>();

  linkBankAccount = (input: {
    customerRef: string;
    returnUrl: string;
  }): Promise<AeropayLinkSession> => {
    this.linkCalls.push(input);
    return Promise.resolve(this.nextLinkSession);
  };

  getBankAccount = (id: string): Promise<AeropayBankAccount> => {
    this.getBankAccountCalls.push(id);
    const account = this.bankAccountsById.get(id);
    if (account === undefined) {
      return Promise.reject(new Error(`unexpected getBankAccount: ${id}`));
    }
    return Promise.resolve(account);
  };

  // Stubs for the surface PaymentMethodsService doesn't drive directly —
  // checkout owns createPayment, the refunds/payouts services own the
  // rest. Presence forces AeropayClientLike conformance at compile time
  // so a future interface change does not silently bypass these tests.
  createPayment = (): Promise<never> => Promise.reject(new Error('not used in payment-methods'));

  /** Upstream payments the outcome-unknown reversal path may look up. */
  paymentsById = new Map<string, AeropayPayment>();
  getPaymentCalls: string[] = [];
  cancelCalls: string[] = [];
  refundCalls: RefundPaymentInput[] = [];
  /** When set, the next cancel/refund rejects with it. */
  nextReversalError: Error | null = null;

  getPayment = (id: string): Promise<AeropayPayment> => {
    this.getPaymentCalls.push(id);
    const payment = this.paymentsById.get(id);
    if (payment === undefined) return Promise.reject(new Error(`unexpected getPayment: ${id}`));
    return Promise.resolve(payment);
  };

  cancelPayment = (id: string): Promise<AeropayPayment> => {
    this.cancelCalls.push(id);
    return this.reversed(id, 'canceled');
  };

  refundPayment = (input: RefundPaymentInput): Promise<AeropayPayment> => {
    this.refundCalls.push(input);
    return this.reversed(input.paymentId, 'refunded');
  };

  private reversed(id: string, status: AeropayPayment['status']): Promise<AeropayPayment> {
    if (this.nextReversalError !== null) {
      const err = this.nextReversalError;
      this.nextReversalError = null;
      return Promise.reject(err);
    }
    const payment = this.paymentsById.get(id);
    if (payment === undefined) return Promise.reject(new Error(`unexpected reversal: ${id}`));
    const next = { ...payment, status };
    this.paymentsById.set(id, next);
    return Promise.resolve(next);
  }

  createPayout = (): Promise<never> => Promise.reject(new Error('not used in payment-methods'));
}

interface UpdateTxStatusCall {
  readonly id: string;
  readonly status: PaymentStatus;
  readonly patch: TxStatusPatch;
}

class FakePaymentTransactionsRepo {
  rows: PaymentTransaction[] = [];
  findByProviderRefCalls: Array<{ provider: string; providerRef: string }> = [];
  updateStatusCalls: UpdateTxStatusCall[] = [];
  flagCalls: Array<{ id: string; reason: string }> = [];
  lockCalls: string[] = [];
  /** Simulates another writer moving the row between the pre-read and the lock. */
  statusOnLock: PaymentStatus | null = null;

  lockById = (id: string): Promise<PaymentTransaction | null> => {
    this.lockCalls.push(id);
    const row = this.rows.find((r) => r.id === id);
    if (row !== undefined && this.statusOnLock !== null) {
      row.status = this.statusOnLock;
      this.statusOnLock = null;
    }
    return Promise.resolve(row ?? null);
  };

  flagForReview = (id: string, reason: string): Promise<PaymentTransaction | null> => {
    this.flagCalls.push({ id, reason });
    const row = this.rows.find((r) => r.id === id);
    if (row === undefined) return Promise.resolve(null);
    row.reviewReason = reason;
    return Promise.resolve(row);
  };
  adoptCalls: Array<{ id: string; expectedRef: string; providerRef: string }> = [];

  findOutcomeUnknownCheckoutCharge = (orderId: string): Promise<PaymentTransaction | null> =>
    Promise.resolve(
      this.rows.find(
        (r) =>
          r.orderId === orderId &&
          r.provider === 'aeropay' &&
          r.status === 'failed' &&
          r.failureCode === 'CHARGE_OUTCOME_UNKNOWN' &&
          r.providerRef.startsWith('pending:'),
      ) ?? null,
    );

  adoptProviderRef = (
    id: string,
    expectedRef: string,
    providerRef: string,
  ): Promise<PaymentTransaction | null> => {
    this.adoptCalls.push({ id, expectedRef, providerRef });
    const row = this.rows.find((r) => r.id === id && r.providerRef === expectedRef);
    if (row === undefined) return Promise.resolve(null);
    row.providerRef = providerRef;
    return Promise.resolve(row);
  };

  findByProviderRef = (
    provider: string,
    providerRef: string,
  ): Promise<PaymentTransaction | null> => {
    this.findByProviderRefCalls.push({ provider, providerRef });
    return Promise.resolve(
      this.rows.find((r) => r.provider === provider && r.providerRef === providerRef) ?? null,
    );
  };

  updateStatus = (
    id: string,
    status: PaymentStatus,
    patch: TxStatusPatch = {},
  ): Promise<PaymentTransaction | null> => {
    this.updateStatusCalls.push({ id, status, patch });
    const row = this.rows.find((r) => r.id === id);
    if (row === undefined) return Promise.resolve(null);
    // Mirrors the repo's forward-only compare-and-set.
    if (!canAdvancePaymentStatus(row.status, status)) return Promise.resolve(null);
    row.status = status;
    if (patch.authorizedAt !== undefined) row.authorizedAt = patch.authorizedAt;
    if (patch.settledAt !== undefined) row.settledAt = patch.settledAt;
    if (patch.failedAt !== undefined) row.failedAt = patch.failedAt;
    if (patch.canceledAt !== undefined) row.canceledAt = patch.canceledAt;
    if (patch.failureCode !== undefined) row.failureCode = patch.failureCode;
    if (patch.failureReason !== undefined) row.failureReason = patch.failureReason;
    if (patch.rawResponse !== undefined) row.rawResponse = patch.rawResponse;
    row.updatedAt = new Date('2026-05-02T13:00:00.000Z');
    return Promise.resolve(row);
  };

  closeOutcomeUnknownCheckoutCharge = (
    id: string,
    status: 'canceled' | 'refunded',
    patch: Pick<TxStatusPatch, 'canceledAt' | 'rawResponse'> = {},
  ): Promise<PaymentTransaction | null> => {
    this.updateStatusCalls.push({ id, status, patch });
    const row = this.rows.find((r) => r.id === id);
    // Mirrors the repo's compare-and-set on an outcome-unknown failed row.
    if (row?.status !== 'failed' || row.failureCode !== 'CHARGE_OUTCOME_UNKNOWN') {
      return Promise.resolve(null);
    }
    row.status = status;
    if (patch.canceledAt !== undefined) row.canceledAt = patch.canceledAt;
    if (patch.rawResponse !== undefined) row.rawResponse = patch.rawResponse;
    row.updatedAt = new Date('2026-05-02T13:00:00.000Z');
    return Promise.resolve(row);
  };
}

class FakeOrdersRepo {
  rows: Order[] = [];
  findByIdCalls: string[] = [];

  findById = (id: string): Promise<Order | null> => {
    this.findByIdCalls.push(id);
    return Promise.resolve(this.rows.find((r) => r.id === id) ?? null);
  };
}

/**
 * Records every `transition()` request the service routes through the
 * single chokepoint. `nextError` lets a test simulate the state machine
 * rejecting the PAYMENT_FAILED edge (order advanced past `placed`) so we
 * can pin both catch branches. The real result is discarded by the
 * payment-failed path, so the resolved value only needs to type-check.
 */
class FakeOrderTransitionService {
  calls: TransitionRequest[] = [];
  nextError: Error | null = null;

  transition = (req: TransitionRequest): Promise<TransitionResult> => {
    this.calls.push(req);
    if (this.nextError !== null) return Promise.reject(this.nextError);
    return Promise.resolve({
      orderId: req.orderId,
      fromStatus: 'placed',
      toStatus: 'payment_failed',
      occurredAt: new Date(),
    });
  };
}

type SettlementEntryInput = Omit<NewLedgerEntry, 'id'> & { readonly id?: string };

class FakeLedgerEntriesRepo {
  rows: LedgerEntry[] = [];
  recordTransactionCalls: Array<readonly SettlementEntryInput[]> = [];
  private idSeq = 1;

  recordTransaction = (
    entries: readonly SettlementEntryInput[],
  ): Promise<readonly LedgerEntry[]> => {
    this.recordTransactionCalls.push(entries);
    if (entries.length === 0) {
      throw new InvariantError('recordTransaction: at least one entry required');
    }
    let debit = 0;
    let credit = 0;
    for (const e of entries) {
      debit += e.debitCents ?? 0;
      credit += e.creditCents ?? 0;
    }
    if (debit !== credit) {
      throw new InvariantError(
        `recordTransaction: unbalanced ledger — debits=${String(debit)} credits=${String(credit)}`,
      );
    }
    const now = new Date('2026-05-02T13:00:00.000Z');
    const materialized: LedgerEntry[] = entries.map((e) => ({
      id: e.id ?? `01935f3d-0000-7000-8000-${String(0x5000 + this.idSeq++).padStart(12, '0')}`,
      orderId: e.orderId ?? null,
      payoutId: e.payoutId ?? null,
      refundId: e.refundId ?? null,
      accountType: e.accountType,
      accountRef: e.accountRef ?? null,
      debitCents: e.debitCents ?? 0,
      creditCents: e.creditCents ?? 0,
      description: e.description,
      occurredAt: e.occurredAt ?? now,
      createdAt: now,
    }));
    this.rows.push(...materialized);
    return Promise.resolve(materialized);
  };

  listForOrder = (orderId: string): Promise<readonly LedgerEntry[]> =>
    Promise.resolve(this.rows.filter((r) => r.orderId === orderId));
}

class FakeRefundsRepo {
  committed = 0;
  completed = 0;
  committedCents = (): Promise<number> => Promise.resolve(this.committed);
  totalRefundedCents = (): Promise<number> => Promise.resolve(this.completed);
}

/**
 * Records the calls PaymentMethodsService.applyWebhook routes to the
 * dispensary-bank-link + payout-webhook services. The routing itself is
 * what these fakes pin here; the services' own behavior is covered by
 * their dedicated unit suites.
 */
class FakeDispensaryBankLinkService {
  linkedCalls: Array<{ dispensaryId: string; bankAccountId: string }> = [];
  failedCalls: string[] = [];

  applyBankLinked = (dispensaryId: string, bankAccountId: string): Promise<void> => {
    this.linkedCalls.push({ dispensaryId, bankAccountId });
    return Promise.resolve();
  };

  applyBankFailed = (dispensaryId: string): void => {
    this.failedCalls.push(dispensaryId);
  };
}

class FakeDriverBankLinkService {
  linkedCalls: Array<{ driverUserId: string; bankAccountId: string }> = [];
  failedCalls: string[] = [];

  applyBankLinked = (driverUserId: string, bankAccountId: string): Promise<void> => {
    this.linkedCalls.push({ driverUserId, bankAccountId });
    return Promise.resolve();
  };

  applyBankFailed = (driverUserId: string): void => {
    this.failedCalls.push(driverUserId);
  };
}

class FakePayoutWebhookService {
  paidCalls: Array<{ ref: string; occurredAt: Date }> = [];
  failedCalls: Array<{ ref: string; raw: Readonly<Record<string, unknown>> }> = [];

  applyPaid = (ref: string, occurredAt: Date): Promise<void> => {
    this.paidCalls.push({ ref, occurredAt });
    return Promise.resolve();
  };

  applyFailed = (ref: string, raw: Readonly<Record<string, unknown>>): Promise<void> => {
    this.failedCalls.push({ ref, raw });
    return Promise.resolve();
  };
}

function build(): {
  service: PaymentMethodsService;
  repo: FakePaymentMethodsRepo;
  txRepo: FakePaymentTransactionsRepo;
  ordersRepo: FakeOrdersRepo;
  orderTransitions: FakeOrderTransitionService;
  ledgerRepo: FakeLedgerEntriesRepo;
  refundsRepo: FakeRefundsRepo;
  aeropay: FakeAeropayClient;
  dispensaryBankLink: FakeDispensaryBankLinkService;
  driverBankLink: FakeDriverBankLinkService;
  payoutWebhooks: FakePayoutWebhookService;
} {
  const repo = new FakePaymentMethodsRepo();
  const txRepo = new FakePaymentTransactionsRepo();
  const ordersRepo = new FakeOrdersRepo();
  const orderTransitions = new FakeOrderTransitionService();
  const ledgerRepo = new FakeLedgerEntriesRepo();
  const refundsRepo = new FakeRefundsRepo();
  const aeropay = new FakeAeropayClient();
  const dispensaryBankLink = new FakeDispensaryBankLinkService();
  const driverBankLink = new FakeDriverBankLinkService();
  const payoutWebhooks = new FakePayoutWebhookService();
  // The settlement path opens a single transaction. The fake just hands the
  // service back the same singleton repos via the factory closure — there is
  // no real tx isolation to model in unit tests, only the ordering guarantee
  // that the status flip and the ledger insert both run.
  const fakeDb = {
    transaction: <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn({}),
  } as unknown as Database;
  const settlementReposFor: SettlementScopedReposFactory = () =>
    ({
      paymentTransactions: txRepo,
      ledgerEntries: ledgerRepo,
      refunds: refundsRepo,
    }) as unknown as SettlementScopedRepos;
  const service = new PaymentMethodsService(
    repo as unknown as PaymentMethodsRepository,
    txRepo as unknown as PaymentTransactionsRepository,
    ordersRepo as unknown as OrdersRepository,
    orderTransitions as unknown as OrderTransitionService,
    fakeDb,
    settlementReposFor,
    aeropay,
    dispensaryBankLink as unknown as DispensaryBankLinkService,
    driverBankLink as unknown as DriverBankLinkService,
    payoutWebhooks as unknown as PayoutWebhookService,
  );
  return {
    service,
    repo,
    txRepo,
    ordersRepo,
    orderTransitions,
    ledgerRepo,
    refundsRepo,
    aeropay,
    dispensaryBankLink,
    driverBankLink,
    payoutWebhooks,
  };
}

describe('PaymentMethodsService.list', () => {
  it('projects the user rows into the response shape (excluding deleted)', async () => {
    const { service, repo } = build();
    repo.rows.push(
      makeMethod({ id: '01935f3d-0000-7000-8000-000000000aaa' }),
      makeMethod({
        id: '01935f3d-0000-7000-8000-000000000bbb',
        userId: OTHER_USER_ID,
      }),
      makeMethod({
        id: '01935f3d-0000-7000-8000-000000000ccc',
        deletedAt: new Date('2026-04-01T00:00:00.000Z'),
      }),
    );

    const res = await service.list(USER_ID);

    expect(res.paymentMethods).toHaveLength(1);
    expect(res.paymentMethods[0]?.id).toBe('01935f3d-0000-7000-8000-000000000aaa');
    expect(res.paymentMethods[0]?.bankName).toBe('Test Bank');
    expect(res.paymentMethods[0]?.last4).toBe('1234');
    expect(res.paymentMethods[0]?.status).toBe('active');
    expect(res.paymentMethods[0]?.createdAt).toBe('2026-05-01T00:00:00.000Z');
  });

  it('returns an empty list when the user has no methods', async () => {
    const { service } = build();
    const res = await service.list(USER_ID);
    expect(res.paymentMethods).toEqual([]);
  });
});

describe('PaymentMethodsService.linkAeropay', () => {
  it('mints a hosted link session and persists a pending row', async () => {
    const { service, repo, aeropay } = build();

    const res = await service.linkAeropay(USER_ID, 'https://app.dankdash.com/link/return');

    expect(aeropay.linkCalls).toEqual([
      { customerRef: USER_ID, returnUrl: 'https://app.dankdash.com/link/return' },
    ]);
    expect(repo.rows).toHaveLength(1);
    expect(repo.rows[0]?.status).toBe('pending');
    expect(repo.rows[0]?.aeropayPaymentMethodRef).toBe('link_session_test_1');
    expect(repo.rows[0]?.userId).toBe(USER_ID);
    expect(res.link.hostedUrl).toBe('https://link.aeropay.com/session/test_1');
    expect(res.link.id).toBe('link_session_test_1');
    expect(res.link.expiresAt).toBe('2026-05-01T03:00:00.000Z');
    expect(res.paymentMethod.status).toBe('pending');
  });

  it('refuses to mint a second link while one is already pending', async () => {
    const { service, repo } = build();
    repo.rows.push(
      makeMethod({
        id: '01935f3d-0000-7000-8000-000000000bbb',
        status: 'pending',
        aeropayPaymentMethodRef: 'link_session_test_existing',
      }),
    );

    await expect(
      service.linkAeropay(USER_ID, 'https://app.dankdash.com/link/return'),
    ).rejects.toMatchObject({
      code: 'PAYMENT_METHOD_LINK_IN_PROGRESS',
    });
    await expect(
      service.linkAeropay(USER_ID, 'https://app.dankdash.com/link/return'),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('allows a new link when prior rows are active or failed (only `pending` blocks)', async () => {
    const { service, repo } = build();
    repo.rows.push(makeMethod({ status: 'active' }));

    await expect(
      service.linkAeropay(USER_ID, 'https://app.dankdash.com/link/return'),
    ).resolves.toBeDefined();
    expect(repo.rows).toHaveLength(2);
  });
});

describe('PaymentMethodsService.delete', () => {
  it('soft-deletes a method the caller owns', async () => {
    const { service, repo } = build();
    repo.rows.push(makeMethod({ id: '01935f3d-0000-7000-8000-000000000aaa' }));

    await service.delete(USER_ID, '01935f3d-0000-7000-8000-000000000aaa');

    expect(repo.softDeleteCalls).toEqual(['01935f3d-0000-7000-8000-000000000aaa']);
    expect(repo.rows[0]?.deletedAt).not.toBeNull();
  });

  it('returns 404-shape for a method owned by another user', async () => {
    const { service, repo } = build();
    repo.rows.push(makeMethod({ userId: OTHER_USER_ID }));

    await expect(
      service.delete(USER_ID, '01935f3d-0000-7000-8000-000000000aaa'),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(repo.softDeleteCalls).toHaveLength(0);
  });

  it('returns 404-shape for a method that does not exist', async () => {
    const { service } = build();

    await expect(
      service.delete(USER_ID, '01935f3d-0000-7000-8000-000000000fff'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('returns 404-shape for an already-deleted method', async () => {
    const { service, repo } = build();
    repo.rows.push(makeMethod({ deletedAt: new Date('2026-04-01T00:00:00.000Z') }));

    await expect(
      service.delete(USER_ID, '01935f3d-0000-7000-8000-000000000aaa'),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('PaymentMethodsService.setDefault', () => {
  const TARGET_ID = '01935f3d-0000-7000-8000-000000000aaa';
  const PRIOR_DEFAULT_ID = '01935f3d-0000-7000-8000-000000000bbb';

  it('promotes the target and demotes the previous default', async () => {
    const { service, repo } = build();
    repo.rows.push(makeMethod({ id: PRIOR_DEFAULT_ID, isDefault: true }));
    repo.rows.push(makeMethod({ id: TARGET_ID, isDefault: false }));

    const res = await service.setDefault(USER_ID, TARGET_ID);

    expect(res.paymentMethod.id).toBe(TARGET_ID);
    expect(res.paymentMethod.isDefault).toBe(true);
    expect(repo.setDefaultCalls).toEqual([{ userId: USER_ID, paymentMethodId: TARGET_ID }]);
    expect(repo.rows.find((r) => r.id === PRIOR_DEFAULT_ID)?.isDefault).toBe(false);
    expect(repo.rows.find((r) => r.id === TARGET_ID)?.isDefault).toBe(true);
  });

  it('is an idempotent no-op when the method is already default', async () => {
    const { service, repo } = build();
    repo.rows.push(makeMethod({ id: TARGET_ID, isDefault: true }));

    const res = await service.setDefault(USER_ID, TARGET_ID);

    expect(res.paymentMethod.id).toBe(TARGET_ID);
    expect(res.paymentMethod.isDefault).toBe(true);
    // No redundant transaction for a method that already holds the flag.
    expect(repo.setDefaultCalls).toHaveLength(0);
  });

  it('returns 404-shape for a method owned by another user', async () => {
    const { service, repo } = build();
    repo.rows.push(makeMethod({ id: TARGET_ID, userId: OTHER_USER_ID }));

    await expect(service.setDefault(USER_ID, TARGET_ID)).rejects.toBeInstanceOf(NotFoundError);
    expect(repo.setDefaultCalls).toHaveLength(0);
  });

  it('returns 404-shape for a method that does not exist', async () => {
    const { service, repo } = build();

    await expect(
      service.setDefault(USER_ID, '01935f3d-0000-7000-8000-000000000fff'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(repo.setDefaultCalls).toHaveLength(0);
  });

  it('returns 404-shape for an already-deleted method', async () => {
    const { service, repo } = build();
    repo.rows.push(makeMethod({ id: TARGET_ID, deletedAt: new Date('2026-04-01T00:00:00.000Z') }));

    await expect(service.setDefault(USER_ID, TARGET_ID)).rejects.toBeInstanceOf(NotFoundError);
    expect(repo.setDefaultCalls).toHaveLength(0);
  });

  it('refuses to default a pending method (409 PAYMENT_METHOD_NOT_ACTIVE)', async () => {
    const { service, repo } = build();
    repo.rows.push(makeMethod({ id: TARGET_ID, status: 'pending', isDefault: false }));

    await expect(service.setDefault(USER_ID, TARGET_ID)).rejects.toMatchObject({
      code: 'PAYMENT_METHOD_NOT_ACTIVE',
    });
    expect(repo.setDefaultCalls).toHaveLength(0);
  });

  it('refuses to default a failed method (409 PAYMENT_METHOD_NOT_ACTIVE)', async () => {
    const { service, repo } = build();
    repo.rows.push(makeMethod({ id: TARGET_ID, status: 'failed', isDefault: false }));

    await expect(service.setDefault(USER_ID, TARGET_ID)).rejects.toBeInstanceOf(ConflictError);
    expect(repo.setDefaultCalls).toHaveLength(0);
  });

  it('throws a 500 PaymentError when the row vanishes mid-promotion', async () => {
    const { service, repo } = build();
    repo.rows.push(makeMethod({ id: TARGET_ID, isDefault: false }));
    repo.vanishOnSetDefault = true;

    await expect(service.setDefault(USER_ID, TARGET_ID)).rejects.toMatchObject({
      code: 'PAYMENT_METHOD_INVALID',
      statusCode: 500,
    });
    expect(repo.setDefaultCalls).toHaveLength(1);
  });
});

describe('PaymentMethodsService.applyWebhook', () => {
  function bankAccount(overrides: Partial<AeropayBankAccount> = {}): AeropayBankAccount {
    return {
      id: 'ba_real_account_123',
      customerRef: USER_ID,
      status: 'linked',
      maskedAccountNumber: '******1234',
      institutionName: 'Test Bank',
      ...overrides,
    };
  }

  it('promotes a pending row to active on bank_account.linked', async () => {
    const { service, repo, aeropay } = build();
    repo.rows.push(
      makeMethod({
        status: 'pending',
        aeropayPaymentMethodRef: 'link_session_test_1',
        bankName: null,
        last4: null,
      }),
    );
    aeropay.bankAccountsById.set('ba_real_account_123', bankAccount());

    const outcome: AeropayWebhookOutcome = {
      type: 'bank_account.linked',
      eventId: 'evt_test_1',
      objectId: 'ba_real_account_123',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    };

    await service.applyWebhook(outcome);

    expect(repo.updateBankAccountDetailsCalls).toHaveLength(1);
    const call = repo.updateBankAccountDetailsCalls[0];
    expect(call?.patch).toEqual({
      aeropayPaymentMethodRef: 'ba_real_account_123',
      bankName: 'Test Bank',
      last4: '1234',
      status: 'active',
    });
    expect(aeropay.getBankAccountCalls).toEqual(['ba_real_account_123']);
  });

  it('is a no-op when the same bank_account.linked arrives twice (replay)', async () => {
    const { service, repo, aeropay } = build();
    // Already active row keyed by the bank account id — second delivery
    // hits the direct lookup branch and short-circuits.
    repo.rows.push(
      makeMethod({
        status: 'active',
        aeropayPaymentMethodRef: 'ba_real_account_123',
      }),
    );
    aeropay.bankAccountsById.set('ba_real_account_123', bankAccount());

    await service.applyWebhook({
      type: 'bank_account.linked',
      eventId: 'evt_test_1',
      objectId: 'ba_real_account_123',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    });

    expect(repo.updateBankAccountDetailsCalls).toHaveLength(0);
  });

  it('uses last4=null when the masked number has no trailing 4-digit run', async () => {
    const { service, repo, aeropay } = build();
    repo.rows.push(
      makeMethod({ status: 'pending', aeropayPaymentMethodRef: 'link_session_test_1' }),
    );
    aeropay.bankAccountsById.set(
      'ba_real_account_123',
      bankAccount({ maskedAccountNumber: 'masked-no-digits' }),
    );

    await service.applyWebhook({
      type: 'bank_account.linked',
      eventId: 'evt_test_2',
      objectId: 'ba_real_account_123',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    });

    expect(repo.updateBankAccountDetailsCalls[0]?.patch.last4).toBeNull();
  });

  it('does nothing when no pending row exists for the customer', async () => {
    const { service, repo, aeropay } = build();
    aeropay.bankAccountsById.set('ba_real_account_123', bankAccount());

    await service.applyWebhook({
      type: 'bank_account.linked',
      eventId: 'evt_test_3',
      objectId: 'ba_real_account_123',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    });

    expect(repo.updateBankAccountDetailsCalls).toHaveLength(0);
    expect(repo.updateStatusCalls).toHaveLength(0);
  });

  it('does not match a row owned by a different user (direct ref guard)', async () => {
    const { service, repo, aeropay } = build();
    repo.rows.push(
      makeMethod({
        userId: OTHER_USER_ID,
        status: 'active',
        aeropayPaymentMethodRef: 'ba_real_account_123',
      }),
    );
    aeropay.bankAccountsById.set('ba_real_account_123', bankAccount());

    await service.applyWebhook({
      type: 'bank_account.linked',
      eventId: 'evt_test_4',
      objectId: 'ba_real_account_123',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    });

    expect(repo.updateBankAccountDetailsCalls).toHaveLength(0);
  });

  it('raises PAYMENT_METHOD_INVALID when the matched row vanishes during update', async () => {
    const { service, repo, aeropay } = build();
    repo.rows.push(
      makeMethod({ status: 'pending', aeropayPaymentMethodRef: 'link_session_test_1' }),
    );
    aeropay.bankAccountsById.set('ba_real_account_123', bankAccount());
    repo.returnNullOnUpdate = true;

    await expect(
      service.applyWebhook({
        type: 'bank_account.linked',
        eventId: 'evt_test_5',
        objectId: 'ba_real_account_123',
        occurredAt: new Date('2026-05-01T00:00:00.000Z'),
        raw: {},
      }),
    ).rejects.toBeInstanceOf(PaymentError);
  });

  it('flips the pending row to failed on bank_account.failed', async () => {
    const { service, repo, aeropay } = build();
    repo.rows.push(
      makeMethod({ status: 'pending', aeropayPaymentMethodRef: 'link_session_test_1' }),
    );
    aeropay.bankAccountsById.set('ba_real_account_123', bankAccount({ status: 'failed' }));

    await service.applyWebhook({
      type: 'bank_account.failed',
      eventId: 'evt_test_6',
      objectId: 'ba_real_account_123',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    });

    expect(repo.updateStatusCalls).toEqual([{ id: repo.rows[0]?.id, status: 'failed' }]);
  });

  it('does nothing on bank_account.failed when the row is already failed (dedupe)', async () => {
    const { service, repo, aeropay } = build();
    repo.rows.push(
      makeMethod({ status: 'failed', aeropayPaymentMethodRef: 'ba_real_account_123' }),
    );
    aeropay.bankAccountsById.set('ba_real_account_123', bankAccount({ status: 'failed' }));

    await service.applyWebhook({
      type: 'bank_account.failed',
      eventId: 'evt_test_7',
      objectId: 'ba_real_account_123',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    });

    expect(repo.updateStatusCalls).toHaveLength(0);
  });

  it('does nothing on bank_account.failed when no row matches', async () => {
    const { service, repo, aeropay } = build();
    aeropay.bankAccountsById.set('ba_real_account_123', bankAccount({ status: 'failed' }));

    await service.applyWebhook({
      type: 'bank_account.failed',
      eventId: 'evt_test_8',
      objectId: 'ba_real_account_123',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    });

    expect(repo.updateStatusCalls).toHaveLength(0);
  });

  it('noops on an ignored event type', async () => {
    const { service, repo, aeropay } = build();

    await service.applyWebhook({
      type: 'ignored',
      eventName: 'something.unrecognized',
      eventId: 'evt_test_9',
    });

    expect(aeropay.getBankAccountCalls).toHaveLength(0);
    expect(repo.updateStatusCalls).toHaveLength(0);
    expect(repo.updateBankAccountDetailsCalls).toHaveLength(0);
  });

  it('noops on payment.refunded when no local payment transaction matches', async () => {
    const { service, repo, txRepo, orderTransitions, ledgerRepo, aeropay } = build();

    await service.applyWebhook({
      type: 'payment.refunded',
      eventId: 'evt_test_10',
      objectId: 'pay_test_refunded',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    });

    expect(aeropay.getBankAccountCalls).toHaveLength(0);
    expect(repo.updateStatusCalls).toHaveLength(0);
    // The handler resolves the payment first, then no-ops when absent.
    expect(txRepo.findByProviderRefCalls).toEqual([
      { provider: 'aeropay', providerRef: 'pay_test_refunded' },
    ]);
    expect(txRepo.updateStatusCalls).toHaveLength(0);
    expect(ledgerRepo.recordTransactionCalls).toHaveLength(0);
    expect(orderTransitions.calls).toHaveLength(0);
  });

  it('routes payout.paid to the payout webhook service with the object id + event time', async () => {
    const { service, payoutWebhooks, txRepo, orderTransitions } = build();
    const occurredAt = new Date('2026-05-01T00:00:00.000Z');

    await service.applyWebhook({
      type: 'payout.paid',
      eventId: 'evt_test_11',
      objectId: 'po_test_1',
      occurredAt,
      raw: {},
    });

    expect(payoutWebhooks.paidCalls).toEqual([{ ref: 'po_test_1', occurredAt }]);
    expect(payoutWebhooks.failedCalls).toHaveLength(0);
    expect(txRepo.findByProviderRefCalls).toHaveLength(0);
    expect(orderTransitions.calls).toHaveLength(0);
  });

  it('routes payout.failed to the payout webhook service with the raw envelope', async () => {
    const { service, payoutWebhooks } = build();
    const raw = { data: { object: { failure_reason: 'bank_rejected' } } };

    await service.applyWebhook({
      type: 'payout.failed',
      eventId: 'evt_test_12',
      objectId: 'po_test_2',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw,
    });

    expect(payoutWebhooks.failedCalls).toEqual([{ ref: 'po_test_2', raw }]);
    expect(payoutWebhooks.paidCalls).toHaveLength(0);
  });

  it('routes a dispensary-namespaced bank_account.linked to the dispensary bank-link service', async () => {
    const { service, repo, dispensaryBankLink, aeropay } = build();
    aeropay.bankAccountsById.set(
      'ba_real_account_123',
      bankAccount({ customerRef: `dispensary:${DISPENSARY_ID}` }),
    );

    await service.applyWebhook({
      type: 'bank_account.linked',
      eventId: 'evt_test_disp_1',
      objectId: 'ba_real_account_123',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    });

    expect(dispensaryBankLink.linkedCalls).toEqual([
      { dispensaryId: DISPENSARY_ID, bankAccountId: 'ba_real_account_123' },
    ]);
    // The consumer payment_methods path must not run for a dispensary ref.
    expect(repo.updateBankAccountDetailsCalls).toHaveLength(0);
    expect(aeropay.getBankAccountCalls).toEqual(['ba_real_account_123']);
  });

  it('routes a dispensary-namespaced bank_account.failed to the dispensary bank-link service', async () => {
    const { service, repo, dispensaryBankLink, aeropay } = build();
    aeropay.bankAccountsById.set(
      'ba_real_account_123',
      bankAccount({ customerRef: `dispensary:${DISPENSARY_ID}`, status: 'failed' }),
    );

    await service.applyWebhook({
      type: 'bank_account.failed',
      eventId: 'evt_test_disp_2',
      objectId: 'ba_real_account_123',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    });

    expect(dispensaryBankLink.failedCalls).toEqual([DISPENSARY_ID]);
    expect(repo.updateStatusCalls).toHaveLength(0);
  });

  it('routes a driver-namespaced bank_account.linked to the driver bank-link service', async () => {
    const { service, repo, driverBankLink, dispensaryBankLink, aeropay } = build();
    aeropay.bankAccountsById.set(
      'ba_real_account_123',
      bankAccount({ customerRef: `driver:${DRIVER_ID}` }),
    );

    await service.applyWebhook({
      type: 'bank_account.linked',
      eventId: 'evt_test_driver_1',
      objectId: 'ba_real_account_123',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    });

    expect(driverBankLink.linkedCalls).toEqual([
      { driverUserId: DRIVER_ID, bankAccountId: 'ba_real_account_123' },
    ]);
    // Neither the dispensary path nor the consumer payment_methods path runs.
    expect(dispensaryBankLink.linkedCalls).toHaveLength(0);
    expect(repo.updateBankAccountDetailsCalls).toHaveLength(0);
    expect(aeropay.getBankAccountCalls).toEqual(['ba_real_account_123']);
  });

  it('routes a driver-namespaced bank_account.failed to the driver bank-link service', async () => {
    const { service, repo, driverBankLink, dispensaryBankLink, aeropay } = build();
    aeropay.bankAccountsById.set(
      'ba_real_account_123',
      bankAccount({ customerRef: `driver:${DRIVER_ID}`, status: 'failed' }),
    );

    await service.applyWebhook({
      type: 'bank_account.failed',
      eventId: 'evt_test_driver_2',
      objectId: 'ba_real_account_123',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    });

    expect(driverBankLink.failedCalls).toEqual([DRIVER_ID]);
    expect(dispensaryBankLink.failedCalls).toHaveLength(0);
    expect(repo.updateStatusCalls).toHaveLength(0);
  });
});

describe('PaymentMethodsService.applyWebhook — payment.authorized', () => {
  it('flips an initiated payment row to authorized and stamps authorizedAt', async () => {
    const { service, txRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'initiated' }));

    await service.applyWebhook({
      type: 'payment.authorized',
      eventId: 'evt_pay_auth_1',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.findByProviderRefCalls).toEqual([
      { provider: 'aeropay', providerRef: AEROPAY_PAYMENT_ID },
    ]);
    expect(txRepo.updateStatusCalls).toEqual([
      {
        id: PAYMENT_TX_ID,
        status: 'authorized',
        patch: { authorizedAt: WEBHOOK_OCCURRED_AT },
      },
    ]);
  });

  it('is a no-op when the row is already authorized (replay)', async () => {
    const { service, txRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));

    await service.applyWebhook({
      type: 'payment.authorized',
      eventId: 'evt_pay_auth_2',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toHaveLength(0);
  });

  it('is a no-op when the row is already settled (do not regress)', async () => {
    const { service, txRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'settled' }));

    await service.applyWebhook({
      type: 'payment.authorized',
      eventId: 'evt_pay_auth_3',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toHaveLength(0);
  });

  it('does nothing when the late event arrives on a terminal failed row', async () => {
    const { service, txRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'failed' }));

    await service.applyWebhook({
      type: 'payment.authorized',
      eventId: 'evt_pay_auth_4',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toHaveLength(0);
  });

  it('does nothing when no payment_transactions row matches the provider ref', async () => {
    const { service, txRepo, orderTransitions } = build();

    await service.applyWebhook({
      type: 'payment.authorized',
      eventId: 'evt_pay_auth_5',
      objectId: 'pay_unknown_999',
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.findByProviderRefCalls).toEqual([
      { provider: 'aeropay', providerRef: 'pay_unknown_999' },
    ]);
    expect(txRepo.updateStatusCalls).toHaveLength(0);
    expect(orderTransitions.calls).toHaveLength(0);
  });
});

describe('PaymentMethodsService.applyWebhook — payment.settled', () => {
  it('flips an authorized row to settled and stamps settledAt', async () => {
    const { service, txRepo, ordersRepo } = build();
    txRepo.rows.push(
      makePaymentTransaction({
        status: 'authorized',
        authorizedAt: new Date('2026-05-02T10:00:00.000Z'),
      }),
    );
    ordersRepo.rows.push(makeOrder());

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_pay_settled_1',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toEqual([
      {
        id: PAYMENT_TX_ID,
        status: 'settled',
        patch: { settledAt: WEBHOOK_OCCURRED_AT },
      },
    ]);
  });

  it('also accepts a settle that arrives without an intermediate authorize', async () => {
    const { service, txRepo, ordersRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'initiated' }));
    ordersRepo.rows.push(makeOrder());

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_pay_settled_2',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toEqual([
      {
        id: PAYMENT_TX_ID,
        status: 'settled',
        patch: { settledAt: WEBHOOK_OCCURRED_AT },
      },
    ]);
  });

  it('is a no-op when the row is already settled (replay)', async () => {
    const { service, txRepo, ledgerRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'settled' }));

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_pay_settled_3',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toHaveLength(0);
    // Replay must short-circuit before any ledger write — otherwise a
    // repeated webhook would double-credit the dispensary.
    expect(ledgerRepo.recordTransactionCalls).toHaveLength(0);
  });

  it('refuses to re-settle a row that is already failed (terminal guard)', async () => {
    const { service, txRepo, ledgerRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'failed' }));

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_pay_settled_4',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toHaveLength(0);
    expect(ledgerRepo.recordTransactionCalls).toHaveLength(0);
  });

  it('refuses to settle a canceled row (terminal guard)', async () => {
    const { service, txRepo, ledgerRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'canceled' }));

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_pay_settled_5',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toHaveLength(0);
    expect(ledgerRepo.recordTransactionCalls).toHaveLength(0);
  });

  it('does nothing when no payment_transactions row matches', async () => {
    const { service, txRepo, ledgerRepo } = build();

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_pay_settled_6',
      objectId: 'pay_unknown_settle',
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toHaveLength(0);
    expect(ledgerRepo.recordTransactionCalls).toHaveLength(0);
  });
});

describe('PaymentMethodsService.settleAeropayPayment (checkout sync-settle alias)', () => {
  it('runs the same settlement as the webhook: status flip plus the settlement ledger', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));
    ordersRepo.rows.push(makeOrder());

    await service.settleAeropayPayment(AEROPAY_PAYMENT_ID, WEBHOOK_OCCURRED_AT);

    expect(txRepo.updateStatusCalls).toEqual([
      { id: PAYMENT_TX_ID, status: 'settled', patch: { settledAt: WEBHOOK_OCCURRED_AT } },
    ]);
    expect(ledgerRepo.recordTransactionCalls).toHaveLength(1);
  });

  it('is a no-op for an already-settled payment', async () => {
    const { service, txRepo, ledgerRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'settled' }));

    await service.settleAeropayPayment(AEROPAY_PAYMENT_ID, WEBHOOK_OCCURRED_AT);

    expect(txRepo.updateStatusCalls).toEqual([]);
    expect(ledgerRepo.recordTransactionCalls).toEqual([]);
  });
});

describe('PaymentMethodsService.applyWebhook — payment.settled distribution', () => {
  it('writes a balanced 8-leg ledger transaction for a fully-formed order', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));
    ordersRepo.rows.push(makeOrder({ status: 'delivered' }));

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_dist_1',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(ledgerRepo.recordTransactionCalls).toHaveLength(1);
    const entries = ledgerRepo.recordTransactionCalls[0] ?? [];
    expect(entries).toHaveLength(8);

    // Balance check is enforced by the fake's recordTransaction guard,
    // but assert it again here so a refactor that bypasses the guard
    // still fails this test loudly.
    const debits = entries.reduce((sum, e) => sum + (e.debitCents ?? 0), 0);
    const credits = entries.reduce((sum, e) => sum + (e.creditCents ?? 0), 0);
    expect(debits).toBe(2 * SAMPLE_ORDER_TOTAL_CENTS);
    expect(credits).toBe(2 * SAMPLE_ORDER_TOTAL_CENTS);

    // Settlement leg: clearing DR + customer CR for the order total.
    expect(entries[0]).toMatchObject({
      orderId: ORDER_ID,
      accountType: 'aeropay_clearing',
      accountRef: null,
      debitCents: SAMPLE_ORDER_TOTAL_CENTS,
      creditCents: 0,
      occurredAt: WEBHOOK_OCCURRED_AT,
    });
    expect(entries[1]).toMatchObject({
      orderId: ORDER_ID,
      accountType: 'customer',
      accountRef: USER_ID,
      debitCents: 0,
      creditCents: SAMPLE_ORDER_TOTAL_CENTS,
    });

    // Distribution funding DR re-debits the customer for the full total.
    expect(entries[2]).toMatchObject({
      accountType: 'customer',
      accountRef: USER_ID,
      debitCents: SAMPLE_ORDER_TOTAL_CENTS,
      creditCents: 0,
    });

    // Distribution credits — each party receives its computed share.
    expect(entries[3]).toMatchObject({
      accountType: 'dispensary',
      accountRef: DISPENSARY_ID,
      debitCents: 0,
      creditCents: SAMPLE_ORDER_DISPENSARY_SHARE_CENTS,
    });
    expect(entries[4]).toMatchObject({
      accountType: 'platform_revenue',
      accountRef: null,
      debitCents: 0,
      creditCents: SAMPLE_ORDER_PLATFORM_FEE_CENTS,
    });
    expect(entries[5]).toMatchObject({
      accountType: 'cannabis_tax',
      accountRef: null,
      debitCents: 0,
      creditCents: SAMPLE_ORDER_CANNABIS_TAX_CENTS,
    });
    expect(entries[6]).toMatchObject({
      accountType: 'sales_tax',
      accountRef: null,
      debitCents: 0,
      creditCents: SAMPLE_ORDER_SALES_TAX_CENTS,
    });
    expect(entries[7]).toMatchObject({
      accountType: 'driver',
      accountRef: DRIVER_ID,
      debitCents: 0,
      creditCents: SAMPLE_ORDER_DRIVER_PAYOUT_CENTS,
    });

    // Single-side invariant — every row has exactly one of debit/credit
    // greater than zero. Mirrors the `ledger_one_side_only` CHECK.
    for (const entry of entries) {
      const dr = entry.debitCents ?? 0;
      const cr = entry.creditCents ?? 0;
      expect((dr > 0 && cr === 0) || (cr > 0 && dr === 0)).toBe(true);
    }
  });

  it('subtracts platform fee and discount from the dispensary share', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    // Same order shape but with a $5 discount applied. dispensaryShare
    // becomes 10_000 - 1_500 - 500 = 8_000, total drops by 500.
    const discountedTotal = SAMPLE_ORDER_TOTAL_CENTS - 500;
    txRepo.rows.push(
      makePaymentTransaction({ status: 'authorized', amountCents: discountedTotal }),
    );
    ordersRepo.rows.push(
      makeOrder({
        discountCents: 500,
        totalCents: discountedTotal,
      }),
    );

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_dist_2',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    const entries = ledgerRepo.recordTransactionCalls[0] ?? [];
    const dispensaryLeg = entries.find((e) => e.accountType === 'dispensary');
    expect(dispensaryLeg?.creditCents).toBe(8_000);

    // Total ledger movement still balances at 2 * (discounted) total.
    const debits = entries.reduce((sum, e) => sum + (e.debitCents ?? 0), 0);
    expect(debits).toBe(2 * discountedTotal);
  });

  it('routes a dispensary-funded promo to the dispensary share, platform fee intact', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    const discountedTotal = SAMPLE_ORDER_TOTAL_CENTS - 500;
    txRepo.rows.push(
      makePaymentTransaction({ status: 'authorized', amountCents: discountedTotal }),
    );
    ordersRepo.rows.push(
      makeOrder({
        discountCents: 500,
        totalCents: discountedTotal,
        promoCodeId: PROMO_ID,
        discountFundedBy: 'dispensary',
      }),
    );

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_dist_disp_promo',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    const entries = ledgerRepo.recordTransactionCalls[0] ?? [];
    expect(entries.find((e) => e.accountType === 'dispensary')?.creditCents).toBe(8_000);
    // Platform still collects its full 15% fee — the store funded the promo.
    expect(entries.find((e) => e.accountType === 'platform_revenue')?.creditCents).toBe(
      SAMPLE_ORDER_PLATFORM_FEE_CENTS,
    );
    const debits = entries.reduce((sum, e) => sum + (e.debitCents ?? 0), 0);
    const credits = entries.reduce((sum, e) => sum + (e.creditCents ?? 0), 0);
    expect(debits).toBe(2 * discountedTotal);
    expect(credits).toBe(2 * discountedTotal);
  });

  it('routes a platform-funded promo to platform revenue, dispensary share whole', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    const discountedTotal = SAMPLE_ORDER_TOTAL_CENTS - 500;
    txRepo.rows.push(
      makePaymentTransaction({ status: 'authorized', amountCents: discountedTotal }),
    );
    ordersRepo.rows.push(
      makeOrder({
        discountCents: 500,
        totalCents: discountedTotal,
        promoCodeId: PROMO_ID,
        discountFundedBy: 'platform',
      }),
    );

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_dist_plat_promo',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    const entries = ledgerRepo.recordTransactionCalls[0] ?? [];
    // Dispensary is paid in full (10_000 - 1_500) — the platform ate the promo.
    expect(entries.find((e) => e.accountType === 'dispensary')?.creditCents).toBe(
      SAMPLE_ORDER_DISPENSARY_SHARE_CENTS,
    );
    // Platform revenue = fee (1_500) - platform-funded discount (500) = 1_000.
    const platformLeg = entries.find((e) => e.accountType === 'platform_revenue');
    expect(platformLeg?.creditCents).toBe(1_000);
    expect(platformLeg?.debitCents).toBe(0);
    const debits = entries.reduce((sum, e) => sum + (e.debitCents ?? 0), 0);
    const credits = entries.reduce((sum, e) => sum + (e.creditCents ?? 0), 0);
    expect(debits).toBe(2 * discountedTotal);
    expect(credits).toBe(2 * discountedTotal);
  });

  it('emits a platform_revenue DEBIT when a platform-funded promo exceeds the fee', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    // $20 off on a $100 subtotal: platform fee is only $15, so platform
    // revenue goes to -$5 — the platform subsidizes the difference.
    const discount = 2_000;
    const discountedTotal = SAMPLE_ORDER_TOTAL_CENTS - discount;
    txRepo.rows.push(
      makePaymentTransaction({ status: 'authorized', amountCents: discountedTotal }),
    );
    ordersRepo.rows.push(
      makeOrder({
        discountCents: discount,
        totalCents: discountedTotal,
        promoCodeId: PROMO_ID,
        discountFundedBy: 'platform',
      }),
    );

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_dist_plat_subsidy',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    const entries = ledgerRepo.recordTransactionCalls[0] ?? [];
    // Dispensary still whole; platform_revenue is a DEBIT of the 500 shortfall.
    expect(entries.find((e) => e.accountType === 'dispensary')?.creditCents).toBe(
      SAMPLE_ORDER_DISPENSARY_SHARE_CENTS,
    );
    const platformLeg = entries.find((e) => e.accountType === 'platform_revenue');
    expect(platformLeg?.debitCents).toBe(500);
    expect(platformLeg?.creditCents).toBe(0);
    // The debit grows the DR side by exactly the shortfall and the books
    // still balance.
    const debits = entries.reduce((sum, e) => sum + (e.debitCents ?? 0), 0);
    const credits = entries.reduce((sum, e) => sum + (e.creditCents ?? 0), 0);
    expect(debits).toBe(credits);
    expect(debits).toBe(2 * discountedTotal + 500);
    // Single-side invariant holds on every leg including the debit.
    for (const entry of entries) {
      const dr = entry.debitCents ?? 0;
      const cr = entry.creditCents ?? 0;
      expect((dr > 0 && cr === 0) || (cr > 0 && dr === 0)).toBe(true);
    }
  });

  it.each(['delivered', 'disputed'] as const)(
    'credits driver with delivery_fee + tip and uses driverId as accountRef once the order is %s',
    async (status) => {
      const { service, txRepo, ordersRepo, ledgerRepo } = build();
      txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));
      ordersRepo.rows.push(makeOrder({ status }));

      await service.applyWebhook({
        type: 'payment.settled',
        eventId: `evt_dist_3_${status}`,
        objectId: AEROPAY_PAYMENT_ID,
        occurredAt: WEBHOOK_OCCURRED_AT,
        raw: {},
      });

      const driverLeg = (ledgerRepo.recordTransactionCalls[0] ?? []).find(
        (e) => e.accountType === 'driver',
      );
      expect(driverLeg?.creditCents).toBe(
        SAMPLE_ORDER_DELIVERY_FEE_CENTS + SAMPLE_ORDER_DRIVER_TIP_CENTS,
      );
      expect(driverLeg?.accountRef).toBe(DRIVER_ID);
      expect(driverLeg?.description).toBe('Order DD-ABC123 driver payout');
    },
  );

  it('holds the driver credit (accountRef=null) while an assigned driver has not delivered yet', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));
    ordersRepo.rows.push(makeOrder({ status: 'en_route_dropoff', driverId: DRIVER_ID }));

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_dist_3',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    const driverLeg = (ledgerRepo.recordTransactionCalls[0] ?? []).find(
      (e) => e.accountType === 'driver',
    );
    expect(driverLeg).toBeDefined();
    expect(driverLeg?.creditCents).toBe(
      SAMPLE_ORDER_DELIVERY_FEE_CENTS + SAMPLE_ORDER_DRIVER_TIP_CENTS,
    );
    expect(driverLeg?.accountRef).toBeNull();
    expect(driverLeg?.description).toBe('Order DD-ABC123 driver payout (held until delivery)');
  });

  it('parks the driver credit with accountRef=null when the order has no driver assigned', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));
    ordersRepo.rows.push(makeOrder({ driverId: null }));

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_dist_4',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    const driverLeg = (ledgerRepo.recordTransactionCalls[0] ?? []).find(
      (e) => e.accountType === 'driver',
    );
    expect(driverLeg).toBeDefined();
    expect(driverLeg?.accountRef).toBeNull();
    expect(driverLeg?.creditCents).toBe(
      SAMPLE_ORDER_DELIVERY_FEE_CENTS + SAMPLE_ORDER_DRIVER_TIP_CENTS,
    );
  });

  it('omits zero-amount conditional legs to satisfy the ledger_one_side_only CHECK', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    // Order shape: non-cannabis lines (so cannabis_tax=0), no tip,
    // no discount. Cannabis/tip legs should be absent from the ledger;
    // the remaining legs must still balance against the new total.
    //   subtotal=10_000  cannabis_tax=0  sales_tax=687  delivery=500
    //   tip=0  discount=0  total=11_187
    //   platform=1_500  dispensary=8_500  driver_payout=500
    const total = 10_000 + 0 + 687 + 500 + 0 - 0;
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized', amountCents: total }));
    ordersRepo.rows.push(
      makeOrder({
        cannabisTaxCents: 0,
        salesTaxCents: 687,
        driverTipCents: 0,
        totalCents: total,
      }),
    );

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_dist_5',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    const entries = ledgerRepo.recordTransactionCalls[0] ?? [];
    // 8 - 1 (no cannabis tax) = 7 legs.
    expect(entries).toHaveLength(7);
    expect(entries.find((e) => e.accountType === 'cannabis_tax')).toBeUndefined();

    // Driver still credited the delivery fee even though tip is 0.
    const driverLeg = entries.find((e) => e.accountType === 'driver');
    expect(driverLeg?.creditCents).toBe(500);

    const debits = entries.reduce((sum, e) => sum + (e.debitCents ?? 0), 0);
    const credits = entries.reduce((sum, e) => sum + (e.creditCents ?? 0), 0);
    expect(debits).toBe(2 * total);
    expect(credits).toBe(2 * total);

    // Every persisted leg has exactly one side non-zero.
    for (const entry of entries) {
      const dr = entry.debitCents ?? 0;
      const cr = entry.creditCents ?? 0;
      expect((dr > 0 && cr === 0) || (cr > 0 && dr === 0)).toBe(true);
    }
  });

  it('throws RepositoryError when the order is missing for a settling payment', async () => {
    const { service, txRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));
    // No order seeded — orders.findById returns null.

    await expect(
      service.applyWebhook({
        type: 'payment.settled',
        eventId: 'evt_dist_6',
        objectId: AEROPAY_PAYMENT_ID,
        occurredAt: WEBHOOK_OCCURRED_AT,
        raw: {},
      }),
    ).rejects.toBeInstanceOf(RepositoryError);
  });

  it('settles to clearing only and flags review when the order total drifts (no throw, H-13)', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized', amountCents: 12_000 }));
    ordersRepo.rows.push(makeOrder()); // totalCents = 12_556

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_dist_7',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.rows[0]?.status).toBe('settled');
    const legs = ledgerRepo.recordTransactionCalls[0] ?? [];
    expect(legs.map((l) => l.accountType)).toEqual(['aeropay_clearing', 'customer']);
    expect(legs[0]?.debitCents).toBe(12_000);
    expect(txRepo.flagCalls).toEqual([{ id: PAYMENT_TX_ID, reason: 'settlement_amount_mismatch' }]);
  });

  it.each([
    'canceled',
    'rejected',
    'payment_failed',
    'dispatch_failed',
    'returned_to_store',
  ] as const)('skips distribution when the order already ended %s (H-10)', async (status) => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));
    ordersRepo.rows.push(makeOrder({ status }));

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: `evt_failed_${status}`,
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.rows[0]?.status).toBe('settled');
    const legs = ledgerRepo.recordTransactionCalls[0] ?? [];
    expect(legs.map((l) => l.accountType)).toEqual(['aeropay_clearing', 'customer']);
    expect(txRepo.flagCalls).toHaveLength(0);
  });

  it('does nothing when a concurrent delivery settled the row while waiting for the lock', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));
    ordersRepo.rows.push(makeOrder());
    txRepo.statusOnLock = 'settled';

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_dist_race',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.lockCalls).toEqual([PAYMENT_TX_ID]);
    expect(ledgerRepo.recordTransactionCalls).toHaveLength(0);
  });

  it('throws RepositoryError when the settle UPDATE finds the row gone mid-transaction', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));
    ordersRepo.rows.push(makeOrder());
    // The pre-tx read found the row, but a concurrent delete lands before the
    // in-tx status flip, so updateStatus returns null. The throw must roll the
    // transaction back before any ledger row is written.
    txRepo.updateStatus = (): Promise<PaymentTransaction | null> => Promise.resolve(null);

    await expect(
      service.applyWebhook({
        type: 'payment.settled',
        eventId: 'evt_dist_vanish',
        objectId: AEROPAY_PAYMENT_ID,
        occurredAt: WEBHOOK_OCCURRED_AT,
        raw: {},
      }),
    ).rejects.toBeInstanceOf(RepositoryError);
    expect(ledgerRepo.recordTransactionCalls).toHaveLength(0);
  });

  it('clamps a legacy over-sized dispensary promo instead of throwing (H-13)', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    // subtotal=10_000, platform=1_500, discount=9_000 → dispensaryShare would be -500
    const total = 10_000 + 1_000 + 756 + 500 + 300 - 9_000;
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized', amountCents: total }));
    ordersRepo.rows.push(makeOrder({ discountCents: 9_000, totalCents: total }));

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_dist_8',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    const legs = ledgerRepo.recordTransactionCalls[0] ?? [];
    // No dispensary credit; the platform absorbs the 500 shortfall (1500 - 500).
    expect(legs.find((l) => l.accountType === 'dispensary')).toBeUndefined();
    expect(legs.find((l) => l.accountType === 'platform_revenue')?.creditCents).toBe(1_000);
    // The driver still gets paid.
    expect(legs.find((l) => l.accountType === 'driver')?.creditCents).toBe(800);
  });
});

describe('PaymentMethodsService.applyWebhook — payment.failed', () => {
  it('marks the payment failed and transitions the parent order to payment_failed', async () => {
    const { service, txRepo, orderTransitions } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));

    await service.applyWebhook({
      type: 'payment.failed',
      eventId: 'evt_pay_failed_1',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {
        data: {
          object: {
            failure_code: 'insufficient_funds',
            failure_reason: 'The bank account has insufficient funds.',
          },
        },
      },
    });

    expect(txRepo.updateStatusCalls).toEqual([
      {
        id: PAYMENT_TX_ID,
        status: 'failed',
        patch: {
          failedAt: WEBHOOK_OCCURRED_AT,
          failureCode: 'insufficient_funds',
          failureReason: 'The bank account has insufficient funds.',
        },
      },
    ]);
    // Routed through the single chokepoint as a system actor — this is what
    // fires the post-commit OrderTransitionedEvent (notifications + realtime).
    expect(orderTransitions.calls).toEqual([
      {
        orderId: ORDER_ID,
        event: 'PAYMENT_FAILED',
        actor: { role: 'system' },
        payload: {
          paymentTransactionId: PAYMENT_TX_ID,
          aeropayPaymentId: AEROPAY_PAYMENT_ID,
          failureCode: 'insufficient_funds',
          failureReason: 'The bank account has insufficient funds.',
        },
      },
    ]);
  });

  it('records null failure details when the envelope omits them', async () => {
    const { service, txRepo, orderTransitions } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'initiated' }));

    await service.applyWebhook({
      type: 'payment.failed',
      eventId: 'evt_pay_failed_2',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls[0]?.patch).toEqual({
      failedAt: WEBHOOK_OCCURRED_AT,
      failureCode: null,
      failureReason: null,
    });
    expect(orderTransitions.calls[0]?.payload).toEqual({
      paymentTransactionId: PAYMENT_TX_ID,
      aeropayPaymentId: AEROPAY_PAYMENT_ID,
      failureCode: null,
      failureReason: null,
    });
  });

  it('drops non-string failure_code / failure_reason values (raw is unknown)', async () => {
    const { service, txRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'initiated' }));

    await service.applyWebhook({
      type: 'payment.failed',
      eventId: 'evt_pay_failed_3',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {
        data: {
          object: {
            failure_code: 42,
            failure_reason: ['nope'],
          },
        },
      },
    });

    expect(txRepo.updateStatusCalls[0]?.patch.failureCode).toBeNull();
    expect(txRepo.updateStatusCalls[0]?.patch.failureReason).toBeNull();
  });

  it('records null failure details when data.object is present but not an object', async () => {
    const { service, txRepo, orderTransitions } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'initiated' }));

    // `data` is an object but `data.object` is null — the parser must short
    // out to null/null rather than reading properties off a non-object.
    await service.applyWebhook({
      type: 'payment.failed',
      eventId: 'evt_pay_failed_obj_null',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: { data: { object: null } },
    });

    expect(txRepo.updateStatusCalls[0]?.patch).toEqual({
      failedAt: WEBHOOK_OCCURRED_AT,
      failureCode: null,
      failureReason: null,
    });
    expect(orderTransitions.calls[0]?.payload).toMatchObject({
      failureCode: null,
      failureReason: null,
    });
  });

  it('flags a failure on a partially refunded payment for review (ACH return after settle)', async () => {
    const { service, txRepo, orderTransitions } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'partially_refunded' }));

    await service.applyWebhook({
      type: 'payment.failed',
      eventId: 'evt_pay_failed_partial',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toHaveLength(0);
    expect(orderTransitions.calls).toHaveLength(0);
    expect(txRepo.flagCalls).toEqual([
      { id: PAYMENT_TX_ID, reason: 'payment_failed_after_settle' },
    ]);
  });

  it('does not regress a row that already settled; flags it for review instead (M-9)', async () => {
    const { service, txRepo, orderTransitions } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'settled' }));

    await service.applyWebhook({
      type: 'payment.failed',
      eventId: 'evt_pay_failed_4',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toHaveLength(0);
    expect(orderTransitions.calls).toHaveLength(0);
    expect(txRepo.flagCalls).toEqual([
      { id: PAYMENT_TX_ID, reason: 'payment_failed_after_settle' },
    ]);
  });

  it('re-attempts PAYMENT_FAILED on redelivery when the first transition threw (H-11)', async () => {
    const { service, txRepo, ordersRepo, orderTransitions } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));
    ordersRepo.rows.push(makeOrder({ status: 'placed' }));
    const delivery = {
      type: 'payment.failed' as const,
      eventId: 'evt_pay_failed_retry',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: { data: { object: { failure_code: 'insufficient_funds' } } },
    };

    // First delivery: the payment row commits `failed`, then the transition
    // hits a DB blip. The webhook 5xxs so Aeropay redelivers.
    orderTransitions.nextError = new RepositoryError('lock timeout');
    await expect(service.applyWebhook(delivery)).rejects.toBeInstanceOf(RepositoryError);
    expect(txRepo.rows[0]?.status).toBe('failed');
    expect(ordersRepo.rows[0]?.status).toBe('placed');

    // Redelivery: the row is already failed, but the order is still placed,
    // so the handler finishes the job instead of dropping the event.
    orderTransitions.nextError = null;
    await service.applyWebhook(delivery);
    expect(orderTransitions.calls).toHaveLength(2);
    expect(orderTransitions.calls[1]).toMatchObject({
      orderId: ORDER_ID,
      event: 'PAYMENT_FAILED',
      payload: { failureCode: 'insufficient_funds' },
    });
    // The payment row is not written a second time.
    expect(txRepo.updateStatusCalls).toHaveLength(1);
    const order = ordersRepo.rows[0];
    if (order !== undefined) order.status = 'payment_failed';

    // A third delivery after success is a no-op.
    await service.applyWebhook(delivery);
    expect(orderTransitions.calls).toHaveLength(2);
    expect(txRepo.flagCalls).toHaveLength(0);
  });

  it('flags a redelivered failure whose order moved past placed without a review flag', async () => {
    const { service, txRepo, ordersRepo, orderTransitions } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'failed' }));
    ordersRepo.rows.push(makeOrder({ status: 'accepted' }));

    await service.applyWebhook({
      type: 'payment.failed',
      eventId: 'evt_pay_failed_accepted_replay',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(orderTransitions.calls).toHaveLength(0);
    expect(txRepo.flagCalls).toEqual([
      { id: PAYMENT_TX_ID, reason: 'payment_failed_after_accept' },
    ]);
  });

  it('does not re-flag a redelivered failure that is already flagged', async () => {
    const { service, txRepo, ordersRepo, orderTransitions } = build();
    txRepo.rows.push(
      makePaymentTransaction({ status: 'failed', reviewRequiredAt: WEBHOOK_OCCURRED_AT }),
    );
    ordersRepo.rows.push(makeOrder({ status: 'accepted' }));

    await service.applyWebhook({
      type: 'payment.failed',
      eventId: 'evt_pay_failed_flagged_replay',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(orderTransitions.calls).toHaveLength(0);
    expect(txRepo.flagCalls).toHaveLength(0);
  });

  it('does nothing for a row that is already failed when the order is gone (replay)', async () => {
    const { service, txRepo, orderTransitions } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'failed' }));

    await service.applyWebhook({
      type: 'payment.failed',
      eventId: 'evt_pay_failed_5',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toHaveLength(0);
    expect(orderTransitions.calls).toHaveLength(0);
  });

  it('does nothing for a canceled row (terminal guard)', async () => {
    const { service, txRepo, orderTransitions } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'canceled' }));

    await service.applyWebhook({
      type: 'payment.failed',
      eventId: 'evt_pay_failed_6',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toHaveLength(0);
    expect(orderTransitions.calls).toHaveLength(0);
  });

  it('does nothing when no payment_transactions row matches', async () => {
    const { service, txRepo, orderTransitions } = build();

    await service.applyWebhook({
      type: 'payment.failed',
      eventId: 'evt_pay_failed_7',
      objectId: 'pay_unknown_failed',
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toHaveLength(0);
    expect(orderTransitions.calls).toHaveLength(0);
  });

  it('flags the payment for review when it fails after the vendor accepted (M-9)', async () => {
    const { service, txRepo, ordersRepo, orderTransitions } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));
    ordersRepo.rows.push(makeOrder({ status: 'accepted' }));
    orderTransitions.nextError = OrderError.invalidTransition('accepted', 'PAYMENT_FAILED');

    // The webhook must still resolve — the payment row is durably marked
    // failed and the refund/dispute flow owns reconciliation from here.
    await expect(
      service.applyWebhook({
        type: 'payment.failed',
        eventId: 'evt_pay_failed_8',
        objectId: AEROPAY_PAYMENT_ID,
        occurredAt: WEBHOOK_OCCURRED_AT,
        raw: {},
      }),
    ).resolves.toBeUndefined();

    expect(txRepo.updateStatusCalls).toHaveLength(1);
    expect(txRepo.updateStatusCalls[0]?.status).toBe('failed');
    expect(orderTransitions.calls).toHaveLength(1);
    expect(txRepo.flagCalls).toEqual([
      { id: PAYMENT_TX_ID, reason: 'payment_failed_after_accept' },
    ]);
  });

  it('does not flag a late failure for an order that already ended canceled', async () => {
    const { service, txRepo, ordersRepo, orderTransitions } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));
    ordersRepo.rows.push(makeOrder({ status: 'canceled' }));
    orderTransitions.nextError = OrderError.terminalState('canceled', 'PAYMENT_FAILED');

    await service.applyWebhook({
      type: 'payment.failed',
      eventId: 'evt_pay_failed_canceled',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.rows[0]?.status).toBe('failed');
    expect(txRepo.flagCalls).toHaveLength(0);
  });

  it('flags a failure that lands after delivery (ACH return on a delivered order)', async () => {
    const { service, txRepo, ordersRepo, orderTransitions } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));
    ordersRepo.rows.push(makeOrder({ status: 'delivered' }));
    orderTransitions.nextError = OrderError.terminalState('delivered', 'PAYMENT_FAILED');

    await expect(
      service.applyWebhook({
        type: 'payment.failed',
        eventId: 'evt_pay_failed_9',
        objectId: AEROPAY_PAYMENT_ID,
        occurredAt: WEBHOOK_OCCURRED_AT,
        raw: {},
      }),
    ).resolves.toBeUndefined();

    expect(txRepo.updateStatusCalls[0]?.status).toBe('failed');
    expect(orderTransitions.calls).toHaveLength(1);
    expect(txRepo.flagCalls).toHaveLength(1);
  });

  it('rethrows an unexpected OrderError so the webhook 5xxs and retries', async () => {
    const { service, txRepo, orderTransitions } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));
    orderTransitions.nextError = OrderError.actorForbidden('system actor rejected');

    await expect(
      service.applyWebhook({
        type: 'payment.failed',
        eventId: 'evt_pay_failed_10',
        objectId: AEROPAY_PAYMENT_ID,
        occurredAt: WEBHOOK_OCCURRED_AT,
        raw: {},
      }),
    ).rejects.toBeInstanceOf(OrderError);

    // The payment row was still flipped before the transition was attempted.
    expect(txRepo.updateStatusCalls[0]?.status).toBe('failed');
  });
});

describe('PaymentMethodsService.applyWebhook — payment.canceled', () => {
  it('flips an initiated payment row to canceled and stamps canceledAt', async () => {
    const { service, txRepo, orderTransitions } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'initiated' }));

    await service.applyWebhook({
      type: 'payment.canceled',
      eventId: 'evt_pay_canceled_1',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toEqual([
      {
        id: PAYMENT_TX_ID,
        status: 'canceled',
        patch: { canceledAt: WEBHOOK_OCCURRED_AT },
      },
    ]);
    // The order intentionally stays in `placed`; the cancellation must
    // run through the explicit cancel flow with its own auditing.
    expect(orderTransitions.calls).toHaveLength(0);
  });

  it('also cancels an authorized row (Aeropay can cancel pre-settle)', async () => {
    const { service, txRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));

    await service.applyWebhook({
      type: 'payment.canceled',
      eventId: 'evt_pay_canceled_2',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls[0]?.status).toBe('canceled');
  });

  it('is a no-op when the row is already canceled (replay)', async () => {
    const { service, txRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'canceled' }));

    await service.applyWebhook({
      type: 'payment.canceled',
      eventId: 'evt_pay_canceled_3',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toHaveLength(0);
  });

  it('refuses to cancel a settled row (terminal guard)', async () => {
    const { service, txRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'settled' }));

    await service.applyWebhook({
      type: 'payment.canceled',
      eventId: 'evt_pay_canceled_4',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toHaveLength(0);
  });

  it('refuses to cancel a failed row (terminal guard)', async () => {
    const { service, txRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'failed' }));

    await service.applyWebhook({
      type: 'payment.canceled',
      eventId: 'evt_pay_canceled_5',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toHaveLength(0);
  });

  it('does nothing when no payment_transactions row matches', async () => {
    const { service, txRepo } = build();

    await service.applyWebhook({
      type: 'payment.canceled',
      eventId: 'evt_pay_canceled_6',
      objectId: 'pay_unknown_canceled',
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });

    expect(txRepo.updateStatusCalls).toHaveLength(0);
  });
});

describe('PaymentMethodsService.applyWebhook — payment.refunded', () => {
  const REFUNDED_EVENT = {
    type: 'payment.refunded' as const,
    eventId: 'evt_pay_refunded_1',
    objectId: AEROPAY_PAYMENT_ID,
    occurredAt: WEBHOOK_OCCURRED_AT,
    raw: {},
  };

  /** Settle the sample order through the real settlement path, then reset the call logs. */
  async function settled(): Promise<ReturnType<typeof build>> {
    const rig = build();
    rig.ordersRepo.rows.push(makeOrder({ status: 'delivered' }));
    rig.txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));
    await rig.service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_settle_seed',
      objectId: AEROPAY_PAYMENT_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: {},
    });
    rig.ledgerRepo.recordTransactionCalls.length = 0;
    rig.txRepo.updateStatusCalls.length = 0;
    return rig;
  }

  function sumBy(
    entries: readonly (Omit<NewLedgerEntry, 'id'> & { readonly id?: string })[],
    accountType: string,
  ): number {
    return entries
      .filter((e) => e.accountType === accountType)
      .reduce((s, e) => s + (e.debitCents ?? 0) - (e.creditCents ?? 0), 0);
  }

  it('is a confirmation no-op when the payment is already fully refunded', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    ordersRepo.rows.push(makeOrder());
    txRepo.rows.push(makePaymentTransaction({ status: 'refunded' }));

    await service.applyWebhook(REFUNDED_EVENT);

    expect(txRepo.updateStatusCalls).toHaveLength(0);
    expect(ledgerRepo.recordTransactionCalls).toHaveLength(0);
  });

  it('reverses an external/chargeback refund proportionally across the parties (M-8)', async () => {
    const { service, txRepo, ledgerRepo } = await settled();

    await service.applyWebhook(REFUNDED_EVENT);

    expect(ledgerRepo.recordTransactionCalls).toHaveLength(1);
    const entries = ledgerRepo.recordTransactionCalls[0] ?? [];
    // Taxes, platform fee and tip come back from the parties that received
    // them; the dispensary reserve covers its share plus the delivery fee.
    expect(sumBy(entries, 'cannabis_tax')).toBe(SAMPLE_ORDER_CANNABIS_TAX_CENTS);
    expect(sumBy(entries, 'sales_tax')).toBe(SAMPLE_ORDER_SALES_TAX_CENTS);
    expect(sumBy(entries, 'platform_revenue')).toBe(SAMPLE_ORDER_PLATFORM_FEE_CENTS);
    expect(sumBy(entries, 'driver')).toBe(SAMPLE_ORDER_DRIVER_TIP_CENTS);
    expect(sumBy(entries, 'refund_reserve')).toBe(
      SAMPLE_ORDER_DISPENSARY_SHARE_CENTS + SAMPLE_ORDER_DELIVERY_FEE_CENTS,
    );
    expect(sumBy(entries, 'customer')).toBe(-SAMPLE_ORDER_TOTAL_CENTS);
    // No local refund row backs a chargeback reversal.
    expect(entries.every((e) => e.refundId === null)).toBe(true);
    const debit = entries.reduce((s, e) => s + (e.debitCents ?? 0), 0);
    const credit = entries.reduce((s, e) => s + (e.creditCents ?? 0), 0);
    expect(debit).toBe(credit);
    expect(txRepo.updateStatusCalls).toEqual([
      { id: PAYMENT_TX_ID, status: 'refunded', patch: {} },
    ]);
  });

  it('reverses only the unreversed remainder when a partial internal refund preceded it', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = await settled();
    const order = ordersRepo.rows[0];
    if (order === undefined) throw new Error('order not seeded');
    // Seed a prior internal partial refund of 4_000¢ with the real leg builder.
    await ledgerRepo.recordTransaction(
      buildRefundLedgerEntries({
        order,
        orderLedger: ledgerRepo.rows,
        refundId: '01935f3d-0000-7000-8000-0000000000f9',
        amountCents: 4_000,
        priorRefundedCents: 0,
        occurredAt: WEBHOOK_OCCURRED_AT,
        label: 'refund',
      }),
    );
    const row = txRepo.rows[0];
    if (row !== undefined) row.status = 'partially_refunded';
    ledgerRepo.recordTransactionCalls.length = 0;

    await service.applyWebhook(REFUNDED_EVENT);

    const entries = ledgerRepo.recordTransactionCalls[0] ?? [];
    expect(sumBy(entries, 'customer')).toBe(-(SAMPLE_ORDER_TOTAL_CENTS - 4_000));
    // Across both refunds every leg is reversed exactly once.
    expect(sumBy(ledgerRepo.rows, 'cannabis_tax')).toBe(0);
    expect(sumBy(ledgerRepo.rows, 'driver')).toBe(
      -(SAMPLE_ORDER_DRIVER_PAYOUT_CENTS - SAMPLE_ORDER_DRIVER_TIP_CENTS),
    );
    expect(txRepo.updateStatusCalls).toEqual([
      { id: PAYMENT_TX_ID, status: 'refunded', patch: {} },
    ]);
  });

  it('leaves a pending local refund to finalize itself and keeps the row partially refunded', async () => {
    const { service, txRepo, ledgerRepo, refundsRepo } = await settled();
    refundsRepo.committed = 2_000; // one pending refund, nothing completed yet

    await service.applyWebhook(REFUNDED_EVENT);

    const entries = ledgerRepo.recordTransactionCalls[0] ?? [];
    expect(sumBy(entries, 'customer')).toBe(-(SAMPLE_ORDER_TOTAL_CENTS - 2_000));
    expect(txRepo.updateStatusCalls).toEqual([
      { id: PAYMENT_TX_ID, status: 'partially_refunded', patch: {} },
    ]);
  });

  it('only advances the status (no ledger write) when the ledger is already fully reversed', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = await settled();
    const order = ordersRepo.rows[0];
    if (order === undefined) throw new Error('order not seeded');
    await ledgerRepo.recordTransaction(
      buildRefundLedgerEntries({
        order,
        orderLedger: ledgerRepo.rows,
        refundId: null,
        amountCents: SAMPLE_ORDER_TOTAL_CENTS,
        priorRefundedCents: 0,
        occurredAt: WEBHOOK_OCCURRED_AT,
        label: 'refund',
      }),
    );
    const row = txRepo.rows[0];
    if (row !== undefined) row.status = 'partially_refunded';
    ledgerRepo.recordTransactionCalls.length = 0;

    await service.applyWebhook(REFUNDED_EVENT);

    expect(ledgerRepo.recordTransactionCalls).toHaveLength(0);
    expect(txRepo.updateStatusCalls).toEqual([
      { id: PAYMENT_TX_ID, status: 'refunded', patch: {} },
    ]);
  });

  it('ignores a refund event for a payment that never settled', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    ordersRepo.rows.push(makeOrder());
    txRepo.rows.push(makePaymentTransaction({ status: 'initiated' }));

    await service.applyWebhook(REFUNDED_EVENT);

    expect(txRepo.updateStatusCalls).toHaveLength(0);
    expect(ledgerRepo.recordTransactionCalls).toHaveLength(0);
  });

  it('throws when the payment row exists but its order does not (data integrity)', async () => {
    const { service, txRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'settled' }));

    await expect(service.applyWebhook(REFUNDED_EVENT)).rejects.toThrow(/order .* missing/);
  });

  it('is idempotent across redelivery — a second event does not double-reverse', async () => {
    const { service, txRepo, ledgerRepo } = await settled();

    await service.applyWebhook(REFUNDED_EVENT);
    await service.applyWebhook({ ...REFUNDED_EVENT, eventId: 'evt_pay_refunded_1_replay' });

    expect(ledgerRepo.recordTransactionCalls).toHaveLength(1);
    expect(txRepo.updateStatusCalls).toHaveLength(1);
  });

  it('throws RepositoryError (rolling the tx back) when the status advance fails under the lock', async () => {
    const { service, txRepo } = await settled();
    txRepo.updateStatus = (): Promise<PaymentTransaction | null> => Promise.resolve(null);

    await expect(service.applyWebhook(REFUNDED_EVENT)).rejects.toBeInstanceOf(RepositoryError);
  });
});

describe('PaymentMethodsService — late Aeropay events for an outcome-unknown checkout (M-4 review)', () => {
  const PENDING_REF = `pending:${PAYMENT_TX_ID}`;
  const LATE_ID = 'pay_late_123';

  function seedUnknownOutcome(status: AeropayPayment['status']): ReturnType<typeof build> & {
    readonly event: (type: AeropayWebhookOutcome['type']) => AeropayWebhookOutcome;
  } {
    const rig = build();
    rig.txRepo.rows.push(
      makePaymentTransaction({
        providerRef: PENDING_REF,
        status: 'failed',
        failureCode: 'CHARGE_OUTCOME_UNKNOWN',
        failedAt: new Date('2026-05-01T00:00:05.000Z'),
      }),
    );
    rig.ordersRepo.rows.push(makeOrder({ status: 'payment_failed' }));
    rig.aeropay.paymentsById.set(LATE_ID, {
      id: LATE_ID,
      status,
      amountCents: SAMPLE_ORDER_TOTAL_CENTS,
      bankAccountId: 'apm_abc123',
      customerRef: USER_ID,
      orderRef: ORDER_ID,
      createdAt: new Date('2026-05-01T00:00:01.000Z'),
    });
    const event = (type: AeropayWebhookOutcome['type']): AeropayWebhookOutcome =>
      ({
        type,
        eventId: `evt_${type}`,
        objectId: LATE_ID,
        occurredAt: WEBHOOK_OCCURRED_AT,
        raw: { data: { object: { id: LATE_ID, order_ref: ORDER_ID } } },
      }) as AeropayWebhookOutcome;
    return { ...rig, event };
  }

  it('does not drop a late payment.settled: it adopts the real id and refunds the payment', async () => {
    const { service, txRepo, aeropay, ledgerRepo, event } = seedUnknownOutcome('settled');

    await service.applyWebhook(event('payment.settled'));

    expect(txRepo.adoptCalls).toEqual([
      { id: PAYMENT_TX_ID, expectedRef: PENDING_REF, providerRef: LATE_ID },
    ]);
    expect(aeropay.refundCalls).toEqual([
      {
        paymentId: LATE_ID,
        amountCents: SAMPLE_ORDER_TOTAL_CENTS,
        reasonCode: 'checkout_outcome_unknown',
        idempotencyKey: `checkout-reversal:${PAYMENT_TX_ID}`,
      },
    ]);
    const row = txRepo.rows[0];
    expect(row?.providerRef).toBe(LATE_ID);
    expect(row?.status).toBe('refunded');
    // Never booked, so nothing to reverse in the ledger, and never settled
    // into the distribution ledger either.
    expect(ledgerRepo.recordTransactionCalls).toEqual([]);
  });

  it('cancels a late payment that is only authorized', async () => {
    const { service, txRepo, aeropay, event } = seedUnknownOutcome('authorized');

    await service.applyWebhook(event('payment.authorized'));

    expect(aeropay.cancelCalls).toEqual([LATE_ID]);
    expect(aeropay.refundCalls).toEqual([]);
    expect(txRepo.rows[0]?.status).toBe('canceled');
    expect(txRepo.rows[0]?.canceledAt).not.toBeNull();
  });

  it('refunds when Aeropay says the authorized payment has since settled', async () => {
    const { service, aeropay, txRepo, event } = seedUnknownOutcome('settled');

    await service.applyWebhook(event('payment.authorized'));

    expect(aeropay.cancelCalls).toEqual([]);
    expect(aeropay.refundCalls).toHaveLength(1);
    expect(txRepo.rows[0]?.status).toBe('refunded');
  });

  it('is idempotent: a replayed event after the reversal changes nothing', async () => {
    const { service, aeropay, event } = seedUnknownOutcome('settled');

    await service.applyWebhook(event('payment.settled'));
    await service.applyWebhook(event('payment.settled'));
    await service.applyWebhook(event('payment.refunded'));

    expect(aeropay.refundCalls).toHaveLength(1);
  });

  it('keeps the row reversible when the reversal call fails (the webhook retries)', async () => {
    const { service, aeropay, txRepo, event } = seedUnknownOutcome('settled');
    aeropay.nextReversalError = new Error('aeropay 503');

    await expect(service.applyWebhook(event('payment.settled'))).rejects.toThrow('aeropay 503');
    expect(txRepo.rows[0]?.status).toBe('failed');
    expect(txRepo.rows[0]?.providerRef).toBe(LATE_ID);

    // Retry finds the row by its adopted id and completes the refund.
    await service.applyWebhook(event('payment.settled'));
    expect(txRepo.rows[0]?.status).toBe('refunded');
    expect(aeropay.refundCalls).toHaveLength(2);
  });

  it('records a late payment.failed without reversing anything', async () => {
    const { service, aeropay, txRepo, event } = seedUnknownOutcome('failed');

    await service.applyWebhook(event('payment.failed'));

    expect(txRepo.rows[0]?.providerRef).toBe(LATE_ID);
    expect(txRepo.rows[0]?.status).toBe('failed');
    expect(aeropay.cancelCalls).toEqual([]);
    expect(aeropay.refundCalls).toEqual([]);
  });

  it('refuses to adopt a payment Aeropay attributes to a different order or amount', async () => {
    const { service, aeropay, txRepo, event } = seedUnknownOutcome('settled');
    const live = aeropay.paymentsById.get(LATE_ID);
    if (live === undefined) throw new TypeError('fixture');
    aeropay.paymentsById.set(LATE_ID, { ...live, amountCents: 1 });

    await service.applyWebhook(event('payment.settled'));

    expect(txRepo.adoptCalls).toEqual([]);
    expect(txRepo.rows[0]?.providerRef).toBe(PENDING_REF);
    expect(aeropay.refundCalls).toEqual([]);
  });

  it('ignores an unmatched event that carries no usable order_ref', async () => {
    const { service, aeropay, txRepo } = seedUnknownOutcome('settled');

    await service.applyWebhook({
      type: 'payment.settled',
      eventId: 'evt_x',
      objectId: LATE_ID,
      occurredAt: WEBHOOK_OCCURRED_AT,
      raw: { data: { object: { id: LATE_ID, order_ref: 'not-a-uuid' } } },
    });

    expect(aeropay.getPaymentCalls).toEqual([]);
    expect(txRepo.rows[0]?.providerRef).toBe(PENDING_REF);
  });

  it('reverseOutcomeUnknownCharge (checkout lost race) reverses by order id', async () => {
    const { service, aeropay, txRepo } = seedUnknownOutcome('authorized');

    await service.reverseOutcomeUnknownCharge(LATE_ID, ORDER_ID);

    expect(aeropay.cancelCalls).toEqual([LATE_ID]);
    expect(txRepo.rows[0]?.status).toBe('canceled');
  });

  it('reverseOutcomeUnknownCharge leaves a normal payment alone', async () => {
    const { service, aeropay, txRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));

    await service.reverseOutcomeUnknownCharge(AEROPAY_PAYMENT_ID, ORDER_ID);

    expect(aeropay.getPaymentCalls).toEqual([]);
    expect(txRepo.rows[0]?.status).toBe('authorized');
  });

  it('does not reverse when Aeropay reports a different order for an adopted id', async () => {
    const { service, aeropay, txRepo } = build();
    txRepo.rows.push(
      makePaymentTransaction({
        providerRef: LATE_ID,
        status: 'failed',
        failureCode: 'CHARGE_OUTCOME_UNKNOWN',
      }),
    );
    aeropay.paymentsById.set(LATE_ID, {
      id: LATE_ID,
      status: 'settled',
      amountCents: SAMPLE_ORDER_TOTAL_CENTS,
      bankAccountId: 'apm_abc123',
      customerRef: USER_ID,
      orderRef: '01935f3d-0000-7000-8000-0000000000ff',
      createdAt: new Date('2026-05-01T00:00:01.000Z'),
    });

    await service.reverseOutcomeUnknownCharge(LATE_ID, ORDER_ID);

    expect(aeropay.refundCalls).toEqual([]);
    expect(txRepo.rows[0]?.status).toBe('failed');
  });

  it('leaves the row failed when Aeropay already reports the late payment failed', async () => {
    const { service, aeropay, txRepo, event } = seedUnknownOutcome('failed');

    await service.applyWebhook(event('payment.authorized'));

    expect(aeropay.cancelCalls).toEqual([]);
    expect(aeropay.refundCalls).toEqual([]);
    expect(txRepo.rows[0]?.status).toBe('failed');
    expect(txRepo.rows[0]?.providerRef).toBe(LATE_ID);
  });

  it('follows a concurrent delivery that adopted the real id first', async () => {
    const { service, txRepo, aeropay, event } = seedUnknownOutcome('settled');
    txRepo.adoptProviderRef = (id: string): Promise<PaymentTransaction | null> => {
      // The other delivery won the compare-and-set on the pending ref.
      const row = txRepo.rows.find((r) => r.id === id);
      if (row !== undefined) row.providerRef = LATE_ID;
      return Promise.resolve(null);
    };

    await service.applyWebhook(event('payment.settled'));

    expect(txRepo.findByProviderRefCalls.at(-1)).toEqual({
      provider: 'aeropay',
      providerRef: LATE_ID,
    });
    // The adopted row is still an outcome-unknown failure, so it is reversed once.
    expect(aeropay.refundCalls).toHaveLength(1);
  });
});

describe('PaymentMethodsService — payment row vanishing under the lock', () => {
  it('throws RepositoryError when a settling row is gone once locked', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'authorized' }));
    ordersRepo.rows.push(makeOrder());
    txRepo.lockById = (): Promise<PaymentTransaction | null> => Promise.resolve(null);

    await expect(
      service.applyWebhook({
        type: 'payment.settled',
        eventId: 'evt_settle_vanished',
        objectId: AEROPAY_PAYMENT_ID,
        occurredAt: WEBHOOK_OCCURRED_AT,
        raw: {},
      }),
    ).rejects.toBeInstanceOf(RepositoryError);
    expect(ledgerRepo.recordTransactionCalls).toHaveLength(0);
  });

  it('throws RepositoryError when a refunded row is gone once locked', async () => {
    const { service, txRepo, ordersRepo, ledgerRepo } = build();
    txRepo.rows.push(makePaymentTransaction({ status: 'settled' }));
    ordersRepo.rows.push(makeOrder({ status: 'delivered' }));
    txRepo.lockById = (): Promise<PaymentTransaction | null> => Promise.resolve(null);

    await expect(
      service.applyWebhook({
        type: 'payment.refunded',
        eventId: 'evt_refund_vanished',
        objectId: AEROPAY_PAYMENT_ID,
        occurredAt: WEBHOOK_OCCURRED_AT,
        raw: {},
      }),
    ).rejects.toBeInstanceOf(RepositoryError);
    expect(ledgerRepo.recordTransactionCalls).toHaveLength(0);
  });
});
