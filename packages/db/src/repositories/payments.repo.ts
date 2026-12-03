import { ForbiddenError, InvariantError, RepositoryError } from '@dankdash/types';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  like,
  lt,
  or,
  sql,
  sum,
  type SQL,
} from 'drizzle-orm';
import { type AnyPgColumn } from 'drizzle-orm/pg-core';
import { blindIndex, openColumn, sealColumn } from '../column-protection.js';
import { DOCUMENT_HASH_CONTEXT } from '../document-hash.js';
import {
  FAILED_TERMINAL_ORDER_STATUSES,
  PAYMENT_STATUS_PREDECESSORS,
} from '../domain/payment-status.js';
import { ENCRYPTION_CONTEXT } from '../encryption.js';
import {
  type LedgerAccountType,
  type PaymentStatus,
  type PayoutRecipient,
  type PayoutStatus,
  type RefundStatus,
} from '../schema/enums.js';
import { orders } from '../schema/orders.js';
import {
  ledgerEntries,
  paymentMethods,
  paymentTransactions,
  payoutLedgerAllocations,
  payouts,
  refunds,
  type LedgerEntry,
  type NewLedgerEntry,
  type NewPaymentMethod,
  type NewPaymentTransaction,
  type NewPayout,
  type NewRefund,
  type PaymentMethod,
  type PaymentMethodDbInsert,
  type PaymentMethodDbRow,
  type PaymentTransaction,
  type Payout,
  type Refund,
} from '../schema/payments.js';
import { BaseRepository, newId } from './base.js';

/** Raw payout-recipient bank columns read by `recipientBankAccountRef`. */
interface RecipientBankRow extends Record<string, unknown> {
  readonly ref: string | null;
  readonly ref_enc: Uint8Array | null;
}

/**
 * A timestamp column truncated to the millisecond precision a JS `Date`
 * carries. Keyset cursors compare against a `Date` read back from the row; a
 * microsecond column (anything stamped by `now()`) would otherwise compare
 * greater than its own cursor and the page loop would never advance.
 */
function msTrunc(column: AnyPgColumn): SQL<Date> {
  return sql<Date>`date_trunc('milliseconds', ${column})`;
}

/**
 * Sealed-column mapping for payment methods (audit M-17). The Aeropay ref and
 * bank name are Restricted: they are written to `_enc` columns, the ref also
 * to an HMAC blind index for webhook lookups, and the legacy plaintext
 * columns are cleared on every write that touches them.
 */
function toPublicPaymentMethod(row: PaymentMethodDbRow): PaymentMethod {
  const {
    aeropayPaymentMethodRefEnc,
    aeropayPaymentMethodRefHash: _hash,
    bankNameEnc,
    ...rest
  } = row;
  void _hash;
  return {
    ...rest,
    aeropayPaymentMethodRef: openColumn(
      aeropayPaymentMethodRefEnc,
      rest.aeropayPaymentMethodRef,
      ENCRYPTION_CONTEXT.PAYMENT_METHOD_AEROPAY_REF,
    ),
    bankName: openColumn(bankNameEnc, rest.bankName, ENCRYPTION_CONTEXT.PAYMENT_METHOD_BANK_NAME),
  };
}

type SealedPaymentMethodColumns = Pick<
  PaymentMethodDbInsert,
  | 'aeropayPaymentMethodRef'
  | 'aeropayPaymentMethodRefEnc'
  | 'aeropayPaymentMethodRefHash'
  | 'bankName'
  | 'bankNameEnc'
>;

function sealPaymentMethodWrite<
  T extends {
    readonly aeropayPaymentMethodRef?: string | null | undefined;
    readonly bankName?: string | null | undefined;
  },
>(input: T): Omit<T, 'aeropayPaymentMethodRef' | 'bankName'> & SealedPaymentMethodColumns {
  const { aeropayPaymentMethodRef, bankName, ...rest } = input;
  const sealed: SealedPaymentMethodColumns = {};
  if (aeropayPaymentMethodRef !== undefined) {
    sealed.aeropayPaymentMethodRef = null;
    sealed.aeropayPaymentMethodRefEnc =
      sealColumn(aeropayPaymentMethodRef, ENCRYPTION_CONTEXT.PAYMENT_METHOD_AEROPAY_REF) ?? null;
    sealed.aeropayPaymentMethodRefHash =
      aeropayPaymentMethodRef === null
        ? null
        : blindIndex(aeropayPaymentMethodRef, DOCUMENT_HASH_CONTEXT.PAYMENT_METHOD_AEROPAY_REF);
  }
  if (bankName !== undefined) {
    sealed.bankName = null;
    sealed.bankNameEnc = sealColumn(bankName, ENCRYPTION_CONTEXT.PAYMENT_METHOD_BANK_NAME) ?? null;
  }
  return { ...rest, ...sealed };
}

export class PaymentMethodsRepository extends BaseRepository {
  async findById(id: string): Promise<PaymentMethod | null> {
    const [row] = await this.db
      .select()
      .from(paymentMethods)
      .where(eq(paymentMethods.id, id))
      .limit(1);
    return row === undefined ? null : toPublicPaymentMethod(row);
  }

  async listForUser(userId: string): Promise<readonly PaymentMethod[]> {
    const rows = await this.db
      .select()
      .from(paymentMethods)
      .where(and(eq(paymentMethods.userId, userId), isNull(paymentMethods.deletedAt)))
      .orderBy(desc(paymentMethods.isDefault), desc(paymentMethods.createdAt));
    return rows.map(toPublicPaymentMethod);
  }

  /**
   * Every payment method a user has ever had, including soft-deleted rows —
   * the data-export surface (`GET /v1/me/export`).
   */
  async listAllForUser(userId: string): Promise<readonly PaymentMethod[]> {
    const rows = await this.db
      .select()
      .from(paymentMethods)
      .where(eq(paymentMethods.userId, userId))
      .orderBy(desc(paymentMethods.createdAt));
    return rows.map(toPublicPaymentMethod);
  }

  async findDefaultForUser(userId: string): Promise<PaymentMethod | null> {
    const [row] = await this.db
      .select()
      .from(paymentMethods)
      .where(
        and(
          eq(paymentMethods.userId, userId),
          eq(paymentMethods.isDefault, true),
          isNull(paymentMethods.deletedAt),
        ),
      )
      .limit(1);
    return row === undefined ? null : toPublicPaymentMethod(row);
  }

  /**
   * Locate a payment method by its Aeropay-issued bank account ref. Used by
   * the webhook handler to upsert the row when `bank_account.linked` /
   * `bank_account.failed` arrive after the link-session redirect — the row
   * may already exist if a prior delivery created it.
   *
   * Returns deleted rows too so a re-link of a soft-deleted bank account
   * is detected and surfaces as a domain conflict instead of silently
   * creating a duplicate row.
   *
   * The ref is sealed, so the lookup goes through the HMAC blind index; the
   * legacy plaintext column is also matched for rows the backfill has not
   * reached. The blind index normalises case, so candidates are confirmed by
   * exact comparison of the decrypted ref.
   */
  async findByAeropayRef(aeropayRef: string): Promise<PaymentMethod | null> {
    const hash = blindIndex(aeropayRef, DOCUMENT_HASH_CONTEXT.PAYMENT_METHOD_AEROPAY_REF);
    const rows = await this.db
      .select()
      .from(paymentMethods)
      .where(
        or(
          eq(paymentMethods.aeropayPaymentMethodRefHash, hash),
          eq(paymentMethods.aeropayPaymentMethodRef, aeropayRef),
        ),
      )
      .orderBy(desc(paymentMethods.createdAt));
    for (const row of rows) {
      const method = toPublicPaymentMethod(row);
      if (method.aeropayPaymentMethodRef === aeropayRef) return method;
    }
    return null;
  }

  async create(
    input: Omit<NewPaymentMethod, 'id'> & { readonly id?: string },
  ): Promise<PaymentMethod> {
    const [row] = await this.db
      .insert(paymentMethods)
      .values({ ...sealPaymentMethodWrite(input), id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('payment_methods insert returned no row');
    return toPublicPaymentMethod(row);
  }

  async setDefault(userId: string, paymentMethodId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(paymentMethods)
        .set({ isDefault: false, updatedAt: new Date() })
        .where(and(eq(paymentMethods.userId, userId), eq(paymentMethods.isDefault, true)));
      await tx
        .update(paymentMethods)
        .set({ isDefault: true, updatedAt: new Date() })
        .where(and(eq(paymentMethods.id, paymentMethodId), eq(paymentMethods.userId, userId)));
    });
  }

  async updateStatus(id: string, status: PaymentMethod['status']): Promise<PaymentMethod | null> {
    const [row] = await this.db
      .update(paymentMethods)
      .set({ status, updatedAt: new Date() })
      .where(eq(paymentMethods.id, id))
      .returning();
    return row === undefined ? null : toPublicPaymentMethod(row);
  }

  /**
   * Rewrite the Aeropay-linked metadata on a row in one statement — used by
   * the `bank_account.linked` webhook to swap the link-session id for the
   * bank-account id and attach bank name + last 4 in the same UPDATE.
   * Splitting into status + metadata updates would race with concurrent
   * webhook deliveries; one statement keeps the row consistent.
   */
  async updateBankAccountDetails(
    id: string,
    patch: Pick<PaymentMethod, 'aeropayPaymentMethodRef' | 'bankName' | 'last4' | 'status'>,
  ): Promise<PaymentMethod | null> {
    const [row] = await this.db
      .update(paymentMethods)
      .set({ ...sealPaymentMethodWrite(patch), updatedAt: new Date() })
      .where(eq(paymentMethods.id, id))
      .returning();
    return row === undefined ? null : toPublicPaymentMethod(row);
  }

  async softDelete(id: string): Promise<void> {
    const now = new Date();
    await this.db
      .update(paymentMethods)
      .set({ deletedAt: now, updatedAt: now, isDefault: false })
      .where(and(eq(paymentMethods.id, id), isNull(paymentMethods.deletedAt)));
  }

  /**
   * Account-deletion arm for payment methods (audit M-19). Soft-delete alone
   * left the Aeropay bank ref, bank name and last4 on every row. This scrubs
   * the bank linkage (sealed ref, blind index, legacy plaintext, bank name,
   * last4) on every row the user ever owned — including ones soft-deleted
   * earlier — flips status to `revoked` so nothing can charge it, and
   * tombstones live rows. Rows are retained (FK from `payment_transactions`
   * is ON DELETE RESTRICT); the money trail lives on payment_transactions and
   * the ledger, which carry their own 7-year retention. Returns rows scrubbed.
   */
  async anonymizeAllForUser(userId: string, now: Date = new Date()): Promise<number> {
    const result = await this.db
      .update(paymentMethods)
      .set({
        aeropayPaymentMethodRef: null,
        aeropayPaymentMethodRefEnc: null,
        aeropayPaymentMethodRefHash: null,
        bankName: null,
        bankNameEnc: null,
        last4: null,
        isDefault: false,
        status: 'revoked',
        deletedAt: sql`coalesce(${paymentMethods.deletedAt}, ${now.toISOString()}::timestamptz)`,
        updatedAt: now,
      })
      .where(eq(paymentMethods.userId, userId));
    return result.count;
  }

  /**
   * Soft-deletes every live payment method a user owns in one statement.
   * Clears `is_default` in the same write so the one-default partial unique
   * index never trips. Returns the number of rows tombstoned. Rows are
   * retained (FK from `payment_transactions` is ON DELETE RESTRICT) so
   * settled charges keep a valid reference.
   */
  async softDeleteAllForUser(userId: string, now: Date = new Date()): Promise<number> {
    const result = await this.db
      .update(paymentMethods)
      .set({ deletedAt: now, updatedAt: now, isDefault: false })
      .where(and(eq(paymentMethods.userId, userId), isNull(paymentMethods.deletedAt)));
    return result.count;
  }
}

/**
 * Placeholder prefix for `payment_transactions.provider_ref` while a checkout
 * charge has not been answered by Aeropay (the column is NOT NULL and UNIQUE
 * per provider; the placeholder embeds the row id).
 */
export const CHECKOUT_PENDING_PROVIDER_REF_PREFIX = 'pending:';

/**
 * `failure_code` of a checkout charge whose outcome stayed unknown after a
 * retry (transport error). The order was failed closed; Aeropay may still
 * have created the payment, and a late webhook for it must be reversed.
 */
export const CHECKOUT_OUTCOME_UNKNOWN_CODE = 'CHARGE_OUTCOME_UNKNOWN';

/**
 * `failure_code` of a pending checkout charge abandoned because the order
 * stopped being payable (canceled, or otherwise moved on from `placed`)
 * before it was charged.
 */
export const ORDER_NOT_PAYABLE_FAILURE_CODE = 'ORDER_NOT_PAYABLE';

/**
 * How long a checkout charge may still be in flight after its row was
 * written with the `pending:` placeholder ref. The checkout makes at most two
 * createPayment calls (one retry under the same idempotency key), each of up
 * to three attempts with a 10 s per-attempt timeout, so about a minute in the
 * worst case; five minutes leaves room for a slow process. A `pending:` row
 * older than this has no live checkout behind it, but Aeropay may still hold
 * the payment (the process can crash after createPayment returned), so the
 * failed-order reversal fails it as outcome unknown and leaves the reversal
 * to the payment webhooks, which find it by `order_ref`.
 */
export const CHECKOUT_CHARGE_TIMEOUT_MS = 5 * 60_000;

export class PaymentTransactionsRepository extends BaseRepository {
  async findById(id: string): Promise<PaymentTransaction | null> {
    const [row] = await this.db
      .select()
      .from(paymentTransactions)
      .where(eq(paymentTransactions.id, id))
      .limit(1);
    return row ?? null;
  }

  async findByProviderRef(
    provider: string,
    providerRef: string,
  ): Promise<PaymentTransaction | null> {
    const [row] = await this.db
      .select()
      .from(paymentTransactions)
      .where(
        and(
          eq(paymentTransactions.provider, provider),
          eq(paymentTransactions.providerRef, providerRef),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  async listForOrder(orderId: string): Promise<readonly PaymentTransaction[]> {
    return this.db
      .select()
      .from(paymentTransactions)
      .where(eq(paymentTransactions.orderId, orderId))
      .orderBy(desc(paymentTransactions.initiatedAt));
  }

  async create(
    input: Omit<NewPaymentTransaction, 'id'> & { readonly id?: string },
  ): Promise<PaymentTransaction> {
    const [row] = await this.db
      .insert(paymentTransactions)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('payment_transactions insert returned no row');
    return row;
  }

  /**
   * Conditional update for a row still in `initiated`. Checkout persists the
   * row as `initiated` before it calls the payment provider (no row lock is
   * held across that HTTP call), then records the provider's answer here.
   * The `status = 'initiated'` guard makes the write first-wins: a retried
   * checkout that raced the original, or a webhook that already advanced the
   * row, gets `null` back and must re-read instead of clobbering it.
   */
  async completeInitiated(
    id: string,
    patch: Pick<NewPaymentTransaction, 'status'> &
      Partial<
        Pick<
          NewPaymentTransaction,
          | 'providerRef'
          | 'authorizedAt'
          | 'failedAt'
          | 'failureCode'
          | 'failureReason'
          | 'rawResponse'
        >
      >,
  ): Promise<PaymentTransaction | null> {
    const [row] = await this.db
      .update(paymentTransactions)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(paymentTransactions.id, id), eq(paymentTransactions.status, 'initiated')))
      .returning();
    return row ?? null;
  }

  /**
   * Fails a checkout charge row that is still `initiated` on its `pending:`
   * placeholder ref after the charge timeout, as outcome unknown. The
   * checkout may have crashed after Aeropay accepted the charge and before
   * the real id was recorded, so the row is not "never charged": failing it
   * with `CHECKOUT_OUTCOME_UNKNOWN_CODE` keeps it findable by
   * {@link findOutcomeUnknownCheckoutCharge}, and a late Aeropay webhook for
   * the payment is then reversed. The UPDATE also requires the placeholder
   * ref, so a slow checkout that recorded the real id between the caller's
   * read and this write is left alone (`null` back).
   */
  async failStalePendingCheckoutCharge(
    id: string,
    patch: {
      readonly failedAt: Date;
      readonly failureReason: string;
      readonly rawResponse?: Record<string, unknown>;
    },
  ): Promise<PaymentTransaction | null> {
    const [row] = await this.db
      .update(paymentTransactions)
      .set({
        status: 'failed',
        failedAt: patch.failedAt,
        failureCode: CHECKOUT_OUTCOME_UNKNOWN_CODE,
        failureReason: patch.failureReason,
        ...(patch.rawResponse !== undefined ? { rawResponse: patch.rawResponse } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(paymentTransactions.id, id),
          eq(paymentTransactions.status, 'initiated'),
          like(paymentTransactions.providerRef, `${CHECKOUT_PENDING_PROVIDER_REF_PREFIX}%`),
        ),
      )
      .returning();
    return row ?? null;
  }

  /**
   * The checkout charge row for `orderId` that was failed closed with an
   * unknown outcome (`failure_code = CHECKOUT_OUTCOME_UNKNOWN_CODE`) while it
   * still carried its `pending:` placeholder provider ref. Aeropay may have
   * created that payment after all; its webhooks carry the Aeropay id, which
   * matches no `provider_ref`, so the webhook handler finds the row by the
   * echoed `order_ref` through this lookup instead.
   */
  async findOutcomeUnknownCheckoutCharge(orderId: string): Promise<PaymentTransaction | null> {
    const [row] = await this.db
      .select()
      .from(paymentTransactions)
      .where(
        and(
          eq(paymentTransactions.orderId, orderId),
          eq(paymentTransactions.provider, 'aeropay'),
          eq(paymentTransactions.status, 'failed'),
          eq(paymentTransactions.failureCode, CHECKOUT_OUTCOME_UNKNOWN_CODE),
          like(paymentTransactions.providerRef, `${CHECKOUT_PENDING_PROVIDER_REF_PREFIX}%`),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /**
   * Replaces a `pending:` placeholder provider ref with the real provider
   * id. Conditional on the row still carrying `expectedRef`, so two
   * deliveries racing to adopt the same row write once; the loser gets
   * `null` and re-reads by the new ref.
   */
  async adoptProviderRef(
    id: string,
    expectedRef: string,
    providerRef: string,
  ): Promise<PaymentTransaction | null> {
    const [row] = await this.db
      .update(paymentTransactions)
      .set({ providerRef, updatedAt: new Date() })
      .where(and(eq(paymentTransactions.id, id), eq(paymentTransactions.providerRef, expectedRef)))
      .returning();
    return row ?? null;
  }

  /**
   * Closes out an outcome-unknown checkout charge (audit M-4 review) after
   * the late Aeropay payment it turned out to have was canceled or refunded.
   * This is the one sanctioned exit from `failed`, so it is not a general
   * {@link updateStatus} edge: the forward-only table (M-9) keeps refusing
   * `failed → canceled/refunded` for every other writer. The UPDATE is a
   * compare-and-set on `status = 'failed'` AND
   * `failure_code = CHECKOUT_OUTCOME_UNKNOWN_CODE`, so a replay after the
   * reversal, or any ordinary failed row, matches nothing and gets `null`.
   */
  async closeOutcomeUnknownCheckoutCharge(
    id: string,
    status: 'canceled' | 'refunded',
    patch: Partial<Pick<NewPaymentTransaction, 'canceledAt' | 'rawResponse'>> = {},
  ): Promise<PaymentTransaction | null> {
    const [row] = await this.db
      .update(paymentTransactions)
      .set({ ...patch, status, updatedAt: new Date() })
      .where(
        and(
          eq(paymentTransactions.id, id),
          eq(paymentTransactions.status, 'failed'),
          eq(paymentTransactions.failureCode, CHECKOUT_OUTCOME_UNKNOWN_CODE),
        ),
      )
      .returning();
    return row ?? null;
  }

  /**
   * Forward-only compare-and-set status write (M-9). The UPDATE applies only
   * when the row currently holds one of `PAYMENT_STATUS_PREDECESSORS[status]`,
   * so a late or duplicate webhook can never regress a row (e.g. `authorized`
   * over `settled`). Returns null when the row is missing OR the transition
   * lost the race; callers that need to tell the two apart re-read the row.
   */
  async updateStatus(
    id: string,
    status: PaymentStatus,
    patch: Partial<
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
    > = {},
  ): Promise<PaymentTransaction | null> {
    const from = PAYMENT_STATUS_PREDECESSORS[status];
    if (from.length === 0) return null;
    const [row] = await this.db
      .update(paymentTransactions)
      .set({ ...patch, status, updatedAt: new Date() })
      .where(and(eq(paymentTransactions.id, id), inArray(paymentTransactions.status, [...from])))
      .returning();
    return row ?? null;
  }

  /**
   * `SELECT … FOR UPDATE` on one payment row. The per-payment money lock: the
   * refund paths, the settlement path and the failed-order reversal all take
   * it before reading refunded totals or writing ledger legs for the payment,
   * so concurrent writers serialise. Must run inside a transaction.
   */
  async lockById(id: string): Promise<PaymentTransaction | null> {
    const [row] = await this.db
      .select()
      .from(paymentTransactions)
      .where(eq(paymentTransactions.id, id))
      .for('update')
      .limit(1);
    return row ?? null;
  }

  /** Lock every payment row of an order (newest first). Must run inside a transaction. */
  async lockForOrder(orderId: string): Promise<readonly PaymentTransaction[]> {
    return this.db
      .select()
      .from(paymentTransactions)
      .where(eq(paymentTransactions.orderId, orderId))
      .orderBy(desc(paymentTransactions.initiatedAt), desc(paymentTransactions.id))
      .for('update');
  }

  /**
   * Raise the ops review flag (M-9). The first flag wins the timestamp; the
   * reason is overwritten with the latest cause so the queue shows why the row
   * was last touched.
   */
  async flagForReview(id: string, reason: string, at: Date): Promise<PaymentTransaction | null> {
    const [row] = await this.db
      .update(paymentTransactions)
      .set({
        reviewRequiredAt: sql`COALESCE(${paymentTransactions.reviewRequiredAt}, ${at.toISOString()}::timestamptz)`,
        reviewReason: reason,
        updatedAt: new Date(),
      })
      .where(eq(paymentTransactions.id, id))
      .returning();
    return row ?? null;
  }

  /**
   * Work list for the failed-order reversal sweeper (H-10): aeropay payments
   * whose order ended in a failed terminal state at least `quietBefore` ago and
   * that still hold money — an uncanceled `initiated` / `authorized` payment,
   * or a `settled` / `partially_refunded` one whose pending + completed refunds
   * do not yet cover the charge. An order whose automatic refund the provider
   * definitively refused is left to ops (the payment is flagged for review)
   * instead of being retried with a new refund every tick.
   *
   * Oldest order update first, keyset-paginated on (orders.updated_at,
   * payment id): pass the last row of a page as `after`. The sweeper walks
   * every page in a tick, so rows that keep failing (a void the provider
   * refuses, an erroring refund) cannot starve the rows behind them (Workers
   * L1).
   */
  async listFailedOrderPaymentsNeedingReversal(input: {
    readonly quietBefore: Date;
    readonly limit: number;
    readonly after?: FailedOrderReversalCursor | null;
    /** Reference time for the `pending:` charge timeout; defaults to the wall clock. */
    readonly now?: Date;
  }): Promise<readonly FailedOrderReversalWorkItem[]> {
    const now = input.now ?? new Date();
    const chargeInFlightSince = new Date(now.getTime() - CHECKOUT_CHARGE_TIMEOUT_MS);
    // A checkout charge still carrying its `pending:` placeholder may be in
    // flight; it belongs to the checkout charge path until it times out.
    const chargeInFlight = sql`(
      ${paymentTransactions.status} = 'initiated'
      AND ${paymentTransactions.providerRef} LIKE ${`${CHECKOUT_PENDING_PROVIDER_REF_PREFIX}%`}
      AND ${paymentTransactions.initiatedAt} >= ${chargeInFlightSince.toISOString()}::timestamptz
    )`;
    const outstanding = sql<number>`COALESCE((
      SELECT SUM(${refunds.amountCents}) FROM ${refunds}
      WHERE ${refunds.orderId} = ${paymentTransactions.orderId}
        AND ${refunds.status} IN ('pending', 'completed')
    ), 0)`;
    const rejectedAutomatic = sql`EXISTS (
      SELECT 1 FROM ${refunds}
      WHERE ${refunds.orderId} = ${paymentTransactions.orderId}
        AND ${refunds.automatic} AND ${refunds.status} = 'failed'
    )`;
    const after = input.after ?? null;
    const cursor =
      after === null
        ? undefined
        : sql`(${msTrunc(orders.updatedAt)}, ${paymentTransactions.id}) > (${after.orderUpdatedAt.toISOString()}::timestamptz, ${after.paymentId}::uuid)`;
    return this.db
      .select({
        paymentId: paymentTransactions.id,
        orderId: paymentTransactions.orderId,
        orderUpdatedAt: sql<Date>`${msTrunc(orders.updatedAt)}`.mapWith(orders.updatedAt),
      })
      .from(paymentTransactions)
      .innerJoin(orders, eq(orders.id, paymentTransactions.orderId))
      .where(
        and(
          eq(paymentTransactions.provider, 'aeropay'),
          inArray(orders.status, [...FAILED_TERMINAL_ORDER_STATUSES]),
          lt(orders.updatedAt, input.quietBefore),
          or(
            and(
              inArray(paymentTransactions.status, ['initiated', 'authorized']),
              sql`NOT ${chargeInFlight}`,
            ),
            and(
              inArray(paymentTransactions.status, ['settled', 'partially_refunded']),
              sql`${outstanding} < ${paymentTransactions.amountCents}`,
              sql`NOT ${rejectedAutomatic}`,
            ),
          ),
          cursor,
        ),
      )
      .orderBy(asc(msTrunc(orders.updatedAt)), asc(paymentTransactions.id))
      .limit(input.limit);
  }
}

/** Keyset cursor for {@link PaymentTransactionsRepository.listFailedOrderPaymentsNeedingReversal}. */
export interface FailedOrderReversalCursor {
  readonly orderUpdatedAt: Date;
  readonly paymentId: string;
}

export interface FailedOrderReversalWorkItem extends FailedOrderReversalCursor {
  readonly orderId: string;
}

/**
 * Append-only repository — `ledger_entries` is guarded by a BEFORE UPDATE OR
 * DELETE trigger and the CHECK constraint enforces single-sided rows.
 * `recordTransaction` validates that supplied entries balance before insert.
 */
export class LedgerEntriesRepository extends BaseRepository {
  async record(input: Omit<NewLedgerEntry, 'id'> & { readonly id?: string }): Promise<LedgerEntry> {
    const [row] = await this.db
      .insert(ledgerEntries)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('ledger_entries insert returned no row');
    return row;
  }

  /**
   * Insert a balanced double-entry transaction. Throws if the sum of debits
   * does not equal the sum of credits — every cent must be accounted for.
   */
  async recordTransaction(
    entries: readonly (Omit<NewLedgerEntry, 'id'> & { readonly id?: string })[],
  ): Promise<readonly LedgerEntry[]> {
    if (entries.length === 0) {
      throw new InvariantError('recordTransaction: at least one entry required');
    }
    let debitTotal = 0;
    let creditTotal = 0;
    for (const entry of entries) {
      debitTotal += entry.debitCents ?? 0;
      creditTotal += entry.creditCents ?? 0;
    }
    if (debitTotal !== creditTotal) {
      throw new InvariantError(
        `recordTransaction: unbalanced ledger — debits=${String(debitTotal)} credits=${String(creditTotal)}`,
      );
    }
    const values = entries.map((entry) => ({ ...entry, id: entry.id ?? newId() }));
    return this.db.insert(ledgerEntries).values(values).returning();
  }

  async listForOrder(orderId: string): Promise<readonly LedgerEntry[]> {
    return this.db
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.orderId, orderId))
      .orderBy(ledgerEntries.occurredAt);
  }

  /**
   * Account balance = sum(debits) - sum(credits). Single round trip via
   * aggregate; returns 0 if the account has no entries yet.
   */
  async accountBalanceCents(
    accountType: LedgerAccountType,
    accountRef: string | null,
  ): Promise<number> {
    const where =
      accountRef === null
        ? and(eq(ledgerEntries.accountType, accountType), isNull(ledgerEntries.accountRef))
        : and(eq(ledgerEntries.accountType, accountType), eq(ledgerEntries.accountRef, accountRef));
    const [row] = await this.db
      .select({
        debits: sum(ledgerEntries.debitCents).mapWith(Number),
        credits: sum(ledgerEntries.creditCents).mapWith(Number),
      })
      .from(ledgerEntries)
      .where(where);
    if (row === undefined) return 0;
    return row.debits - row.credits;
  }

  /**
   * Every ledger entry that counts toward a recipient's payable balance and
   * has not been paid by a payout yet (no `payout_ledger_allocations` row).
   * Dispensaries are paid their `dispensary` credits net of `refund_reserve`
   * drawdowns; drivers their `driver` credits net of cashout debits and tip
   * clawbacks. The payout job and the driver cashout both read this inside
   * the recipient lock; the sum `credit - debit` over the result is what the
   * recipient is still owed (H-14, C-2).
   */
  async listUnpaidForRecipient(
    recipientType: PayoutRecipient,
    recipientId: string,
  ): Promise<readonly LedgerEntry[]> {
    return this.db
      .select()
      .from(ledgerEntries)
      .where(
        and(
          inArray(ledgerEntries.accountType, [...accountTypesForRecipient(recipientType)]),
          eq(ledgerEntries.accountRef, recipientId),
          sql`NOT EXISTS (SELECT 1 FROM ${payoutLedgerAllocations} a WHERE a.ledger_entry_id = ${ledgerEntries.id})`,
        ),
      )
      .orderBy(asc(ledgerEntries.occurredAt), asc(ledgerEntries.id));
  }

  /**
   * Distinct recipients that have at least one unpaid ledger entry — the
   * payout job's work list. A recipient whose unpaid entries net to <= 0 still
   * appears; the job carries that balance forward without creating a payout.
   */
  async listRecipientsWithUnpaidEntries(): Promise<
    readonly { readonly recipientType: PayoutRecipient; readonly recipientId: string }[]
  > {
    const rows = await this.db
      .selectDistinct({
        accountType: ledgerEntries.accountType,
        accountRef: ledgerEntries.accountRef,
      })
      .from(ledgerEntries)
      .where(
        and(
          inArray(ledgerEntries.accountType, ['dispensary', 'refund_reserve', 'driver']),
          sql`${ledgerEntries.accountRef} IS NOT NULL`,
          sql`NOT EXISTS (SELECT 1 FROM ${payoutLedgerAllocations} a WHERE a.ledger_entry_id = ${ledgerEntries.id})`,
        ),
      );
    const seen = new Set<string>();
    const out: { recipientType: PayoutRecipient; recipientId: string }[] = [];
    for (const row of rows) {
      if (row.accountRef === null) continue;
      const recipientType: PayoutRecipient = row.accountType === 'driver' ? 'driver' : 'dispensary';
      const key = `${recipientType}:${row.accountRef}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ recipientType, recipientId: row.accountRef });
    }
    return out.sort((a, b) =>
      a.recipientType === b.recipientType
        ? a.recipientId.localeCompare(b.recipientId)
        : a.recipientType.localeCompare(b.recipientType),
    );
  }

  /**
   * Net driver earnings an order credited, per driver account ref (`null` =
   * the held account). Positive nets only. Used to move earnings onto the
   * driver who actually delivered the order (Payments M9).
   */
  async driverEarningsByRefForOrder(
    orderId: string,
  ): Promise<readonly { readonly accountRef: string | null; readonly netCents: number }[]> {
    const rows = await this.db
      .select({
        accountRef: ledgerEntries.accountRef,
        net: sql<string>`SUM(${ledgerEntries.creditCents}) - SUM(${ledgerEntries.debitCents})`,
      })
      .from(ledgerEntries)
      .where(and(eq(ledgerEntries.orderId, orderId), eq(ledgerEntries.accountType, 'driver')))
      .groupBy(ledgerEntries.accountRef)
      .orderBy(asc(ledgerEntries.accountRef));
    return rows
      .map((r) => ({ accountRef: r.accountRef, netCents: Number(r.net) }))
      .filter((r) => r.netCents > 0);
  }

  /**
   * Driver earnings of an order that sit on an account other than the
   * delivering driver's: the held account (the order settled before a driver
   * was assigned) or a driver who was assigned at settlement and later
   * dropped the order (Payments M9). Positive = still to move.
   */
  async misassignedDriverCentsForOrder(orderId: string, driverId: string | null): Promise<number> {
    const byRef = await this.driverEarningsByRefForOrder(orderId);
    return byRef.filter((r) => r.accountRef !== driverId).reduce((sum, r) => sum + r.netCents, 0);
  }

  /**
   * Delivered (or disputed) orders whose driver earnings are still credited to
   * an account other than `orders.driver_id` — the sweeper's backstop for a
   * missed delivered-event reassignment.
   */
  async listOrdersWithHeldDriverEarnings(
    limit: number,
  ): Promise<readonly { readonly orderId: string }[]> {
    const rows = await this.db
      .selectDistinct({ orderId: orders.id })
      .from(ledgerEntries)
      .innerJoin(orders, eq(orders.id, ledgerEntries.orderId))
      .where(
        and(
          eq(ledgerEntries.accountType, 'driver'),
          sql`${orders.driverId} IS NOT NULL`,
          sql`${ledgerEntries.accountRef} IS DISTINCT FROM ${orders.driverId}`,
          inArray(orders.status, ['delivered', 'disputed']),
        ),
      )
      .groupBy(orders.id, ledgerEntries.accountRef)
      .having(sql`SUM(${ledgerEntries.creditCents}) - SUM(${ledgerEntries.debitCents}) > 0`)
      .orderBy(asc(orders.id))
      .limit(limit);
    return rows;
  }
}

/** Ledger account types that roll up into a recipient's payable balance. */
export function accountTypesForRecipient(
  recipientType: PayoutRecipient,
): readonly LedgerAccountType[] {
  return recipientType === 'driver' ? ['driver'] : ['dispensary', 'refund_reserve'];
}

export class PayoutsRepository extends BaseRepository {
  async findById(id: string): Promise<Payout | null> {
    const [row] = await this.db.select().from(payouts).where(eq(payouts.id, id)).limit(1);
    return row ?? null;
  }

  async listForRecipient(
    recipientType: PayoutRecipient,
    recipientId: string,
    limit = 50,
  ): Promise<readonly Payout[]> {
    return this.db
      .select()
      .from(payouts)
      .where(and(eq(payouts.recipientType, recipientType), eq(payouts.recipientId, recipientId)))
      .orderBy(desc(payouts.periodEnd))
      .limit(limit);
  }

  /**
   * Resolve a payout by the Aeropay-issued payout id the dispatch step
   * persisted in `aeropay_payout_ref`. Backs the `payout.paid` /
   * `payout.failed` webhook handlers, which key off the upstream object id.
   * The ref is unique per upstream payout, so a single row (or none) matches.
   */
  async findByAeropayPayoutRef(aeropayPayoutRef: string): Promise<Payout | null> {
    const [row] = await this.db
      .select()
      .from(payouts)
      .where(eq(payouts.aeropayPayoutRef, aeropayPayoutRef))
      .limit(1);
    return row ?? null;
  }

  async listByStatus(status: PayoutStatus, limit = 200): Promise<readonly Payout[]> {
    return this.db
      .select()
      .from(payouts)
      .where(eq(payouts.status, status))
      .orderBy(payouts.scheduledFor)
      .limit(limit);
  }

  /**
   * Payouts stuck in `processing` since before `initiatedBefore` — the
   * settlement-reconciliation cron's work list. A row lands in
   * `processing` the moment dispatch stamps `initiated_at` + the upstream
   * `aeropay_payout_ref`, so the `initiated_at` predicate both bounds the
   * age and (by construction) selects only rows that carry a ref to poll
   * Aeropay with.
   *
   * Keyset-paginated on `(initiated_at, id)`: pass the last row of a page as
   * `after` to read the next one. The reconciliation job walks every page in a
   * tick, so a block of permanently failing rows at the head of the list can
   * no longer starve the rows behind it (Workers L1).
   */
  async listStuckProcessing(
    initiatedBefore: Date,
    limit = 200,
    after: { readonly initiatedAt: Date; readonly id: string } | null = null,
  ): Promise<readonly Payout[]> {
    const cursor =
      after === null
        ? undefined
        : or(
            gt(payouts.initiatedAt, after.initiatedAt),
            and(eq(payouts.initiatedAt, after.initiatedAt), gt(payouts.id, after.id)),
          );
    return this.db
      .select()
      .from(payouts)
      .where(
        and(eq(payouts.status, 'processing'), lt(payouts.initiatedAt, initiatedBefore), cursor),
      )
      .orderBy(asc(payouts.initiatedAt), asc(payouts.id))
      .limit(limit);
  }

  /**
   * `pending` payouts created before `createdBefore`: rows whose dispatch never
   * completed (the process died between insert and the Aeropay call, or
   * between the call and the status write), rows left pending by an
   * indeterminate Aeropay error, and cashouts created while the recipient had
   * no bank on file. The payout job's sweeper re-dispatches them with the same
   * `payout:<id>` idempotency key, so a call that already reached Aeropay
   * coalesces instead of paying twice (M-26).
   *
   * Keyset-paginated on `(created_at, id)` like {@link listStuckProcessing}:
   * the sweeper walks every page, so rows that stay pending (no bank yet, a
   * provider outage) cannot starve the rows behind them (Workers L1).
   */
  async listStalePending(
    createdBefore: Date,
    limit = 200,
    after: { readonly createdAt: Date; readonly id: string } | null = null,
  ): Promise<readonly Payout[]> {
    const cursor =
      after === null
        ? undefined
        : sql`(${msTrunc(payouts.createdAt)}, ${payouts.id}) > (${after.createdAt.toISOString()}::timestamptz, ${after.id}::uuid)`;
    return this.db
      .select()
      .from(payouts)
      .where(and(eq(payouts.status, 'pending'), lt(payouts.createdAt, createdBefore), cursor))
      .orderBy(asc(msTrunc(payouts.createdAt)), asc(payouts.id))
      .limit(limit);
  }

  /**
   * The Aeropay bank account currently on file for a payout recipient
   * (`dispensaries.aeropay_account_ref` / `drivers.aeropay_account_ref`), or
   * null when none is linked. The ref is Restricted (migration 0034, M-17):
   * read through `openColumn`, so a sealed ref is decrypted and a legacy
   * plaintext ref still wins during the transition.
   */
  async recipientBankAccountRef(
    recipientType: PayoutRecipient,
    recipientId: string,
  ): Promise<string | null> {
    const rows =
      recipientType === 'driver'
        ? await this.db.execute<RecipientBankRow>(
            sql`SELECT aeropay_account_ref AS ref, aeropay_account_ref_enc AS ref_enc FROM drivers WHERE user_id = ${recipientId}`,
          )
        : await this.db.execute<RecipientBankRow>(
            sql`SELECT aeropay_account_ref AS ref, aeropay_account_ref_enc AS ref_enc FROM dispensaries WHERE id = ${recipientId}`,
          );
    const row = rows[0];
    if (row === undefined) return null;
    return openColumn(
      row.ref_enc,
      row.ref,
      recipientType === 'driver'
        ? ENCRYPTION_CONTEXT.DRIVER_AEROPAY_ACCOUNT_REF
        : ENCRYPTION_CONTEXT.DISPENSARY_AEROPAY_ACCOUNT_REF,
    );
  }

  /**
   * Record the bank account a pending payout is dispatched to, unless one is
   * already recorded (M-26). Returns the row with the bank account every
   * dispatch of this payout must use, or null when the payout is missing or no
   * longer `pending`. A retry under the same `payout:<id>` key therefore sends
   * the same body even if the recipient re-linked a bank in between.
   */
  async pinDispatchBankAccount(id: string, bankAccountRef: string): Promise<Payout | null> {
    const [row] = await this.db
      .update(payouts)
      .set({
        dispatchBankAccountRef: sql`COALESCE(${payouts.dispatchBankAccountRef}, ${bankAccountRef})`,
        updatedAt: new Date(),
      })
      .where(and(eq(payouts.id, id), eq(payouts.status, 'pending')))
      .returning();
    return row ?? null;
  }

  async create(input: Omit<NewPayout, 'id'> & { readonly id?: string }): Promise<Payout> {
    const [row] = await this.db
      .insert(payouts)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('payouts insert returned no row');
    return row;
  }

  /**
   * Serialise every balance read-then-write for one payout recipient: the
   * nightly payout job and a driver cashout both read the recipient's unpaid
   * ledger entries and then create a payout against them. Takes a
   * transaction-scoped advisory lock keyed on the recipient, plus a row lock on
   * the driver row for drivers (C-2). Must run inside a transaction.
   */
  async lockRecipient(recipientType: PayoutRecipient, recipientId: string): Promise<void> {
    await this.db.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`payout-recipient:${recipientType}:${recipientId}`}, 0))`,
    );
    if (recipientType === 'driver') {
      await this.db.execute(sql`SELECT 1 FROM drivers WHERE user_id = ${recipientId} FOR UPDATE`);
    }
  }

  /**
   * Mark `ledgerEntryIds` as paid by `payoutId`. Every id must be newly
   * allocated: a conflict means another payout already claimed one of the
   * entries, which the recipient lock is supposed to make impossible, so the
   * caller's transaction is rolled back rather than paying a partial set.
   */
  async allocateEntries(payoutId: string, ledgerEntryIds: readonly string[]): Promise<void> {
    if (ledgerEntryIds.length === 0) return;
    const inserted = await this.db
      .insert(payoutLedgerAllocations)
      .values(ledgerEntryIds.map((ledgerEntryId) => ({ ledgerEntryId, payoutId })))
      .onConflictDoNothing({ target: payoutLedgerAllocations.ledgerEntryId })
      .returning({ ledgerEntryId: payoutLedgerAllocations.ledgerEntryId });
    if (inserted.length !== ledgerEntryIds.length) {
      throw new RepositoryError(
        `payouts.allocateEntries: ${String(ledgerEntryIds.length - inserted.length)} ledger ` +
          `entries were already allocated to another payout (payout ${payoutId})`,
      );
    }
  }

  /** Ledger entry ids a payout paid. */
  async listAllocatedEntryIds(payoutId: string): Promise<readonly string[]> {
    const rows = await this.db
      .select({ id: payoutLedgerAllocations.ledgerEntryId })
      .from(payoutLedgerAllocations)
      .where(eq(payoutLedgerAllocations.payoutId, payoutId));
    return rows.map((r) => r.id);
  }

  /**
   * Compare-and-set status write: applies only while the row holds one of
   * `from`. Returns the updated row, or null when the row is missing or
   * another writer moved it first. Every payout status change goes through
   * this (or `failAndRelease`) so the webhook, the reconciliation cron and the
   * dispatch path can never clobber each other.
   */
  async transitionStatus(
    id: string,
    from: readonly PayoutStatus[],
    to: PayoutStatus,
    patch: Partial<
      Pick<NewPayout, 'initiatedAt' | 'completedAt' | 'aeropayPayoutRef' | 'failureReason'>
    > = {},
  ): Promise<Payout | null> {
    const [row] = await this.db
      .update(payouts)
      .set({ ...patch, status: to, updatedAt: new Date() })
      .where(and(eq(payouts.id, id), inArray(payouts.status, [...from])))
      .returning();
    return row ?? null;
  }

  /**
   * Fail a payout and give its money back to the recipient's unpaid balance,
   * atomically:
   *   1. compare-and-set the row to `failed` (only from `from`);
   *   2. delete its allocation rows, so the entries it was paying become
   *      unpaid again and the next payout run pays them;
   *   3. reverse any ledger legs written against the payout itself (a driver
   *      cashout's debit), so a failed cashout restores the driver's balance.
   * Returns null (and changes nothing) when the CAS loses. Opens a savepoint
   * when called inside an outer transaction.
   */
  async failAndRelease(
    id: string,
    from: readonly PayoutStatus[],
    failureReason: string,
  ): Promise<Payout | null> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(payouts)
        .set({ status: 'failed', failureReason, updatedAt: new Date() })
        .where(and(eq(payouts.id, id), inArray(payouts.status, [...from])))
        .returning();
      if (row === undefined) return null;
      await tx.delete(payoutLedgerAllocations).where(eq(payoutLedgerAllocations.payoutId, id));
      const legs = await tx
        .select({
          accountType: ledgerEntries.accountType,
          accountRef: ledgerEntries.accountRef,
          net: sql<string>`SUM(${ledgerEntries.debitCents}) - SUM(${ledgerEntries.creditCents})`,
        })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.payoutId, id))
        .groupBy(ledgerEntries.accountType, ledgerEntries.accountRef);
      const now = new Date();
      const reversal = legs.flatMap((leg) => {
        const net = Number(leg.net);
        if (net === 0) return [];
        return [
          {
            id: newId(),
            payoutId: id,
            accountType: leg.accountType,
            accountRef: leg.accountRef,
            debitCents: net < 0 ? -net : 0,
            creditCents: net > 0 ? net : 0,
            description: `Payout ${id} failed (${failureReason}) — reversal`,
            occurredAt: now,
          },
        ];
      });
      if (reversal.length > 0) {
        await tx.insert(ledgerEntries).values(reversal);
      }
      return row;
    });
  }
}

export class RefundsRepository extends BaseRepository {
  async findById(id: string): Promise<Refund | null> {
    const [row] = await this.db.select().from(refunds).where(eq(refunds.id, id)).limit(1);
    return row ?? null;
  }

  async listForOrder(orderId: string): Promise<readonly Refund[]> {
    return this.db
      .select()
      .from(refunds)
      .where(eq(refunds.orderId, orderId))
      .orderBy(desc(refunds.createdAt));
  }

  async create(input: Omit<NewRefund, 'id'> & { readonly id?: string }): Promise<Refund> {
    const [row] = await this.db
      .insert(refunds)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('refunds insert returned no row');
    return row;
  }

  /**
   * Record an admin approval with a compare-and-set (M-7): only a `pending`
   * refund that nobody has approved yet can be approved, so two admins racing
   * on the same refund produce exactly one approval (and one finalize). The
   * same user cannot both initiate and approve — the DB-level CHECK is the
   * ultimate guard; the pre-flight here avoids a raw constraint error.
   * Returns null when the row is missing, no longer pending, or already
   * approved.
   */
  async approveIfPending(id: string, approverUserId: string): Promise<Refund | null> {
    const existing = await this.findById(id);
    if (existing === null) return null;
    if (existing.initiatedBy === approverUserId) {
      throw new ForbiddenError(
        `refunds.approve: approver ${approverUserId} cannot also be initiator (separation of duties)`,
      );
    }
    const [row] = await this.db
      .update(refunds)
      .set({ approvedBy: approverUserId })
      .where(and(eq(refunds.id, id), eq(refunds.status, 'pending'), isNull(refunds.approvedBy)))
      .returning();
    return row ?? null;
  }

  /**
   * Stamp the first finalize attempt on a pending refund (H-10): from here on
   * the refund is authorized and may be retried by the sweeper under the same
   * `refund:<id>` key. Returns null when the refund is no longer pending.
   */
  async markFinalizeAttempt(id: string, at: Date): Promise<Refund | null> {
    const [row] = await this.db
      .update(refunds)
      .set({
        finalizeAttemptedAt: sql`COALESCE(${refunds.finalizeAttemptedAt}, ${at.toISOString()}::timestamptz)`,
      })
      .where(and(eq(refunds.id, id), eq(refunds.status, 'pending')))
      .returning();
    return row ?? null;
  }

  /** The order's open (pending) automatic refund, if any (at most one, by index). */
  async findOpenAutomatic(orderId: string): Promise<Refund | null> {
    const [row] = await this.db
      .select()
      .from(refunds)
      .where(
        and(
          eq(refunds.orderId, orderId),
          eq(refunds.automatic, true),
          eq(refunds.status, 'pending'),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /** True when the provider definitively refused an automatic refund for the order. */
  async hasRejectedAutomatic(orderId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: refunds.id })
      .from(refunds)
      .where(
        and(
          eq(refunds.orderId, orderId),
          eq(refunds.automatic, true),
          eq(refunds.status, 'failed'),
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  /**
   * Pending refunds the sweeper may (re)finalize (H-10): automatic refunds,
   * and staff refunds whose finalize already reached the provider (so they
   * were approved). A staff refund still waiting for admin approval has no
   * attempt stamp and is never picked up. Created before `createdBefore`,
   * keyset-paginated on `(created_at, id)`.
   */
  async listRetryablePending(input: {
    readonly createdBefore: Date;
    readonly limit: number;
    readonly after?: { readonly createdAt: Date; readonly id: string } | null;
  }): Promise<readonly Refund[]> {
    const after = input.after ?? null;
    const cursor =
      after === null
        ? undefined
        : sql`(${msTrunc(refunds.createdAt)}, ${refunds.id}) > (${after.createdAt.toISOString()}::timestamptz, ${after.id}::uuid)`;
    return this.db
      .select()
      .from(refunds)
      .where(
        and(
          eq(refunds.status, 'pending'),
          or(eq(refunds.automatic, true), sql`${refunds.finalizeAttemptedAt} IS NOT NULL`),
          lt(refunds.createdAt, input.createdBefore),
          cursor,
        ),
      )
      .orderBy(asc(msTrunc(refunds.createdAt)), asc(refunds.id))
      .limit(input.limit);
  }

  /**
   * Compare-and-set status write: applies only while the row holds `from`.
   * Finalize moves `pending → completed` (or `pending → failed`) through this,
   * so two concurrent finalizers of one refund write the ledger legs once.
   */
  async transitionStatus(
    id: string,
    from: RefundStatus,
    to: RefundStatus,
    patch: Partial<Pick<NewRefund, 'providerRef' | 'completedAt'>> = {},
  ): Promise<Refund | null> {
    const [row] = await this.db
      .update(refunds)
      .set({ ...patch, status: to })
      .where(and(eq(refunds.id, id), eq(refunds.status, from)))
      .returning();
    return row ?? null;
  }

  /**
   * Total refunded for an order across all completed refunds.
   */
  async totalRefundedCents(orderId: string): Promise<number> {
    const [row] = await this.db
      .select({ total: sum(refunds.amountCents).mapWith(Number) })
      .from(refunds)
      .where(and(eq(refunds.orderId, orderId), eq(refunds.status, 'completed')));
    return row?.total ?? 0;
  }

  /**
   * Refund budget already spoken for on an order: completed refunds plus
   * pending ones still waiting for approval or finalization (M-7). New refunds
   * are validated against `charge - committed`, under the payment row lock, so
   * parallel requests cannot together exceed the charge and splitting a large
   * refund into many small ones still counts toward the auto-approve limit.
   */
  async committedCents(orderId: string): Promise<number> {
    const [row] = await this.db
      .select({ total: sql<string>`COALESCE(SUM(${refunds.amountCents}), 0)` })
      .from(refunds)
      .where(and(eq(refunds.orderId, orderId), inArray(refunds.status, ['pending', 'completed'])));
    return Number(row?.total ?? '0');
  }
}
