import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { bytea } from './custom-types.js';
import {
  ledgerAccountType,
  paymentMethodStatus,
  paymentMethodType,
  paymentStatus,
  payoutRecipient,
  payoutStatus,
  refundStatus,
} from './enums.js';
import { users } from './identity.js';
import { orders } from './orders.js';

export const paymentMethods = pgTable(
  'payment_methods',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: paymentMethodType('type').notNull(),
    /** Legacy plaintext (Restricted); NULLed on write, read as fallback only. */
    aeropayPaymentMethodRef: text('aeropay_payment_method_ref'),
    /** Legacy plaintext (Restricted); NULLed on write, read as fallback only. */
    bankName: text('bank_name'),
    /** Sealed Aeropay ref (context `payment_methods.aeropay_payment_method_ref_enc`). */
    aeropayPaymentMethodRefEnc: bytea('aeropay_payment_method_ref_enc'),
    /** HMAC blind index over the Aeropay ref for webhook equality lookup. */
    aeropayPaymentMethodRefHash: bytea('aeropay_payment_method_ref_hash'),
    /** Sealed bank name (context `payment_methods.bank_name_enc`). */
    bankNameEnc: bytea('bank_name_enc'),
    last4: text('last4'),
    isDefault: boolean('is_default').notNull().default(false),
    status: paymentMethodStatus('status').notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    index('payment_methods_user_idx')
      .on(table.userId)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex('payment_methods_one_default')
      .on(table.userId)
      .where(sql`${table.isDefault} = true AND ${table.deletedAt} IS NULL`),
    index('payment_methods_aeropay_ref_hash_idx')
      .on(table.aeropayPaymentMethodRefHash)
      .where(sql`${table.aeropayPaymentMethodRefHash} IS NOT NULL`),
  ],
);

export const paymentTransactions = pgTable(
  'payment_transactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'restrict' }),
    paymentMethodId: uuid('payment_method_id').references(() => paymentMethods.id),
    provider: text('provider').notNull(),
    providerRef: text('provider_ref').notNull(),
    amountCents: integer('amount_cents').notNull(),
    status: paymentStatus('status').notNull(),
    failureCode: text('failure_code'),
    failureReason: text('failure_reason'),
    initiatedAt: timestamp('initiated_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    authorizedAt: timestamp('authorized_at', { withTimezone: true, mode: 'date' }),
    settledAt: timestamp('settled_at', { withTimezone: true, mode: 'date' }),
    failedAt: timestamp('failed_at', { withTimezone: true, mode: 'date' }),
    canceledAt: timestamp('canceled_at', { withTimezone: true, mode: 'date' }),
    rawResponse: jsonb('raw_response'),
    /**
     * Ops review flag (0031). Raised when a payment fails after the vendor
     * accepted the order, or when a settlement could not be distributed
     * safely. Indexed partially so the review queue is a cheap scan.
     */
    reviewRequiredAt: timestamp('review_required_at', { withTimezone: true, mode: 'date' }),
    reviewReason: text('review_reason'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    unique('payment_transactions_provider_ref_uq').on(table.provider, table.providerRef),
    index('payment_transactions_order_idx').on(table.orderId),
    index('payment_transactions_review_idx')
      .on(table.reviewRequiredAt)
      .where(sql`${table.reviewRequiredAt} IS NOT NULL`),
  ],
);

/**
 * Double-entry ledger. Append-only — the API role has INSERT but not
 * UPDATE/DELETE on this table.
 */
export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id').references(() => orders.id),
    payoutId: uuid('payout_id'),
    refundId: uuid('refund_id'),
    accountType: ledgerAccountType('account_type').notNull(),
    accountRef: uuid('account_ref'),
    debitCents: integer('debit_cents').notNull().default(0),
    creditCents: integer('credit_cents').notNull().default(0),
    description: text('description').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'ledger_one_side_only',
      sql`(${table.debitCents} > 0 AND ${table.creditCents} = 0)
            OR (${table.creditCents} > 0 AND ${table.debitCents} = 0)`,
    ),
    check('ledger_nonneg', sql`${table.debitCents} >= 0 AND ${table.creditCents} >= 0`),
    index('ledger_order_idx')
      .on(table.orderId)
      .where(sql`${table.orderId} IS NOT NULL`),
    index('ledger_account_idx').on(table.accountType, table.accountRef, table.occurredAt),
    index('ledger_payout_idx')
      .on(table.payoutId)
      .where(sql`${table.payoutId} IS NOT NULL`),
  ],
);

export const payouts = pgTable(
  'payouts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    recipientType: payoutRecipient('recipient_type').notNull(),
    recipientId: uuid('recipient_id').notNull(),
    periodStart: date('period_start').notNull(),
    periodEnd: date('period_end').notNull(),
    grossCents: integer('gross_cents').notNull(),
    feesCents: integer('fees_cents').notNull().default(0),
    netCents: integer('net_cents').notNull(),
    aeropayPayoutRef: text('aeropay_payout_ref'),
    status: payoutStatus('status').notNull().default('pending'),
    scheduledFor: date('scheduled_for').notNull(),
    initiatedAt: timestamp('initiated_at', { withTimezone: true, mode: 'date' }),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
    failureReason: text('failure_reason'),
    /** Bank account of the first dispatch; retries reuse it (M-26, 0031). */
    dispatchBankAccountRef: text('dispatch_bank_account_ref'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    index('payouts_recipient_idx').on(table.recipientType, table.recipientId, table.periodEnd),
    index('payouts_status_idx').on(table.status, table.scheduledFor),
  ],
);

/**
 * Which payout paid which ledger entry (0031). The payout job pays every
 * unpaid entry for a recipient rather than a fixed day window, so a late
 * settlement is paid by the next run and negative nets carry forward. The
 * PRIMARY KEY on `ledger_entry_id` makes "paid at most once" a database
 * guarantee; a failed payout deletes its rows so the entries become unpaid
 * again. `ledger_entries` itself stays append-only.
 */
export const payoutLedgerAllocations = pgTable(
  'payout_ledger_allocations',
  {
    ledgerEntryId: uuid('ledger_entry_id')
      .primaryKey()
      .references(() => ledgerEntries.id, { onDelete: 'restrict' }),
    payoutId: uuid('payout_id')
      .notNull()
      .references(() => payouts.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [index('payout_ledger_allocations_payout_idx').on(table.payoutId)],
);

export const refunds = pgTable(
  'refunds',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'restrict' }),
    amountCents: integer('amount_cents').notNull(),
    reasonCode: text('reason_code').notNull(),
    reasonNotes: text('reason_notes'),
    initiatedBy: uuid('initiated_by')
      .notNull()
      .references(() => users.id),
    approvedBy: uuid('approved_by').references(() => users.id),
    providerRef: text('provider_ref'),
    status: refundStatus('status').notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
    /** Created by the failed-order reversal (H-10), not by staff (0031). */
    automatic: boolean('automatic').notNull().default(false),
    /**
     * Set when a finalize reached the provider call (0031). A pending refund
     * with this set was authorized and may be retried under `refund:<id>`.
     */
    finalizeAttemptedAt: timestamp('finalize_attempted_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    check('refunds_amount_positive', sql`${table.amountCents} > 0`),
    check(
      'refunds_separation_of_duties',
      sql`${table.initiatedBy} != ${table.approvedBy} OR ${table.approvedBy} IS NULL`,
    ),
    index('refunds_order_idx').on(table.orderId),
    uniqueIndex('refunds_one_open_automatic_uq')
      .on(table.orderId)
      .where(sql`${table.automatic} AND ${table.status} = 'pending'`),
    index('refunds_pending_retry_idx')
      .on(table.createdAt, table.id)
      .where(sql`${table.status} = 'pending'`),
  ],
);

export type PaymentMethodDbRow = typeof paymentMethods.$inferSelect;
export type PaymentMethodDbInsert = typeof paymentMethods.$inferInsert;
type PaymentMethodSealedColumns =
  | 'aeropayPaymentMethodRefEnc'
  | 'aeropayPaymentMethodRefHash'
  | 'bankNameEnc';
/** Public shape: refs are decrypted plaintext; sealed columns stay in the repo. */
export type PaymentMethod = Omit<PaymentMethodDbRow, PaymentMethodSealedColumns>;
export type NewPaymentMethod = Omit<PaymentMethodDbInsert, PaymentMethodSealedColumns>;
export type PaymentTransaction = typeof paymentTransactions.$inferSelect;
export type NewPaymentTransaction = typeof paymentTransactions.$inferInsert;
export type LedgerEntry = typeof ledgerEntries.$inferSelect;
export type NewLedgerEntry = typeof ledgerEntries.$inferInsert;
export type Payout = typeof payouts.$inferSelect;
export type NewPayout = typeof payouts.$inferInsert;
export type PayoutLedgerAllocation = typeof payoutLedgerAllocations.$inferSelect;
export type Refund = typeof refunds.$inferSelect;
export type NewRefund = typeof refunds.$inferInsert;
