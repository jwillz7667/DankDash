/**
 * Metrc reconciliation worker — Phase 11.4, hardened by the 2026-12-02
 * audit (H-7, H-8, H-9, M-27).
 *
 * Runs nightly (see scheduler.ts). Each run:
 *
 *   0. Backfill (audit H-8): every completed sale (`delivered`, or
 *      `disputed` with `delivered_at`) that has no metrc_transactions row
 *      gets one, through the same idempotent enqueue the API listener
 *      uses. A row created here means the post-commit listener missed the
 *      order; it is logged at error level and counted. Only sales
 *      delivered within `backfillMaxAgeHours` are enqueued for reporting;
 *      older ones (history from before Metrc was enabled, a long outage)
 *      get a `failed` row held for manual review, which the escalation
 *      path emails, instead of being POSTed to the state automatically.
 *
 *   1. For every active dispensary with a provisioned Metrc key, list the
 *      receipts Metrc modified in the window, both `active` and `inactive`
 *      (a finalized receipt leaves the active list). The client pages the
 *      v2 envelope and slices the window into 24h requests (audit M-27).
 *
 *   2. Match local `reported`/`reconciled` rows to receipts (audit H-7):
 *      exact match on `ExternalReceiptNumber = order id` first, for every
 *      row, then content matches (same lines and sales time) for the
 *      rest. Each receipt is consumed by at most one row, and a receipt
 *      already reconciled by any row in the database is never reused.
 *
 *   3. Discrepancies:
 *        - `missing_upstream`: a `reported` row older than
 *          `discrepancyAfterHours` with no receipt.
 *        - `unexpected_upstream`: a receipt no row consumed or holds and
 *          whose ExternalReceiptNumber names no order we have a row for.
 *        - `failed_but_present_upstream`: a receipt names an order whose
 *          row went terminal `failed` (or is pending with no ambiguous
 *          attempt outstanding): Metrc has the sale but our record says
 *          it was never reported. Needs a human to correct the row.
 *      A receipt naming a pending row with an ambiguous attempt
 *      outstanding is left to the reporting job's lookup, and one naming a
 *      `reported` row outside the window is reconciled to it (audit H-7).
 *        - `receipt_id_mismatch`: a `reconciled` row whose stored receipt
 *          is not the one Metrc now shows for the order.
 *        - `duplicate_upstream`: more than one receipt carries the same
 *          order id (a double POST).
 *
 *   4. Escalation (audit H-9): each dispensary with discrepancies gets a
 *      `vendor.metrc.reconciliation_discrepancy` email to its owners and
 *      managers and to platform admins, and every discrepancy is counted
 *      in `metrc_reconciliation_discrepancies_total{kind}`.
 *
 * Per-dispensary errors are logged and isolated; one bad dispensary never
 * blocks the rest of the run.
 */
import { type Logger } from '@dankdash/config';
import {
  type DispensariesRepository,
  type Dispensary,
  type EncryptionService,
  type MetrcTransaction,
  type MetrcTransactionsRepository,
  type Order,
  type OrderItemsRepository,
  type OrdersRepository,
  ENCRYPTION_CONTEXT,
} from '@dankdash/db';
import { type MetrcClient, type MetrcReceipt } from '@dankdash/metrc';
import { ExternalServiceError, ValidationError } from '@dankdash/types';
import {
  NOOP_METRC_METRICS,
  type MetrcDiscrepancyKind,
  type MetrcMetrics,
} from '../../instrumentation/metrc-metrics.js';
import { type MetrcAlertNotifier } from '../metrc-shared/escalation.js';
import {
  ReceiptBuildError,
  buildTransactions,
  findReceiptFor,
  matchReceipt,
  type ExpectedReceipt,
} from '../metrc-shared/receipt-matching.js';

/**
 * How far back to look for receipts on each run. Seven days: a row must
 * be re-examined on several nightly runs before it falls out of the
 * window. The Metrc client splits this into seven 24h requests.
 */
export const DEFAULT_WINDOW_DAYS = 7;

/** Slack before a `reported` row with no receipt becomes `missing_upstream`. */
export const DEFAULT_DISCREPANCY_AFTER_HOURS = 24;

/** Clock-skew pad applied to the Metrc `LastModified` window. */
export const METRC_WINDOW_SKEW_MS = 5 * 60_000;

/** Upper bound on rows the nightly backfill creates in one run. */
export const DEFAULT_BACKFILL_LIMIT = 500;

/**
 * Oldest sale the backfill reports automatically (audit H-8). A missed
 * enqueue is normally caught by the next nightly run; 72 h also covers a
 * weekend outage. Anything older is held for manual review.
 */
export const DEFAULT_BACKFILL_MAX_AGE_HOURS = 72;

/** failure_reason prefix on rows the backfill held instead of enqueuing. */
export const BACKFILL_HELD_REASON_PREFIX = 'held for manual review';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface MetrcReconciliationJobDeps {
  readonly metricTransactions: MetrcTransactionsRepository;
  readonly orders: OrdersRepository;
  readonly orderItems: OrderItemsRepository;
  readonly dispensaries: DispensariesRepository;
  readonly metrc: MetrcClient;
  readonly encryption: EncryptionService;
  readonly logger: Logger;
  readonly notifier?: MetrcAlertNotifier;
  readonly metrics?: MetrcMetrics;
  /** Override the 7-day window. Production should leave this default. */
  readonly windowDays?: number;
  /** Override the 24h slack before flagging as missing upstream. */
  readonly discrepancyAfterHours?: number;
  readonly backfillLimit?: number;
  /** Override the 72 h automatic-backfill cutoff. */
  readonly backfillMaxAgeHours?: number;
}

export interface MetrcReconciliationJobInput {
  readonly now: Date;
  readonly deps: MetrcReconciliationJobDeps;
}

export type DiscrepancyKind = MetrcDiscrepancyKind;

export interface MetrcReconciliationDiscrepancy {
  readonly kind: DiscrepancyKind;
  readonly dispensaryId: string;
  readonly metrcTransactionId?: string;
  readonly orderId?: string;
  readonly upstreamReceiptId?: number;
  readonly upstreamReceiptNumber?: string;
  /** Free-form context for the log line. */
  readonly detail: string;
}

export interface MetrcReconciliationJobSummary {
  /** Rows created by the nightly anti-join backfill. */
  readonly backfilled: number;
  /** Completed sales older than the cutoff, held as `failed` for manual review. */
  readonly backfillHeld: number;
  readonly dispensariesProcessed: number;
  readonly dispensariesSkipped: number;
  /** Rows flipped from `reported` → `reconciled` this run. */
  readonly reconciled: number;
  /** Rows already `reconciled` that still agree with Metrc — no write. */
  readonly alreadyReconciled: number;
  readonly missingUpstream: number;
  /** Receipts naming an order whose row says it was never reported. */
  readonly failedButPresentUpstream: number;
  readonly unexpectedUpstream: number;
  readonly receiptIdMismatches: number;
  readonly duplicateUpstream: number;
  /** Dispensaries whose run threw (Metrc 5xx, decrypt fail, etc.). */
  readonly errors: number;
  readonly discrepancies: readonly MetrcReconciliationDiscrepancy[];
}

interface PerDispensaryOutcome {
  readonly reconciled: number;
  readonly alreadyReconciled: number;
  readonly discrepancies: readonly MetrcReconciliationDiscrepancy[];
}

export async function runMetrcReconciliationJob(
  input: MetrcReconciliationJobInput,
): Promise<MetrcReconciliationJobSummary> {
  const { now, deps } = input;
  const windowDays = deps.windowDays ?? DEFAULT_WINDOW_DAYS;
  const discrepancyAfterHours = deps.discrepancyAfterHours ?? DEFAULT_DISCREPANCY_AFTER_HOURS;
  const metrics = deps.metrics ?? NOOP_METRC_METRICS;
  const log = deps.logger.child({ job: 'metrc-reconciliation' });

  if (!Number.isFinite(windowDays) || windowDays < 1) {
    throw new ValidationError(`windowDays must be a positive number, got ${String(windowDays)}`, {
      windowDays,
    });
  }
  if (!Number.isFinite(discrepancyAfterHours) || discrepancyAfterHours < 0) {
    throw new ValidationError(
      `discrepancyAfterHours must be a non-negative number, got ${String(discrepancyAfterHours)}`,
      { discrepancyAfterHours },
    );
  }

  const backfillMaxAgeHours = deps.backfillMaxAgeHours ?? DEFAULT_BACKFILL_MAX_AGE_HOURS;
  if (!Number.isFinite(backfillMaxAgeHours) || backfillMaxAgeHours <= 0) {
    throw new ValidationError(
      `backfillMaxAgeHours must be a positive number, got ${String(backfillMaxAgeHours)}`,
      { backfillMaxAgeHours },
    );
  }
  const backfillCutoff = new Date(now.getTime() - backfillMaxAgeHours * 60 * 60_000);
  const { created: backfilled, held: backfillHeld } = await backfillMissingRows(
    deps,
    log,
    backfillCutoff,
  );

  const windowEnd = now;
  const windowStart = new Date(windowEnd.getTime() - windowDays * 24 * 60 * 60_000);

  const allLocalRows = await deps.metricTransactions.listReportedSince(windowStart, windowEnd);
  const ordersByOrderId = await loadOrders(deps.orders, [
    ...new Set(allLocalRows.map((r) => r.orderId)),
  ]);
  const rowsByDispensaryId = groupRowsByDispensary(allLocalRows, ordersByOrderId);

  const dispensaries = await deps.dispensaries.listActive();
  let dispensariesProcessed = 0;
  let dispensariesSkipped = 0;
  let errors = 0;
  let totalReconciled = 0;
  let totalAlreadyReconciled = 0;
  const aggregateDiscrepancies: MetrcReconciliationDiscrepancy[] = [];

  for (const dispensary of dispensaries) {
    if (dispensary.metrcApiKeyEnc === null) {
      log.debug(
        { dispensaryId: dispensary.id, event: 'metrc.reconcile.skipped_no_credential' },
        'reconciliation skipped: dispensary has no metrc credential',
      );
      dispensariesSkipped += 1;
      continue;
    }

    const localRows = rowsByDispensaryId.get(dispensary.id) ?? [];
    try {
      const outcome = await reconcileDispensary({
        dispensary,
        localRows,
        ordersByOrderId,
        now,
        windowStart,
        windowEnd,
        discrepancyAfterHours,
        deps,
        log,
      });
      dispensariesProcessed += 1;
      totalReconciled += outcome.reconciled;
      totalAlreadyReconciled += outcome.alreadyReconciled;
      aggregateDiscrepancies.push(...outcome.discrepancies);
      if (outcome.discrepancies.length > 0) {
        await escalateDiscrepancies(dispensary.id, outcome.discrepancies, deps, metrics, log);
      }
    } catch (err) {
      errors += 1;
      log.error(
        {
          dispensaryId: dispensary.id,
          err: err instanceof Error ? err.message : String(err),
          event: 'metrc.reconcile.dispensary_failed',
        },
        'reconciliation failed for dispensary',
      );
    }
  }

  for (const discrepancy of aggregateDiscrepancies) {
    metrics.discrepancy(discrepancy.kind);
    log.error(
      {
        event: 'metrc.reconcile.discrepancy',
        kind: discrepancy.kind,
        dispensaryId: discrepancy.dispensaryId,
        metrcTransactionId: discrepancy.metrcTransactionId,
        orderId: discrepancy.orderId,
        upstreamReceiptId: discrepancy.upstreamReceiptId,
        upstreamReceiptNumber: discrepancy.upstreamReceiptNumber,
        detail: discrepancy.detail,
      },
      'metrc reconciliation discrepancy',
    );
  }

  const count = (kind: DiscrepancyKind): number =>
    aggregateDiscrepancies.filter((d) => d.kind === kind).length;

  const summary: MetrcReconciliationJobSummary = {
    backfilled,
    backfillHeld,
    dispensariesProcessed,
    dispensariesSkipped,
    reconciled: totalReconciled,
    alreadyReconciled: totalAlreadyReconciled,
    missingUpstream: count('missing_upstream'),
    failedButPresentUpstream: count('failed_but_present_upstream'),
    unexpectedUpstream: count('unexpected_upstream'),
    receiptIdMismatches: count('receipt_id_mismatch'),
    duplicateUpstream: count('duplicate_upstream'),
    errors,
    discrepancies: aggregateDiscrepancies,
  };

  log.info({ summary }, 'metrc reconciliation run complete');
  return summary;
}

/**
 * Anti-join backfill (audit H-8). Errors per order are isolated; a failed
 * insert is retried by the next nightly run.
 *
 * Sales delivered at or after `cutoff` are enqueued `pending` for the
 * reporting job. Older ones get a `failed` row instead: the escalation
 * path emails it for manual review, and the anti-join stops returning the
 * order, so a long-past sale (possibly already handled out of band) is
 * never POSTed to the state automatically. An operator who decides to
 * report it resets the row to `pending`.
 */
async function backfillMissingRows(
  deps: MetrcReconciliationJobDeps,
  log: Logger,
  cutoff: Date,
): Promise<{ readonly created: number; readonly held: number }> {
  const limit = deps.backfillLimit ?? DEFAULT_BACKFILL_LIMIT;
  const recent = await deps.metricTransactions.listCompletedSalesWithoutRow(limit, {
    deliveredAtOrAfter: cutoff,
  });
  const stale = await deps.metricTransactions.listCompletedSalesWithoutRow(limit, {
    deliveredBefore: cutoff,
  });
  let created = 0;
  let held = 0;
  const enqueue = async (orderId: string, hold: boolean): Promise<void> => {
    try {
      const items = await deps.orderItems.listForOrder(orderId);
      const packageTags = items
        .map((item) => item.metrcPackageTag)
        .filter((tag): tag is string => tag !== null);
      const result = await deps.metricTransactions.createIfAbsent(
        hold
          ? {
              orderId,
              packageTags,
              status: 'failed',
              failureReason: `${BACKFILL_HELD_REASON_PREFIX}: sale delivered before ${cutoff.toISOString()} had no Metrc row; not reported automatically`,
            }
          : { orderId, packageTags, status: 'pending' },
      );
      if (!result.created) return;
      if (hold) {
        held += 1;
        log.error(
          { event: 'metrc.backfill.held', orderId, metrcTransactionId: result.row?.id },
          'metrc backfill: completed sale older than the backfill window had no row; held for manual review',
        );
      } else {
        created += 1;
        log.error(
          { event: 'metrc.backfill.created', orderId, metrcTransactionId: result.row?.id },
          'metrc backfill: completed sale had no metrc_transactions row; enqueued now',
        );
      }
    } catch (err) {
      log.error(
        {
          event: 'metrc.backfill.failed',
          orderId,
          err: err instanceof Error ? err.message : String(err),
        },
        'metrc backfill: failed to enqueue completed sale; next run retries',
      );
    }
  };
  for (const orderId of recent) await enqueue(orderId, false);
  for (const orderId of stale) await enqueue(orderId, true);
  return { created, held };
}

async function escalateDiscrepancies(
  dispensaryId: string,
  discrepancies: readonly MetrcReconciliationDiscrepancy[],
  deps: MetrcReconciliationJobDeps,
  metrics: MetrcMetrics,
  log: Logger,
): Promise<void> {
  if (deps.notifier === undefined) return;
  try {
    await deps.notifier.reconciliationDiscrepancies({
      dispensaryId,
      kinds: [...new Set(discrepancies.map((d) => d.kind))].sort(),
      discrepancyCount: discrepancies.length,
    });
    metrics.escalation('discrepancy', 'sent');
  } catch (err) {
    metrics.escalation('discrepancy', 'failed');
    log.error(
      {
        event: 'metrc.reconcile.escalation_failed',
        dispensaryId,
        err: err instanceof Error ? err.message : String(err),
      },
      'reconciliation: failed to escalate discrepancies',
    );
  }
}

interface ReconcileDispensaryArgs {
  readonly dispensary: Dispensary;
  readonly localRows: readonly MetrcTransaction[];
  readonly ordersByOrderId: ReadonlyMap<string, Order>;
  readonly now: Date;
  readonly windowStart: Date;
  readonly windowEnd: Date;
  readonly discrepancyAfterHours: number;
  readonly deps: MetrcReconciliationJobDeps;
  readonly log: Logger;
}

async function reconcileDispensary(args: ReconcileDispensaryArgs): Promise<PerDispensaryOutcome> {
  const { dispensary, localRows, now, windowStart, windowEnd, discrepancyAfterHours, deps, log } =
    args;

  if (dispensary.metrcApiKeyEnc === null) {
    throw new ValidationError(
      `reconcileDispensary called for dispensary ${dispensary.id} without a metrc credential`,
      { dispensaryId: dispensary.id },
    );
  }

  let userKey: string;
  try {
    userKey = deps.encryption.decryptString(
      dispensary.metrcApiKeyEnc,
      ENCRYPTION_CONTEXT.DISPENSARY_METRC_API_KEY,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ExternalServiceError(
      'metrc',
      `metrc credential decrypt failed: ${message}`,
      { dispensaryId: dispensary.id },
      err,
    );
  }

  const window = {
    lastModifiedStart: new Date(windowStart.getTime() - METRC_WINDOW_SKEW_MS),
    lastModifiedEnd: new Date(windowEnd.getTime() + METRC_WINDOW_SKEW_MS),
    licenseNumber: dispensary.licenseNumber,
    userKey,
  };
  const active = await deps.metrc.listActiveReceipts(window);
  const inactive = await deps.metrc.listInactiveReceipts(window);
  const upstreamById = new Map<number, MetrcReceipt>();
  for (const receipt of [...active, ...inactive]) upstreamById.set(receipt.id, receipt);
  const upstream = [...upstreamById.values()];

  log.debug(
    {
      dispensaryId: dispensary.id,
      localCount: localRows.length,
      upstreamCount: upstream.length,
      windowStart: window.lastModifiedStart.toISOString(),
      windowEnd: window.lastModifiedEnd.toISOString(),
    },
    'reconciliation: fetched local + upstream',
  );

  // Receipts some row in the database already holds, inside or outside
  // this window. They are never handed to another row.
  const held = await deps.metricTransactions.listByReceiptIds(upstream.map((r) => String(r.id)));
  const heldBy = new Map<number, string>();
  for (const row of held) {
    if (row.metrcReceiptId !== null) heldBy.set(Number(row.metrcReceiptId), row.id);
  }
  const consumed = new Set<number>(heldBy.keys());

  const discrepancies: MetrcReconciliationDiscrepancy[] = [];
  let reconciled = 0;
  let alreadyReconciled = 0;

  const byExternal = new Map<string, MetrcReceipt[]>();
  for (const receipt of upstream) {
    if (receipt.externalReceiptNumber === null) continue;
    const list = byExternal.get(receipt.externalReceiptNumber) ?? [];
    list.push(receipt);
    byExternal.set(receipt.externalReceiptNumber, list);
  }

  const flagDuplicates = (row: MetrcTransaction, extras: readonly MetrcReceipt[]): void => {
    for (const extra of extras) {
      consumed.add(extra.id);
      discrepancies.push({
        kind: 'duplicate_upstream',
        dispensaryId: dispensary.id,
        metrcTransactionId: row.id,
        orderId: row.orderId,
        upstreamReceiptId: extra.id,
        upstreamReceiptNumber: extra.receiptNumber,
        detail: `more than one Metrc receipt carries order ${row.orderId}; receipt ${extra.receiptNumber} is a duplicate and needs a void`,
      });
    }
  };

  // Rows already reconciled: confirm or flag, and keep their receipt out
  // of everyone else's reach.
  const pendingRows: MetrcTransaction[] = [];
  for (const row of localRows) {
    if (row.status !== 'reconciled') {
      pendingRows.push(row);
      continue;
    }
    const stored = row.metrcReceiptId === null ? null : Number(row.metrcReceiptId);
    const external = byExternal.get(row.orderId) ?? [];
    if (external.length === 0 || (stored !== null && external.some((r) => r.id === stored))) {
      alreadyReconciled += 1;
      flagDuplicates(
        row,
        external.filter((r) => r.id !== stored),
      );
      continue;
    }
    const [current, ...extras] = external;
    if (current !== undefined) {
      consumed.add(current.id);
      discrepancies.push({
        kind: 'receipt_id_mismatch',
        dispensaryId: dispensary.id,
        metrcTransactionId: row.id,
        orderId: row.orderId,
        upstreamReceiptId: current.id,
        upstreamReceiptNumber: current.receiptNumber,
        detail: `row reconciled against receipt_id=${row.metrcReceiptId ?? 'null'} but Metrc shows receipt_id=${String(current.id)} for this order`,
      });
    }
    flagDuplicates(row, extras);
  }

  // Expected receipts for the rows still to match.
  const expectations = new Map<string, ExpectedReceipt>();
  for (const row of pendingRows) {
    const expected = await expectedReceiptFor(row, args.ordersByOrderId, deps);
    if (expected !== null) expectations.set(row.id, expected);
  }

  const assign = async (row: MetrcTransaction, receipt: MetrcReceipt): Promise<boolean> => {
    consumed.add(receipt.id);
    const updated = await deps.metricTransactions.markReconciled(row.id, String(receipt.id));
    if (updated === null) {
      log.warn(
        { metrcTransactionId: row.id, upstreamReceiptId: receipt.id },
        'reconciliation: receipt already held by another row; not reassigned',
      );
      return false;
    }
    reconciled += 1;
    log.info(
      {
        event: 'metrc.reconcile.matched',
        dispensaryId: dispensary.id,
        metrcTransactionId: row.id,
        orderId: row.orderId,
        upstreamReceiptId: receipt.id,
        upstreamReceiptNumber: receipt.receiptNumber,
      },
      'reconciled local row to upstream receipt',
    );
    return true;
  };

  // Pass 1: exact ExternalReceiptNumber matches for every row, so a
  // content match in pass 2 can never take a receipt that names its order.
  const unmatched: MetrcTransaction[] = [];
  for (const row of pendingRows) {
    const external = (byExternal.get(row.orderId) ?? []).filter((r) => !consumed.has(r.id));
    const [first, ...extras] = external;
    if (first !== undefined && (await assign(row, first))) {
      flagDuplicates(row, extras);
      continue;
    }
    unmatched.push(row);
  }

  // Pass 2: content matches for receipts without an external number.
  for (const row of unmatched) {
    const expected = expectations.get(row.id);
    const match = expected === undefined ? null : findReceiptFor(expected, upstream, consumed);
    if (match !== null && (await assign(row, match.receipt))) continue;

    const reportedAt = row.reportedAt;
    const slackMs = discrepancyAfterHours * 60 * 60_000;
    if (reportedAt !== null && now.getTime() - reportedAt.getTime() >= slackMs) {
      discrepancies.push({
        kind: 'missing_upstream',
        dispensaryId: dispensary.id,
        metrcTransactionId: row.id,
        orderId: row.orderId,
        detail: `row reported_at=${reportedAt.toISOString()} (${formatDurationHours(now.getTime() - reportedAt.getTime())} ago) but no Metrc receipt matches the order`,
      });
    }
  }

  // Receipts still unclaimed may name an order whose row is outside this
  // run's `reported`/`reconciled` window: a pending row after an
  // ambiguous POST, a row that went terminal `failed` although the POST
  // landed, or a `reported` row older than the window (audit H-7). Only
  // receipts naming none of our rows are "unexpected".
  const leftover = upstream.filter((r) => !consumed.has(r.id));
  const namedOrderIds = [
    ...new Set(
      leftover
        .map((r) => r.externalReceiptNumber)
        .filter((n): n is string => n !== null && UUID_PATTERN.test(n)),
    ),
  ];
  const rowsByOrderId = new Map<string, MetrcTransaction>();
  for (const row of await deps.metricTransactions.listByOrderIds(namedOrderIds)) {
    rowsByOrderId.set(row.orderId, row);
  }

  for (const receipt of leftover) {
    if (consumed.has(receipt.id)) continue;
    const owner =
      receipt.externalReceiptNumber === null
        ? undefined
        : rowsByOrderId.get(receipt.externalReceiptNumber);
    if (owner !== undefined) {
      const ownedDiscrepancy = await classifyOwnedReceipt(owner, receipt);
      consumed.add(receipt.id);
      if (ownedDiscrepancy !== null) discrepancies.push(ownedDiscrepancy);
      continue;
    }
    discrepancies.push({
      kind: 'unexpected_upstream',
      dispensaryId: dispensary.id,
      upstreamReceiptId: receipt.id,
      upstreamReceiptNumber: receipt.receiptNumber,
      detail: `upstream receipt ${receipt.receiptNumber} (id=${String(receipt.id)}) matches no DankDash order — possible out-of-band POST`,
    });
  }

  /**
   * Decides what a receipt naming one of our rows (outside the window)
   * means. Returns the discrepancy to report, or null when nothing is
   * wrong.
   */
  async function classifyOwnedReceipt(
    row: MetrcTransaction,
    receipt: MetrcReceipt,
  ): Promise<MetrcReconciliationDiscrepancy | null> {
    const base = {
      dispensaryId: dispensary.id,
      metrcTransactionId: row.id,
      orderId: row.orderId,
      upstreamReceiptId: receipt.id,
      upstreamReceiptNumber: receipt.receiptNumber,
    };
    switch (row.status) {
      case 'reported':
        // Reported before the window: the normal reconcile, just late.
        await assign(row, receipt);
        return null;
      case 'reconciled':
        // Holds a different receipt (its own would have been consumed
        // above): Metrc has two receipts for one order.
        return {
          kind: 'duplicate_upstream',
          ...base,
          detail: `order ${row.orderId} is reconciled to receipt_id=${row.metrcReceiptId ?? 'null'} but Metrc also holds receipt ${receipt.receiptNumber}; one needs a void`,
        };
      case 'pending':
        if (row.outcomeUnknownSince !== null) {
          // An ambiguous POST landed; the reporting job's lookup will
          // find this receipt and mark the row reported without a
          // second POST. Nothing for a human to do.
          log.info(
            {
              event: 'metrc.reconcile.pending_recovery',
              metrcTransactionId: row.id,
              orderId: row.orderId,
              upstreamReceiptId: receipt.id,
            },
            'reconciliation: receipt for a pending row with an ambiguous attempt; left to the reporting job',
          );
          return null;
        }
        return {
          kind: 'failed_but_present_upstream',
          ...base,
          detail: `row is pending with no outstanding attempt but Metrc already holds receipt ${receipt.receiptNumber} for order ${row.orderId}; the next POST would duplicate it`,
        };
      case 'failed':
        return {
          kind: 'failed_but_present_upstream',
          ...base,
          detail: `row failed terminal (${row.failureReason ?? 'no reason'}) but Metrc holds receipt ${receipt.receiptNumber} for order ${row.orderId}; correct the row and disregard the failure alert`,
        };
    }
  }

  return { reconciled, alreadyReconciled, discrepancies };
}

/**
 * The receipt we expect Metrc to hold for a row: built from the order's
 * delivered time and line items. Returns null when the order or its lines
 * are unusable; such a row can still match by ExternalReceiptNumber.
 */
async function expectedReceiptFor(
  row: MetrcTransaction,
  ordersByOrderId: ReadonlyMap<string, Order>,
  deps: MetrcReconciliationJobDeps,
): Promise<ExpectedReceipt | null> {
  const order = ordersByOrderId.get(row.orderId);
  if (order?.deliveredAt === null || order === undefined) return null;
  const lines = buildTransactions(await deps.orderItems.listForOrder(row.orderId));
  if (lines instanceof ReceiptBuildError) return null;
  return { orderId: order.id, salesDateTime: order.deliveredAt, lines };
}

async function loadOrders(
  ordersRepo: OrdersRepository,
  ids: readonly string[],
): Promise<Map<string, Order>> {
  const rows = await ordersRepo.findManyByIds(ids);
  const byId = new Map<string, Order>();
  for (const row of rows) {
    byId.set(row.id, row);
  }
  return byId;
}

function groupRowsByDispensary(
  rows: readonly MetrcTransaction[],
  ordersByOrderId: ReadonlyMap<string, Order>,
): Map<string, MetrcTransaction[]> {
  const byDispensary = new Map<string, MetrcTransaction[]>();
  for (const row of rows) {
    const order = ordersByOrderId.get(row.orderId);
    if (order === undefined) continue;
    const bucket = byDispensary.get(order.dispensaryId);
    if (bucket === undefined) {
      byDispensary.set(order.dispensaryId, [row]);
    } else {
      bucket.push(row);
    }
  }
  return byDispensary;
}

function formatDurationHours(ms: number): string {
  const hours = ms / 3_600_000;
  return `${hours.toFixed(1)}h`;
}

/**
 * Internals exposed for unit tests. Production callers should only
 * touch `runMetrcReconciliationJob`.
 */
export const __INTERNALS__ = Object.freeze({
  groupRowsByDispensary,
  formatDurationHours,
  matchReceipt,
});
