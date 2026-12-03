/**
 * Metrc reporting worker — Phase 11.3, hardened by the 2026-12-02 audit
 * (C-3, H-6, H-6b, H-9, M-10, L-6).
 *
 * Tick contract: up to `claimLimit` times, claim ONE due `pending` row
 * (`claimNextDue` stamps a fresh lease token and pushes `next_retry_at`
 * out by `leaseMs`), process it under an AbortSignal that fires before
 * the lease can expire, and record the outcome with a write fenced on the
 * lease token:
 *
 *   - 2xx                                  → markReported
 *   - `connect` / `retryable_status`       → scheduleRetry on the ladder
 *     (nothing reached Metrc, or Metrc said "try later")
 *   - `unknown_outcome` (post-send timeout/reset, abort, 500/502/504)
 *                                          → scheduleRetry AND mark the
 *     row `outcome_unknown_since`; the next attempt first looks the
 *     receipt up in Metrc (by ExternalReceiptNumber = order id, else by
 *     exact content) and only re-POSTs if it is not there
 *   - `rejected` / `local` / bad data      → markFailedTerminal
 *   - ladder exhausted                     → markFailedTerminal
 *
 * Every terminal failure is escalated to humans at the end of the tick
 * (see `escalateFailedReports`) and every outcome is counted in
 * `metrc_report_total{outcome}`.
 *
 * Why per-row leases: a 25-row batch lease (the previous design) expired
 * for the tail rows while the head rows were still being POSTed when
 * Metrc was slow, and the next tick re-claimed and re-POSTed them. Now
 * each row's lease starts when its processing starts and the row's own
 * deadline (`rowTimeoutMs`) is strictly shorter than the lease. The
 * scheduler additionally refuses to start a tick while the previous one
 * is still running (`TickTracker`).
 *
 * Which orders are reportable: any order with `delivered_at` set whose
 * status is `delivered` or `disputed` (a dispute does not undo the sale;
 * audit H-6b). Anything else is a data-integrity error and is failed
 * terminal, which escalates it.
 */
import { type Logger } from '@dankdash/config';
import {
  type DispensariesRepository,
  type EncryptionService,
  type MetrcTransaction,
  type MetrcTransactionsRepository,
  type Order,
  type OrderItemsRepository,
  type OrdersRepository,
  ENCRYPTION_CONTEXT,
} from '@dankdash/db';
import {
  type CreateReceiptInput,
  type MetrcClient,
  type MetrcFailureKind,
  type MetrcReceipt,
  readMetrcFailureKind,
} from '@dankdash/metrc';
import { ExternalServiceError, ValidationError } from '@dankdash/types';
import {
  NOOP_METRC_METRICS,
  type MetrcMetrics,
  type MetrcReportOutcome,
} from '../../instrumentation/metrc-metrics.js';
import { escalateFailedReports, type MetrcAlertNotifier } from '../metrc-shared/escalation.js';
import {
  ReceiptBuildError,
  buildTransactions,
  findReceiptFor,
  type ExpectedReceipt,
} from '../metrc-shared/receipt-matching.js';
import { MAX_RETRY_ATTEMPTS, nextRetryAt } from './backoff.js';

/** Rows processed per tick at most. */
export const DEFAULT_CLAIM_LIMIT = 25;
/** Per-row lease. Must exceed `DEFAULT_ROW_TIMEOUT_MS` plus the DB writes around it. */
export const DEFAULT_LEASE_MS = 120_000;
/** Per-row deadline for every Metrc call made while processing that row. */
export const DEFAULT_ROW_TIMEOUT_MS = 30_000;
/** Stop claiming new rows once a tick has run this long (cron fires every minute). */
export const DEFAULT_TICK_BUDGET_MS = 50_000;
/**
 * Padding around the unknown-outcome window when looking a receipt up.
 * Covers clock skew between us and Metrc's `LastModified`.
 */
export const LOOKUP_SKEW_MS = 5 * 60_000;
/** Minimum gap the lease must leave after the row deadline for the outcome write. */
const LEASE_HEADROOM_MS = 10_000;

export interface MetrcReportingJobDeps {
  readonly metricTransactions: MetrcTransactionsRepository;
  readonly orders: OrdersRepository;
  readonly orderItems: OrderItemsRepository;
  readonly dispensaries: DispensariesRepository;
  readonly metrc: MetrcClient;
  readonly encryption: EncryptionService;
  readonly logger: Logger;
  readonly notifier?: MetrcAlertNotifier;
  readonly metrics?: MetrcMetrics;
  readonly claimLimit?: number;
  readonly leaseMs?: number;
  readonly rowTimeoutMs?: number;
  readonly tickBudgetMs?: number;
  /** Wall clock; injected by tests. */
  readonly clock?: () => Date;
}

export interface MetrcReportingJobInput {
  readonly now: Date;
  readonly deps: MetrcReportingJobDeps;
  /**
   * Checked before every claim (audit M-5). Returns false once the process
   * is shutting down: the tick finishes the row it holds and claims no
   * more, so SIGTERM never lands in the middle of a fresh POST. Defaults
   * to always-continue.
   */
  readonly shouldContinue?: () => boolean;
}

export interface MetrcReportingJobSummary {
  /** Rows the tick claimed. */
  readonly claimed: number;
  /** Rows POSTed and flipped to `reported`. */
  readonly reported: number;
  /** Rows whose earlier ambiguous POST was found in Metrc and marked `reported` without re-POSTing. */
  readonly recovered: number;
  /** Rows rescheduled (transient or unknown-outcome failure with budget remaining). */
  readonly retried: number;
  /** Rows flipped to terminal `failed`. */
  readonly failedTerminal: number;
  /** Rows whose outcome write found the lease already gone (another tick owns the row). */
  readonly leaseLost: number;
  /**
   * Rows that crashed unexpectedly. Each is still settled with a fenced
   * retry (or terminal failure once the ladder is spent) when the DB lets
   * us; see `settleAfterCrash`.
   */
  readonly errors: number;
  /** Terminal failures escalated to humans this tick. */
  readonly escalated: number;
}

type PerRowOutcome = 'reported' | 'recovered' | 'retried' | 'failedTerminal' | 'leaseLost';

interface Counters {
  reported: number;
  recovered: number;
  retried: number;
  failedTerminal: number;
  leaseLost: number;
  errors: number;
}

const METRIC_FOR_OUTCOME: Readonly<Record<PerRowOutcome, MetrcReportOutcome>> = {
  reported: 'reported',
  recovered: 'recovered',
  retried: 'retried',
  failedTerminal: 'failed_terminal',
  leaseLost: 'lease_lost',
};

export async function runMetrcReportingJob(
  input: MetrcReportingJobInput,
): Promise<MetrcReportingJobSummary> {
  const { now, deps } = input;
  const shouldContinue = input.shouldContinue ?? ((): boolean => true);
  const limit = deps.claimLimit ?? DEFAULT_CLAIM_LIMIT;
  const leaseMs = deps.leaseMs ?? DEFAULT_LEASE_MS;
  const rowTimeoutMs = deps.rowTimeoutMs ?? DEFAULT_ROW_TIMEOUT_MS;
  const tickBudgetMs = deps.tickBudgetMs ?? DEFAULT_TICK_BUDGET_MS;
  const metrics = deps.metrics ?? NOOP_METRC_METRICS;
  const startedAtMs = now.getTime();
  const wallStart = Date.now();
  const clock = deps.clock ?? ((): Date => new Date(startedAtMs + (Date.now() - wallStart)));
  const log = deps.logger.child({ job: 'metrc-reporting' });

  if (rowTimeoutMs + LEASE_HEADROOM_MS > leaseMs) {
    throw new ValidationError(
      'metrc reporting: rowTimeoutMs plus headroom must be shorter than leaseMs',
      { rowTimeoutMs, leaseMs, headroomMs: LEASE_HEADROOM_MS },
    );
  }

  const counters: Counters = {
    reported: 0,
    recovered: 0,
    retried: 0,
    failedTerminal: 0,
    leaseLost: 0,
    errors: 0,
  };
  let claimed = 0;

  let stoppedForShutdown = false;
  while (claimed < limit) {
    if (!shouldContinue()) {
      stoppedForShutdown = true;
      break;
    }
    const tickNow = clock();
    if (tickNow.getTime() - startedAtMs >= tickBudgetMs) break;
    const row = await deps.metricTransactions.claimNextDue(tickNow, leaseMs);
    if (row === null) break;
    claimed += 1;

    const leaseToken = row.leaseToken;
    if (leaseToken === null) {
      counters.errors += 1;
      metrics.reportOutcome('error');
      log.error(
        { metrcTransactionId: row.id, orderId: row.orderId },
        'metrc reporting: claimed row has no lease token',
      );
      continue;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, rowTimeoutMs);
    try {
      const outcome = await processOne(
        { row, leaseToken, now: tickNow, signal: controller.signal },
        deps,
        log,
      );
      counters[outcome] += 1;
      metrics.reportOutcome(METRIC_FOR_OUTCOME[outcome]);
    } catch (err) {
      counters.errors += 1;
      metrics.reportOutcome('error');
      log.error(
        {
          metrcTransactionId: row.id,
          orderId: row.orderId,
          err: err instanceof Error ? err.message : String(err),
        },
        'metrc reporting: unexpected per-row failure',
      );
      await settleAfterCrash({ row, leaseToken, now: tickNow }, deps, log, err);
    } finally {
      clearTimeout(timer);
    }
  }

  let escalated = 0;
  // Escalation sends email; during shutdown the next process does it.
  if (deps.notifier !== undefined && !stoppedForShutdown) {
    const escalation = await escalateFailedReports(
      {
        metricTransactions: deps.metricTransactions,
        orders: deps.orders,
        notifier: deps.notifier,
        metrics,
        logger: log,
      },
      clock(),
    );
    escalated = escalation.escalated;
  }

  const summary: MetrcReportingJobSummary = { claimed, ...counters, escalated };
  metrics.reportingTickCompleted(clock());
  if (stoppedForShutdown) {
    log.info({ summary }, 'metrc reporting tick stopped early for shutdown');
  } else if (claimed === 0 && escalated === 0) {
    log.debug({ summary }, 'metrc reporting tick: nothing to do');
  } else {
    log.info({ summary }, 'metrc reporting tick complete');
  }
  return summary;
}

interface RowContext {
  readonly row: MetrcTransaction;
  readonly leaseToken: string;
  readonly now: Date;
  readonly signal: AbortSignal;
}

/** Statuses that represent a completed sale (with `delivered_at` set). */
function isCompletedSale(order: Order): order is Order & { deliveredAt: Date } {
  return (
    order.deliveredAt !== null && (order.status === 'delivered' || order.status === 'disputed')
  );
}

async function processOne(
  ctx: RowContext,
  deps: MetrcReportingJobDeps,
  log: Logger,
): Promise<PerRowOutcome> {
  const { row } = ctx;
  const order = await deps.orders.findById(row.orderId);
  if (order === null) {
    return terminate(ctx, deps, log, 'order not found', undefined);
  }
  if (!isCompletedSale(order)) {
    // Rows are only enqueued for completed sales, so this is a data
    // integrity problem. Burning the retry ladder would only delay the
    // alert; terminal failure escalates it to a human now.
    return terminate(
      ctx,
      deps,
      log,
      `order status ${order.status} with delivered_at=${order.deliveredAt === null ? 'null' : order.deliveredAt.toISOString()} is not a completed sale`,
      undefined,
    );
  }

  const dispensary = await deps.dispensaries.findById(order.dispensaryId);
  if (dispensary === null) {
    return terminate(ctx, deps, log, 'dispensary not found', undefined);
  }
  if (dispensary.metrcApiKeyEnc === null) {
    return terminate(
      ctx,
      deps,
      log,
      'dispensary has no metrc_api_key_enc — not provisioned',
      undefined,
    );
  }

  const items = await deps.orderItems.listForOrder(row.orderId);
  if (items.length === 0) {
    return terminate(ctx, deps, log, 'order has no order_items', undefined);
  }

  const transactions = buildTransactions(items);
  if (transactions instanceof ReceiptBuildError) {
    return terminate(ctx, deps, log, transactions.message, undefined);
  }

  let userKey: string;
  try {
    userKey = deps.encryption.decryptString(
      dispensary.metrcApiKeyEnc,
      ENCRYPTION_CONTEXT.DISPENSARY_METRC_API_KEY,
    );
  } catch (err) {
    // Master key rotated without re-encrypting, or wrong AAD context:
    // the worker cannot self-heal a credential rewrap.
    const message = err instanceof Error ? err.message : String(err);
    return terminate(ctx, deps, log, `metrc credential decrypt failed: ${message}`, undefined);
  }

  const expected: ExpectedReceipt = {
    orderId: order.id,
    salesDateTime: order.deliveredAt,
    lines: transactions,
  };

  // A previous attempt may have landed in Metrc without us seeing the
  // answer. Look before re-POSTing: a second POST would create a second
  // receipt and double-deduct the packages (audit C-3 / M-10).
  if (row.outcomeUnknownSince !== null) {
    let existing: MetrcReceipt | null;
    try {
      existing = await lookupExistingReceipt({
        deps,
        expected,
        licenseNumber: dispensary.licenseNumber,
        userKey,
        since: row.outcomeUnknownSince,
        now: ctx.now,
        signal: ctx.signal,
      });
    } catch (err) {
      // We still do not know; keep the marker and try again later.
      return handleCallFailure(ctx, deps, log, err, { lookup: true });
    }
    if (existing !== null) {
      const marked = await deps.metricTransactions.markReported(row.id, ctx.leaseToken, {
        recoveredReceiptId: existing.id,
        recoveredReceiptNumber: existing.receiptNumber,
        transactionCount: transactions.length,
      });
      if (marked === null) return leaseLost(ctx, log);
      log.info(
        {
          metrcTransactionId: row.id,
          orderId: row.orderId,
          upstreamReceiptId: existing.id,
        },
        'metrc reporting: earlier ambiguous POST found in Metrc; not re-posting',
      );
      return 'recovered';
    }
  }

  const receiptInput: CreateReceiptInput = {
    salesDateTime: order.deliveredAt,
    salesCustomerType: 'Consumer',
    transactions,
    licenseNumber: dispensary.licenseNumber,
    userKey,
    externalReceiptNumber: order.id,
    signal: ctx.signal,
  };

  // Write-ahead: if this process dies after Metrc accepts the receipt
  // but before markReported, the next attempt will look it up instead of
  // POSTing again.
  const attemptAt = ctx.now;
  if (!(await deps.metricTransactions.markAttemptStarted(row.id, ctx.leaseToken, attemptAt))) {
    return leaseLost(ctx, log);
  }

  let acceptedAt: Date;
  try {
    ({ acceptedAt } = await deps.metrc.createReceipt(receiptInput));
  } catch (err) {
    return handleCallFailure(ctx, deps, log, err, { lookup: false });
  }

  const marked = await deps.metricTransactions.markReported(row.id, ctx.leaseToken, {
    acceptedAt: acceptedAt.toISOString(),
    transactionCount: transactions.length,
  });
  if (marked === null) return leaseLost(ctx, log);
  log.info(
    {
      metrcTransactionId: row.id,
      orderId: row.orderId,
      dispensaryId: dispensary.id,
      transactionCount: transactions.length,
    },
    'metrc reporting: receipt accepted',
  );
  return 'reported';
}

interface LookupArgs {
  readonly deps: MetrcReportingJobDeps;
  readonly expected: ExpectedReceipt;
  readonly licenseNumber: string;
  readonly userKey: string;
  readonly since: Date;
  readonly now: Date;
  readonly signal: AbortSignal;
}

/**
 * Finds our receipt among the receipts Metrc modified since the first
 * ambiguous attempt. Receipts another row already reconciled are skipped
 * so a content match can never steal another order's receipt.
 */
async function lookupExistingReceipt(args: LookupArgs): Promise<MetrcReceipt | null> {
  const window = {
    lastModifiedStart: new Date(args.since.getTime() - LOOKUP_SKEW_MS),
    lastModifiedEnd: new Date(args.now.getTime() + LOOKUP_SKEW_MS),
    licenseNumber: args.licenseNumber,
    userKey: args.userKey,
    signal: args.signal,
  };
  const active = await args.deps.metrc.listActiveReceipts(window);
  const inactive = await args.deps.metrc.listInactiveReceipts(window);
  const receipts = [...active, ...inactive];
  if (receipts.length === 0) return null;
  const held = await args.deps.metricTransactions.listByReceiptIds(
    receipts.map((r) => String(r.id)),
  );
  const consumed = new Set(
    held.filter((h) => h.orderId !== args.expected.orderId).map((h) => Number(h.metrcReceiptId)),
  );
  return findReceiptFor(args.expected, receipts, consumed)?.receipt ?? null;
}

type FailureDecision = 'retry' | 'retry_unknown' | 'terminal';

/**
 * Maps the package's failure taxonomy onto what the worker does next.
 * Anything that did not come from the Metrc client (an unexpected throw)
 * is treated as `unknown_outcome`: we cannot prove the POST did not go out.
 */
function decide(kind: MetrcFailureKind | undefined): FailureDecision {
  switch (kind) {
    case 'connect':
    case 'retryable_status':
      return 'retry';
    case 'unknown_outcome':
    case undefined:
      return 'retry_unknown';
    case 'rejected':
    case 'local':
      return 'terminal';
  }
}

async function handleCallFailure(
  ctx: RowContext,
  deps: MetrcReportingJobDeps,
  log: Logger,
  err: unknown,
  opts: { readonly lookup: boolean },
): Promise<PerRowOutcome> {
  const decision = decide(readMetrcFailureKind(err));
  const responsePayload = errorPayload(err);
  const reason = `${opts.lookup ? 'receipt lookup failed: ' : ''}${summarizeError(err)}`;

  // A failed lookup never POSTed anything, so it never becomes terminal
  // on its own account: the row keeps its unknown-outcome marker and the
  // ladder decides when to give up.
  if (decision === 'terminal' && !opts.lookup) {
    return terminate(ctx, deps, log, reason, responsePayload);
  }

  const nextAt = nextRetryAt(ctx.now, ctx.row.retryCount);
  if (nextAt === null) {
    return terminate(
      ctx,
      deps,
      log,
      `retry budget exhausted (${String(MAX_RETRY_ATTEMPTS)} retries): ${reason}`,
      responsePayload,
    );
  }
  // outcome_unknown_since after this attempt:
  //   - lookup failed: unchanged (we still do not know).
  //   - POST may have landed: the earliest ambiguous attempt.
  //   - POST provably not processed: whatever was outstanding before this
  //     attempt (the write-ahead marker for this attempt is withdrawn).
  const previous = ctx.row.outcomeUnknownSince;
  const outcomeUnknown = decision === 'retry_unknown' && !opts.lookup;
  const unknownSince: { outcomeUnknownSince?: Date | null } = opts.lookup
    ? {}
    : { outcomeUnknownSince: outcomeUnknown ? (previous ?? ctx.now) : previous };
  const updated = await deps.metricTransactions.scheduleRetry(ctx.row.id, ctx.leaseToken, {
    nextRetryAt: nextAt,
    failureReason: reason,
    responsePayload,
    ...unknownSince,
  });
  if (updated === null) return leaseLost(ctx, log);
  log.warn(
    {
      metrcTransactionId: ctx.row.id,
      orderId: ctx.row.orderId,
      nextRetryAt: nextAt.toISOString(),
      attempt: ctx.row.retryCount + 1,
      maxRetries: MAX_RETRY_ATTEMPTS,
      outcomeUnknown,
      err: reason,
    },
    'metrc reporting: transient failure, rescheduled',
  );
  return 'retried';
}

async function terminate(
  ctx: RowContext,
  deps: MetrcReportingJobDeps,
  log: Logger,
  reason: string,
  responsePayload: unknown,
): Promise<'failedTerminal' | 'leaseLost'> {
  const updated = await deps.metricTransactions.markFailedTerminal(
    ctx.row.id,
    ctx.leaseToken,
    reason,
    responsePayload,
  );
  if (updated === null) return leaseLost(ctx, log);
  log.error(
    {
      metrcTransactionId: ctx.row.id,
      orderId: ctx.row.orderId,
      attempt: ctx.row.retryCount + 1,
      reason,
    },
    'metrc reporting: terminal failure',
  );
  return 'failedTerminal';
}

/**
 * Audit H-6/H-9: an unexpected per-row throw (a repository call that
 * always fails for this row, a bug in receipt building) used to leave the
 * row leased and pending with no retry counted, so it came back every
 * lease period forever and never reached terminal failure or escalation.
 * Settle it on the ladder like any other failure instead.
 *
 * `outcome_unknown_since` is left untouched: if the POST may have gone
 * out, `markAttemptStarted` already stamped it before the request left,
 * so the next attempt looks the receipt up before re-POSTing.
 *
 * If this write fails too (the DB itself is the problem) the row keeps its
 * lease and is claimed again once the lease expires.
 */
async function settleAfterCrash(
  ctx: Omit<RowContext, 'signal'>,
  deps: MetrcReportingJobDeps,
  log: Logger,
  err: unknown,
): Promise<void> {
  const reason = `unexpected worker error: ${summarizeError(err)}`;
  const responsePayload = errorPayload(err);
  try {
    const nextAt = nextRetryAt(ctx.now, ctx.row.retryCount);
    const updated =
      nextAt === null
        ? await deps.metricTransactions.markFailedTerminal(
            ctx.row.id,
            ctx.leaseToken,
            `retry budget exhausted (${String(MAX_RETRY_ATTEMPTS)} retries): ${reason}`,
            responsePayload,
          )
        : await deps.metricTransactions.scheduleRetry(ctx.row.id, ctx.leaseToken, {
            nextRetryAt: nextAt,
            failureReason: reason,
            responsePayload,
          });
    log.warn(
      {
        metrcTransactionId: ctx.row.id,
        orderId: ctx.row.orderId,
        attempt: ctx.row.retryCount + 1,
        terminal: nextAt === null,
        leaseLost: updated === null,
      },
      'metrc reporting: crashed row settled on the retry ladder',
    );
  } catch (settleErr) {
    log.error(
      {
        metrcTransactionId: ctx.row.id,
        orderId: ctx.row.orderId,
        err: settleErr instanceof Error ? settleErr.message : String(settleErr),
      },
      'metrc reporting: could not settle crashed row; it is retried after the lease',
    );
  }
}

function leaseLost(ctx: RowContext, log: Logger): 'leaseLost' {
  log.warn(
    { metrcTransactionId: ctx.row.id, orderId: ctx.row.orderId },
    'metrc reporting: lease lost before outcome write; another tick owns this row',
  );
  return 'leaseLost';
}

function readStatus(err: ExternalServiceError): number | undefined {
  const status = (err.details as { status?: unknown }).status;
  return typeof status === 'number' ? status : undefined;
}

function summarizeError(err: unknown): string {
  if (err instanceof ExternalServiceError) {
    const status = readStatus(err);
    return status === undefined ? err.message : `[${String(status)}] ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

function errorPayload(err: unknown): unknown {
  if (err instanceof ExternalServiceError) return err.details;
  if (err instanceof Error) return { name: err.name, message: err.message };
  return { value: String(err) };
}

/**
 * Side-effect-free helpers exposed for unit tests.
 */
export const __INTERNALS__ = Object.freeze({
  decide,
  isCompletedSale,
});
