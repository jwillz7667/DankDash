import { RepositoryError } from '@dankdash/types';
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { assertIsoDateForSealing, openColumn, sealColumn } from '../column-protection.js';
import { ENCRYPTION_CONTEXT } from '../encryption.js';
import {
  ageVerifications,
  complianceChecks,
  metrcTransactions,
  type AgeVerification,
  type AgeVerificationDbInsert,
  type AgeVerificationDbRow,
  type ComplianceCheck,
  type MetrcTransaction,
  type NewAgeVerification,
  type NewComplianceCheck,
  type NewMetrcTransaction,
} from '../schema/compliance.js';
import {
  type ComplianceCheckType,
  type MetrcStatus,
  type VerificationContext,
} from '../schema/enums.js';
import { orders } from '../schema/orders.js';
import { BaseRepository, newId } from './base.js';

export class ComplianceChecksRepository extends BaseRepository {
  /**
   * Records the outcome of a single compliance evaluation. The full payload —
   * including individual rule results — is stored in `details` so that an
   * auditor can later reconstruct exactly which rules ran and why.
   */
  async record(
    input: Omit<NewComplianceCheck, 'id'> & { readonly id?: string },
  ): Promise<ComplianceCheck> {
    const [row] = await this.db
      .insert(complianceChecks)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('compliance_checks insert returned no row');
    return row;
  }

  async listForSubject(
    subjectType: string,
    subjectId: string,
    limit = 50,
  ): Promise<readonly ComplianceCheck[]> {
    return this.db
      .select()
      .from(complianceChecks)
      .where(
        and(
          eq(complianceChecks.subjectType, subjectType),
          eq(complianceChecks.subjectId, subjectId),
        ),
      )
      .orderBy(desc(complianceChecks.performedAt))
      .limit(limit);
  }

  async latestForSubject(
    subjectType: string,
    subjectId: string,
    checkType: ComplianceCheckType,
  ): Promise<ComplianceCheck | null> {
    const [row] = await this.db
      .select()
      .from(complianceChecks)
      .where(
        and(
          eq(complianceChecks.subjectType, subjectType),
          eq(complianceChecks.subjectId, subjectId),
          eq(complianceChecks.checkType, checkType),
        ),
      )
      .orderBy(desc(complianceChecks.performedAt))
      .limit(1);
    return row ?? null;
  }
}

/**
 * Outcome writes on a claimed row are fenced on the claim's lease token.
 * A `null` return from any fenced write means the lease was lost (the row
 * was re-claimed by another tick or already settled) and the caller must
 * not assume its outcome was recorded.
 */
export interface MetrcRetryInput {
  readonly nextRetryAt: Date;
  readonly failureReason: string;
  readonly responsePayload?: unknown;
  /**
   * New value for `outcome_unknown_since`. Omit to leave it unchanged.
   * The worker passes the earliest ambiguous attempt time (so the lookup
   * window always covers the first POST that may have landed), or `null`
   * once it knows nothing is outstanding.
   */
  readonly outcomeUnknownSince?: Date | null;
}

export interface MetrcCreateIfAbsentResult {
  readonly row: MetrcTransaction | null;
  readonly created: boolean;
}

/**
 * First key of the two-key advisory lock taken per Metrc receipt id in
 * `markReconciled`. A fixed namespace keeps these locks from colliding
 * with single-key advisory locks taken elsewhere (push tokens, migrations).
 */
export const METRC_RECEIPT_LOCK_NAMESPACE = 734_201;

export class MetrcTransactionsRepository extends BaseRepository {
  async findById(id: string): Promise<MetrcTransaction | null> {
    const [row] = await this.db
      .select()
      .from(metrcTransactions)
      .where(eq(metrcTransactions.id, id))
      .limit(1);
    return row ?? null;
  }

  async findByOrderId(orderId: string): Promise<MetrcTransaction | null> {
    const [row] = await this.db
      .select()
      .from(metrcTransactions)
      .where(eq(metrcTransactions.orderId, orderId))
      .limit(1);
    return row ?? null;
  }

  async listByStatus(status: MetrcStatus, limit = 200): Promise<readonly MetrcTransaction[]> {
    return this.db
      .select()
      .from(metrcTransactions)
      .where(eq(metrcTransactions.status, status))
      .orderBy(metrcTransactions.createdAt)
      .limit(limit);
  }

  /**
   * Receipts the Metrc reconciliation cron compares against
   * `/sales/v2/receipts/active`. Returns every row that crossed Metrc
   * inside the window — `reported` rows we are still confirming and
   * `reconciled` rows we have already matched (so the cron is
   * idempotent and a re-run produces the same membership). Bounded by
   * `reportedAt`, not `createdAt`, because the cron compares against
   * Metrc's `lastModified` window.
   */
  async listReportedSince(since: Date, until: Date): Promise<readonly MetrcTransaction[]> {
    return this.db
      .select()
      .from(metrcTransactions)
      .where(
        and(
          inArray(metrcTransactions.status, ['reported', 'reconciled']),
          gte(metrcTransactions.reportedAt, since),
          lte(metrcTransactions.reportedAt, until),
        ),
      )
      .orderBy(asc(metrcTransactions.reportedAt));
  }

  /**
   * Rows already reconciled against any of the given Metrc receipt ids.
   * Reconciliation uses it so a receipt consumed by an earlier run (or by
   * a row outside the current window) is never paired with a second row.
   */
  async listByReceiptIds(receiptIds: readonly string[]): Promise<readonly MetrcTransaction[]> {
    if (receiptIds.length === 0) return [];
    return this.db
      .select()
      .from(metrcTransactions)
      .where(inArray(metrcTransactions.metrcReceiptId, [...receiptIds]));
  }

  /**
   * Rows for the given orders, in any status. Reconciliation uses it
   * before calling an upstream receipt "unexpected": a receipt carrying
   * `ExternalReceiptNumber = order id` may belong to a row that is still
   * pending after an ambiguous POST, or that went terminal `failed` even
   * though the POST landed (audit H-7).
   */
  async listByOrderIds(orderIds: readonly string[]): Promise<readonly MetrcTransaction[]> {
    if (orderIds.length === 0) return [];
    return this.db
      .select()
      .from(metrcTransactions)
      .where(inArray(metrcTransactions.orderId, [...orderIds]));
  }

  async create(
    input: Omit<NewMetrcTransaction, 'id'> & { readonly id?: string },
  ): Promise<MetrcTransaction> {
    const [row] = await this.db
      .insert(metrcTransactions)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('metrc_transactions insert returned no row');
    return row;
  }

  /**
   * Idempotent enqueue: `INSERT … ON CONFLICT (order_id) DO NOTHING`. Both
   * the API's post-commit listener and the workers' nightly anti-join
   * sweep go through here, so whichever runs second is a no-op instead of
   * a unique-violation error.
   */
  async createIfAbsent(
    input: Omit<NewMetrcTransaction, 'id'> & { readonly id?: string },
  ): Promise<MetrcCreateIfAbsentResult> {
    const [row] = await this.db
      .insert(metrcTransactions)
      .values({ ...input, id: input.id ?? newId() })
      .onConflictDoNothing({ target: metrcTransactions.orderId })
      .returning();
    if (row !== undefined) return { row, created: true };
    return { row: await this.findByOrderId(input.orderId), created: false };
  }

  /**
   * Anti-join: orders that represent a completed sale (status `delivered`,
   * or `disputed` with `delivered_at` set, since a dispute does not undo
   * the sale) and have no metrc_transactions row at all. Oldest first so a
   * backlog drains in delivery order.
   *
   * `deliveredAtOrAfter` / `deliveredBefore` split the sweep (audit H-8):
   * recent misses are enqueued for reporting, older ones are held for
   * manual review instead of being POSTed long after the sale.
   */
  async listCompletedSalesWithoutRow(
    limit: number,
    range: { readonly deliveredAtOrAfter?: Date; readonly deliveredBefore?: Date } = {},
  ): Promise<readonly string[]> {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RepositoryError(
        `listCompletedSalesWithoutRow: limit must be a positive integer, got ${String(limit)}`,
      );
    }
    const rows = await this.db
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(
          inArray(orders.status, ['delivered', 'disputed']),
          isNotNull(orders.deliveredAt),
          range.deliveredAtOrAfter === undefined
            ? undefined
            : gte(orders.deliveredAt, range.deliveredAtOrAfter),
          range.deliveredBefore === undefined
            ? undefined
            : lt(orders.deliveredAt, range.deliveredBefore),
          sql`NOT EXISTS (SELECT 1 FROM ${metrcTransactions} m WHERE m.order_id = ${orders.id})`,
        ),
      )
      .orderBy(asc(orders.deliveredAt))
      .limit(limit);
    return rows.map((r) => r.id);
  }

  /**
   * Claims the single oldest due `pending` row for this worker: locks it
   * with `FOR UPDATE SKIP LOCKED`, stamps a fresh `lease_token` and pushes
   * `next_retry_at` to `now + leaseMs`. The lease is taken at processing
   * time for exactly one row, so a long tick can no longer let the tail of
   * a batch lease expire while it is still queued behind earlier rows.
   *
   * The caller must settle the row with one of the fenced writes below
   * (passing the returned `leaseToken`) and must abort its Metrc call
   * before the lease elapses.
   */
  async claimNextDue(now: Date, leaseMs: number): Promise<MetrcTransaction | null> {
    if (!Number.isInteger(leaseMs) || leaseMs < 1) {
      throw new RepositoryError(
        `claimNextDue: leaseMs must be a positive integer, got ${String(leaseMs)}`,
      );
    }
    return this.db.transaction(async (tx) => {
      const [locked] = await tx
        .select({ id: metrcTransactions.id })
        .from(metrcTransactions)
        .where(
          and(eq(metrcTransactions.status, 'pending'), lte(metrcTransactions.nextRetryAt, now)),
        )
        .orderBy(asc(metrcTransactions.nextRetryAt))
        .limit(1)
        .for('update', { skipLocked: true });
      if (locked === undefined) return null;
      const [row] = await tx
        .update(metrcTransactions)
        .set({
          leaseToken: newId(),
          nextRetryAt: new Date(now.getTime() + leaseMs),
          updatedAt: now,
        })
        .where(eq(metrcTransactions.id, locked.id))
        .returning();
      return row ?? null;
    });
  }

  /**
   * Records a successful Metrc submission. Sets `status='reported'`,
   * `reportedAt`, and the raw response payload. Metrc's
   * `POST /sales/v2/receipts` returns 200 with an empty body and does
   * not echo the freshly-minted receipt id — discovery is the
   * reconciliation cron's job. Clears `failureReason`, the lease and the
   * unknown-outcome marker.
   */
  async markReported(
    id: string,
    leaseToken: string,
    responsePayload: unknown,
    reportedAt = new Date(),
  ): Promise<MetrcTransaction | null> {
    const [row] = await this.db
      .update(metrcTransactions)
      .set({
        status: 'reported',
        responsePayload,
        reportedAt,
        failureReason: null,
        leaseToken: null,
        outcomeUnknownSince: null,
        updatedAt: new Date(),
      })
      .where(this.fence(id, leaseToken))
      .returning();
    return row ?? null;
  }

  /**
   * Write-ahead marker for a POST: stamps `outcome_unknown_since` (keeping
   * an earlier value) before the request leaves the process. If the
   * worker dies between Metrc accepting the receipt and `markReported`,
   * the next attempt sees the marker and looks the receipt up instead of
   * POSTing a duplicate. Fenced; returns false if the lease is gone.
   */
  async markAttemptStarted(id: string, leaseToken: string, at: Date): Promise<boolean> {
    const rows = await this.db
      .update(metrcTransactions)
      .set({
        outcomeUnknownSince: sql`COALESCE(${metrcTransactions.outcomeUnknownSince}, ${at.toISOString()}::timestamptz)`,
        updatedAt: new Date(),
      })
      .where(this.fence(id, leaseToken))
      .returning({ id: metrcTransactions.id });
    return rows.length > 0;
  }

  /**
   * Records a transient Metrc failure and schedules the next attempt.
   * The row stays in `pending` — the backoff is encoded by pushing
   * `nextRetryAt` forward, not by flipping status. Increments
   * `retryCount` atomically so the worker's backoff-schedule lookup
   * sees the new attempt count on the next claim.
   */
  async scheduleRetry(
    id: string,
    leaseToken: string,
    input: MetrcRetryInput,
  ): Promise<MetrcTransaction | null> {
    const patch: Partial<NewMetrcTransaction> = {};
    if (input.responsePayload !== undefined) {
      patch.responsePayload = input.responsePayload;
    }
    const unknownSince =
      input.outcomeUnknownSince === undefined
        ? {}
        : { outcomeUnknownSince: input.outcomeUnknownSince };
    const [row] = await this.db
      .update(metrcTransactions)
      .set({
        ...patch,
        ...unknownSince,
        failureReason: input.failureReason,
        nextRetryAt: input.nextRetryAt,
        leaseToken: null,
        retryCount: sql`${metrcTransactions.retryCount} + 1`,
        updatedAt: new Date(),
      })
      .where(this.fence(id, leaseToken))
      .returning();
    return row ?? null;
  }

  /**
   * Terminal failure — the worker exhausted the backoff schedule, or
   * the Metrc response was non-retryable (4xx). Status flips to
   * `failed`; the worker escalates it (see `listUnescalatedFailed`).
   * Also increments `retryCount` so the value reflects total attempts
   * including the final one.
   */
  async markFailedTerminal(
    id: string,
    leaseToken: string,
    failureReason: string,
    responsePayload?: unknown,
  ): Promise<MetrcTransaction | null> {
    const patch: Partial<NewMetrcTransaction> = {};
    if (responsePayload !== undefined) {
      patch.responsePayload = responsePayload;
    }
    const [row] = await this.db
      .update(metrcTransactions)
      .set({
        ...patch,
        status: 'failed',
        failureReason,
        leaseToken: null,
        retryCount: sql`${metrcTransactions.retryCount} + 1`,
        updatedAt: new Date(),
      })
      .where(this.fence(id, leaseToken))
      .returning();
    return row ?? null;
  }

  /**
   * Terminal failures nobody has been told about yet, oldest first.
   * Rows whose last escalation attempt failed are skipped until their
   * `escalation_next_attempt_at` (see `deferEscalation`).
   */
  async listUnescalatedFailed(
    limit = 100,
    now: Date = new Date(),
  ): Promise<readonly MetrcTransaction[]> {
    return this.db
      .select()
      .from(metrcTransactions)
      .where(
        and(
          eq(metrcTransactions.status, 'failed'),
          isNull(metrcTransactions.escalatedAt),
          or(
            isNull(metrcTransactions.escalationNextAttemptAt),
            lte(metrcTransactions.escalationNextAttemptAt, now),
          ),
        ),
      )
      .orderBy(asc(metrcTransactions.updatedAt))
      .limit(limit);
  }

  /**
   * Records an escalation that could not be delivered: bumps
   * `escalation_attempts` and holds the row back until `nextAttemptAt`.
   * No-op (returns false) once the row was escalated.
   */
  async deferEscalation(id: string, nextAttemptAt: Date): Promise<boolean> {
    const rows = await this.db
      .update(metrcTransactions)
      .set({
        escalationAttempts: sql`${metrcTransactions.escalationAttempts} + 1`,
        escalationNextAttemptAt: nextAttemptAt,
      })
      .where(and(eq(metrcTransactions.id, id), isNull(metrcTransactions.escalatedAt)))
      .returning({ id: metrcTransactions.id });
    return rows.length > 0;
  }

  /**
   * Stamps `escalated_at` once. Returns false if another worker already
   * escalated the row, so the caller does not send a second alert.
   */
  async markEscalated(id: string, at: Date): Promise<boolean> {
    const rows = await this.db
      .update(metrcTransactions)
      .set({ escalatedAt: at, updatedAt: at })
      .where(and(eq(metrcTransactions.id, id), isNull(metrcTransactions.escalatedAt)))
      .returning({ id: metrcTransactions.id });
    return rows.length > 0;
  }

  /**
   * Records the outcome of the reconciliation cron matching a reported
   * row to an upstream Metrc receipt. Sets `status='reconciled'` and
   * stamps the Metrc-assigned receipt id onto the row.
   *
   * Each upstream receipt may be consumed by exactly one row. The guarded
   * UPDATE (`NOT EXISTS` another row holding the receipt) runs under a
   * transaction-scoped advisory lock keyed on the receipt id, so two
   * concurrent reconciliations (a manual rerun, a second replica) are
   * serialised: under READ COMMITTED the second UPDATE takes its snapshot
   * after the first committed and sees the holder. Returns null when the
   * guard (or a missing row) stops it.
   */
  async markReconciled(id: string, receiptId: string): Promise<MetrcTransaction | null> {
    if (receiptId.length === 0) {
      throw new RepositoryError('markReconciled: receiptId must be a non-empty string');
    }
    return this.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(${METRC_RECEIPT_LOCK_NAMESPACE}, hashtext(${receiptId}))`,
      );
      const [row] = await tx
        .update(metrcTransactions)
        .set({ status: 'reconciled', metrcReceiptId: receiptId, updatedAt: new Date() })
        .where(
          and(
            eq(metrcTransactions.id, id),
            sql`NOT EXISTS (SELECT 1 FROM ${metrcTransactions} other WHERE other.metrc_receipt_id = ${receiptId} AND other.id <> ${id})`,
          ),
        )
        .returning();
      return row ?? null;
    });
  }

  private fence(id: string, leaseToken: string): SQL | undefined {
    return and(
      eq(metrcTransactions.id, id),
      eq(metrcTransactions.leaseToken, leaseToken),
      eq(metrcTransactions.status, 'pending'),
    );
  }
}

/**
 * The ID-document DOB is Restricted (audit M-17): sealed into
 * `document_dob_value_enc`, legacy plaintext column cleared on write, read
 * back decrypted with the plaintext column as the pre-backfill fallback.
 */
function toPublicAgeVerification(row: AgeVerificationDbRow): AgeVerification {
  const { documentDobValueEnc, ...rest } = row;
  return {
    ...rest,
    documentDobValue: openColumn(
      documentDobValueEnc,
      rest.documentDobValue,
      ENCRYPTION_CONTEXT.AGE_VERIFICATION_DOCUMENT_DOB,
    ),
  };
}

function sealAgeVerificationWrite<
  T extends { readonly documentDobValue?: string | null | undefined },
>(
  input: T,
): Omit<T, 'documentDobValue'> &
  Pick<AgeVerificationDbInsert, 'documentDobValue' | 'documentDobValueEnc'> {
  const { documentDobValue, ...rest } = input;
  if (documentDobValue === undefined) return rest;
  assertIsoDateForSealing(documentDobValue, 'documentDobValue');
  return {
    ...rest,
    documentDobValue: null,
    documentDobValueEnc:
      sealColumn(documentDobValue, ENCRYPTION_CONTEXT.AGE_VERIFICATION_DOCUMENT_DOB) ?? null,
  };
}

export class AgeVerificationsRepository extends BaseRepository {
  async findById(id: string): Promise<AgeVerification | null> {
    const [row] = await this.db
      .select()
      .from(ageVerifications)
      .where(eq(ageVerifications.id, id))
      .limit(1);
    return row === undefined ? null : toPublicAgeVerification(row);
  }

  async findByProviderSessionId(
    provider: string,
    providerSessionId: string,
  ): Promise<AgeVerification | null> {
    const [row] = await this.db
      .select()
      .from(ageVerifications)
      .where(
        and(
          eq(ageVerifications.provider, provider),
          eq(ageVerifications.providerSessionId, providerSessionId),
        ),
      )
      .limit(1);
    return row === undefined ? null : toPublicAgeVerification(row);
  }

  async listForUser(userId: string, limit = 50): Promise<readonly AgeVerification[]> {
    const rows = await this.db
      .select()
      .from(ageVerifications)
      .where(eq(ageVerifications.userId, userId))
      .orderBy(desc(ageVerifications.createdAt))
      .limit(limit);
    return rows.map(toPublicAgeVerification);
  }

  /**
   * Latest passing verification for a user in a given context. Used at
   * delivery handoff to confirm a fresh ID scan exists for the order, and
   * by signup to detect a previously-completed KYC.
   */
  async latestPassed(
    userId: string,
    context: VerificationContext,
  ): Promise<AgeVerification | null> {
    const [row] = await this.db
      .select()
      .from(ageVerifications)
      .where(
        and(
          eq(ageVerifications.userId, userId),
          eq(ageVerifications.context, context),
          eq(ageVerifications.passed, true),
        ),
      )
      .orderBy(desc(ageVerifications.passedAt))
      .limit(1);
    return row === undefined ? null : toPublicAgeVerification(row);
  }

  async findForOrder(orderId: string): Promise<AgeVerification | null> {
    const [row] = await this.db
      .select()
      .from(ageVerifications)
      .where(and(eq(ageVerifications.orderId, orderId), eq(ageVerifications.passed, true)))
      .orderBy(desc(ageVerifications.passedAt))
      .limit(1);
    return row === undefined ? null : toPublicAgeVerification(row);
  }

  async record(
    input: Omit<NewAgeVerification, 'id'> & { readonly id?: string },
  ): Promise<AgeVerification> {
    const [row] = await this.db
      .insert(ageVerifications)
      .values({ ...sealAgeVerificationWrite(input), id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('age_verifications insert returned no row');
    return toPublicAgeVerification(row);
  }

  /**
   * Failed verification attempts recorded against one order in one
   * context. Each provider session leaves exactly one row (unique on the
   * provider session id) holding its latest outcome: a `resubmission` /
   * `expired` row is rewritten by that session's final decision (see
   * `recordDecision`), so a session that ends approved stops counting. The
   * door ID-scan attempt cap (audit M-24) reads this count server-side;
   * served by `age_verifications_order_idx`.
   */
  async countFailedForOrder(orderId: string, context: VerificationContext): Promise<number> {
    const [row] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(ageVerifications)
      .where(
        and(
          eq(ageVerifications.orderId, orderId),
          eq(ageVerifications.context, context),
          eq(ageVerifications.passed, false),
        ),
      );
    return row?.count ?? 0;
  }

  /**
   * Idempotent variant for webhook receivers. Veriff retries on 5xx and
   * may deliver the same verification outcome more than once; the unique
   * constraint on (provider, provider_session_id) makes the second
   * INSERT a no-op. Returns the existing row when a conflict happens so
   * the caller doesn't need a second SELECT.
   */
  async recordIdempotent(
    input: Omit<NewAgeVerification, 'id'> & { readonly id?: string },
  ): Promise<AgeVerification> {
    const [inserted] = await this.db
      .insert(ageVerifications)
      .values({ ...sealAgeVerificationWrite(input), id: input.id ?? newId() })
      .onConflictDoNothing({
        target: [ageVerifications.provider, ageVerifications.providerSessionId],
      })
      .returning();
    if (inserted !== undefined) return toPublicAgeVerification(inserted);
    const existing = await this.findByProviderSessionId(input.provider, input.providerSessionId);
    if (existing === null) {
      throw new RepositoryError(
        'age_verifications conflict resolved to no row — schema invariant violated',
      );
    }
    return existing;
  }

  /**
   * Record one provider decision for a verification session (audit C-4).
   *
   * Same idempotency key as `recordIdempotent` (provider, provider session
   * id), with one difference: a row written by a non-final decision
   * (`decisionFinal = false`: Veriff `resubmission` / `expired`, which keep
   * the verification id open) is overwritten by the next decision for that
   * session, so the session's final outcome, its `passed_at` and the
   * document DOB land on the row. A final row is never rewritten: a repeat
   * or contradicting delivery after a final decision leaves it as it is.
   * The conditional `ON CONFLICT ... DO UPDATE ... WHERE` is atomic, so two
   * concurrent deliveries for one session cannot both rewrite it.
   *
   * Returns the row as it stands after the call.
   */
  async recordDecision(
    input: Omit<NewAgeVerification, 'id' | 'decisionFinal'> & {
      readonly id?: string;
      readonly decisionFinal: boolean;
    },
  ): Promise<AgeVerification> {
    // The document DOB is Restricted (migration 0034, M-17): both the insert
    // and the DO UPDATE overwrite carry it sealed and clear the plaintext.
    const sealed = sealAgeVerificationWrite({
      ...input,
      documentDobValue: input.documentDobValue ?? null,
    });
    const [written] = await this.db
      .insert(ageVerifications)
      .values({ ...sealed, id: input.id ?? newId() })
      .onConflictDoUpdate({
        target: [ageVerifications.provider, ageVerifications.providerSessionId],
        set: {
          passed: input.passed,
          passedAt: input.passedAt ?? null,
          failureReason: input.failureReason ?? null,
          documentDobValue: null,
          documentDobValueEnc: sealed.documentDobValueEnc ?? null,
          decisionFinal: input.decisionFinal,
        },
        where: eq(ageVerifications.decisionFinal, false),
      })
      .returning();
    if (written !== undefined) return toPublicAgeVerification(written);
    const existing = await this.findByProviderSessionId(input.provider, input.providerSessionId);
    if (existing === null) {
      throw new RepositoryError(
        'age_verifications conflict resolved to no row — schema invariant violated',
      );
    }
    return existing;
  }
}
