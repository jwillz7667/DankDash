import { RepositoryError } from '@dankdash/types';
import { and, desc, eq, gte, isNull, lt, or, sql, sum } from 'drizzle-orm';
import { blindIndex, openColumn, sealColumn } from '../column-protection.js';
import { DOCUMENT_HASH_CONTEXT } from '../document-hash.js';
import { ENCRYPTION_CONTEXT } from '../encryption.js';
import {
  type LedgerAccountType,
  type PaymentStatus,
  type PayoutRecipient,
  type PayoutStatus,
  type RefundStatus,
} from '../schema/enums.js';
import {
  ledgerEntries,
  paymentMethods,
  paymentTransactions,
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
    const [row] = await this.db
      .update(paymentTransactions)
      .set({ ...patch, status, updatedAt: new Date() })
      .where(eq(paymentTransactions.id, id))
      .returning();
    return row ?? null;
  }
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
      throw new RangeError('recordTransaction: at least one entry required');
    }
    let debitTotal = 0;
    let creditTotal = 0;
    for (const entry of entries) {
      debitTotal += entry.debitCents ?? 0;
      creditTotal += entry.creditCents ?? 0;
    }
    if (debitTotal !== creditTotal) {
      throw new RangeError(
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
   * Aggregate credits − debits for every distinct accountRef of a given
   * accountType whose entries fall in the [periodStartUtc, periodEndUtc)
   * window. Used by the daily payout job to compute per-dispensary or
   * per-driver net earnings for the period in a single round trip.
   *
   * The window is half-open intentionally — `periodEndUtc` is the next
   * day's 00:00 Central converted to UTC, so an entry whose occurredAt
   * lands exactly at the boundary belongs to the *next* period, not this
   * one. This mirrors how the payouts row's `period_end` is the exclusive
   * upper bound on the date axis.
   *
   * Rows where accountRef IS NULL (platform_revenue, taxes, clearing) are
   * skipped — they have no recipient and don't roll up into a payout.
   */
  async netByAccountRefInWindow(
    accountType: LedgerAccountType,
    periodStartUtc: Date,
    periodEndUtc: Date,
  ): Promise<readonly { readonly accountRef: string; readonly netCents: number }[]> {
    const rows = await this.db
      .select({
        accountRef: ledgerEntries.accountRef,
        debits: sum(ledgerEntries.debitCents).mapWith(Number),
        credits: sum(ledgerEntries.creditCents).mapWith(Number),
      })
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.accountType, accountType),
          gte(ledgerEntries.occurredAt, periodStartUtc),
          lt(ledgerEntries.occurredAt, periodEndUtc),
          sql`${ledgerEntries.accountRef} IS NOT NULL`,
        ),
      )
      .groupBy(ledgerEntries.accountRef);
    return rows.flatMap((row) =>
      row.accountRef === null
        ? []
        : [{ accountRef: row.accountRef, netCents: row.credits - row.debits }],
    );
  }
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
   * Aeropay with. Ordered oldest-first so the longest-stranded payouts
   * are reconciled first under the batch limit.
   *
   * Served by `payouts_status_idx` on `(status, scheduled_for)` for the
   * status filter; the `initiated_at` comparison is a cheap residual on
   * the small `processing` slice.
   */
  async listStuckProcessing(initiatedBefore: Date, limit = 200): Promise<readonly Payout[]> {
    return this.db
      .select()
      .from(payouts)
      .where(and(eq(payouts.status, 'processing'), lt(payouts.initiatedAt, initiatedBefore)))
      .orderBy(payouts.initiatedAt)
      .limit(limit);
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
   * Insert a payout row, or return the existing row that already covers
   * the same (recipient_type, recipient_id, period_start, period_end).
   * Backs the daily payout job's idempotency — a redeploy or worker
   * restart re-firing the cron for the same calendar day is a no-op
   * rather than a duplicate-row error.
   *
   * Returns `{ payout, created }` so the caller can decide whether to
   * issue the upstream Aeropay payout (`created === true`) or skip it
   * (the prior run already initiated and the upstream call has its own
   * idempotency key — re-calling would be safe but wasteful).
   */
  async createIfAbsent(
    input: Omit<NewPayout, 'id'> & { readonly id?: string },
  ): Promise<{ readonly payout: Payout; readonly created: boolean }> {
    const candidate = { ...input, id: input.id ?? newId() };
    const inserted = await this.db
      .insert(payouts)
      .values(candidate)
      .onConflictDoNothing({
        target: [
          payouts.recipientType,
          payouts.recipientId,
          payouts.periodStart,
          payouts.periodEnd,
        ],
      })
      .returning();
    if (inserted[0] !== undefined) {
      return { payout: inserted[0], created: true };
    }
    const [existing] = await this.db
      .select()
      .from(payouts)
      .where(
        and(
          eq(payouts.recipientType, candidate.recipientType),
          eq(payouts.recipientId, candidate.recipientId),
          eq(payouts.periodStart, candidate.periodStart),
          eq(payouts.periodEnd, candidate.periodEnd),
        ),
      )
      .limit(1);
    if (existing === undefined) {
      throw new RepositoryError(
        `payouts.createIfAbsent: conflict on insert but no existing row found for ${candidate.recipientType} ${candidate.recipientId} ${candidate.periodStart}..${candidate.periodEnd}`,
      );
    }
    return { payout: existing, created: false };
  }

  async updateStatus(
    id: string,
    status: PayoutStatus,
    patch: Partial<
      Pick<NewPayout, 'initiatedAt' | 'completedAt' | 'aeropayPayoutRef' | 'failureReason'>
    > = {},
  ): Promise<Payout | null> {
    const [row] = await this.db
      .update(payouts)
      .set({ ...patch, status, updatedAt: new Date() })
      .where(eq(payouts.id, id))
      .returning();
    return row ?? null;
  }

  /**
   * Total of `net_cents` already paid out (or in-flight) for a recipient.
   * Used by the driver cashout flow to compute available balance =
   * lifetime delivery earnings - paid-out / in-flight payouts. Failed +
   * canceled rows are excluded so a previous failure doesn't double-lock
   * the same funds.
   */
  async sumOutstandingFor(recipientType: PayoutRecipient, recipientId: string): Promise<number> {
    const [row] = await this.db
      .select({
        total: sql<string>`COALESCE(SUM(${payouts.netCents}), 0)`,
      })
      .from(payouts)
      .where(
        and(
          eq(payouts.recipientType, recipientType),
          eq(payouts.recipientId, recipientId),
          sql`${payouts.status} NOT IN ('failed', 'canceled')`,
        ),
      );
    return Number(row?.total ?? '0');
  }

  /**
   * Number of payout rows persisted for a recipient. Used by the
   * driver cashout flow to derive a per-row `period_start` offset so
   * the `(recipient_type, recipient_id, period_start, period_end)`
   * unique constraint — designed for the daily payout job's
   * idempotency — does not block legitimate ad-hoc cashout requests
   * from the driver app.
   *
   * A future windowed payout job will own the period_* columns
   * outright; this counter is the Phase 20 shim while ad-hoc cashout
   * is the only writer.
   */
  async countForRecipient(recipientType: PayoutRecipient, recipientId: string): Promise<number> {
    const [row] = await this.db
      .select({
        total: sql<string>`COUNT(*)`,
      })
      .from(payouts)
      .where(and(eq(payouts.recipientType, recipientType), eq(payouts.recipientId, recipientId)));
    return Number(row?.total ?? '0');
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
   * Approval enforces separation of duties — the same user cannot both
   * initiate and approve. The DB-level CHECK is the ultimate guard; this
   * pre-flight prevents a needless round trip.
   */
  async approve(id: string, approverUserId: string): Promise<Refund | null> {
    const existing = await this.findById(id);
    if (existing === null) return null;
    if (existing.initiatedBy === approverUserId) {
      throw new RangeError(
        `refunds.approve: approver ${approverUserId} cannot also be initiator (separation of duties)`,
      );
    }
    const [row] = await this.db
      .update(refunds)
      .set({ approvedBy: approverUserId })
      .where(eq(refunds.id, id))
      .returning();
    return row ?? null;
  }

  async updateStatus(
    id: string,
    status: RefundStatus,
    patch: Partial<Pick<NewRefund, 'providerRef' | 'completedAt'>> = {},
  ): Promise<Refund | null> {
    const [row] = await this.db
      .update(refunds)
      .set({ ...patch, status })
      .where(eq(refunds.id, id))
      .returning();
    return row ?? null;
  }

  /**
   * Total refunded for an order across all completed refunds. Used by the
   * payments service to enforce "total refunds ≤ original charge".
   */
  async totalRefundedCents(orderId: string): Promise<number> {
    const [row] = await this.db
      .select({ total: sum(refunds.amountCents).mapWith(Number) })
      .from(refunds)
      .where(and(eq(refunds.orderId, orderId), eq(refunds.status, 'completed')));
    return row?.total ?? 0;
  }
}
