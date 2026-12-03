/**
 * Human escalation for Metrc failures (audit H-9; spec §7.2 "persistent
 * failures escalate to admin email").
 *
 * The reporting and reconciliation jobs depend only on the
 * {@link MetrcAlertNotifier} interface. The production implementation
 * (`createMetrcAlertNotifier` in `metrc-alert-notifier.ts`) emails the
 * dispensary's accepted owners/managers and the platform admins through
 * the shared notification dispatcher.
 */
import { type Logger } from '@dankdash/config';
import {
  type MetrcTransaction,
  type MetrcTransactionsRepository,
  type OrdersRepository,
} from '@dankdash/db';
import { type MetrcMetrics } from '../../instrumentation/metrc-metrics.js';

/** Unescalated failed rows read per tick. */
export const ESCALATION_BATCH_LIMIT = 200;
/** Backoff after an undelivered escalation: 5 min, doubling, capped at 6 h. */
export const ESCALATION_BACKOFF_BASE_MS = 5 * 60_000;
export const ESCALATION_BACKOFF_MAX_MS = 6 * 60 * 60_000;

export function nextEscalationAttemptAt(now: Date, attemptsSoFar: number): Date {
  const exponent = Math.min(Math.max(attemptsSoFar, 0), 16);
  const delay = Math.min(ESCALATION_BACKOFF_BASE_MS * 2 ** exponent, ESCALATION_BACKOFF_MAX_MS);
  return new Date(now.getTime() + delay);
}

export interface MetrcReportFailedAlert {
  readonly metrcTransactionId: string;
  readonly orderId: string;
  /** Null when the order (and therefore its dispensary) could not be loaded. */
  readonly dispensaryId: string | null;
  readonly reason: string;
}

/** Several failures at one dispensary, sent as one email per recipient. */
export interface MetrcReportFailedDigestAlert {
  /** Null when the orders (and therefore their dispensary) could not be loaded. */
  readonly dispensaryId: string | null;
  readonly failures: readonly MetrcReportFailedAlert[];
}

export interface MetrcDiscrepancyAlert {
  readonly dispensaryId: string;
  readonly kinds: readonly string[];
  readonly discrepancyCount: number;
}

export interface MetrcAlertNotifier {
  /** Resolves when every recipient was attempted; rejects only on infrastructure failure. */
  reportFailed(alert: MetrcReportFailedAlert): Promise<void>;
  /** Same contract as `reportFailed`, for two or more failures at one dispensary. */
  reportFailedDigest(alert: MetrcReportFailedDigestAlert): Promise<void>;
  reconciliationDiscrepancies(alert: MetrcDiscrepancyAlert): Promise<void>;
}

export interface EscalateFailedReportsDeps {
  readonly metricTransactions: MetrcTransactionsRepository;
  readonly orders: OrdersRepository;
  readonly notifier: MetrcAlertNotifier;
  readonly metrics: MetrcMetrics;
  readonly logger: Logger;
}

export interface EscalationSummary {
  readonly escalated: number;
  readonly failed: number;
}

/**
 * Escalates every terminal `failed` row that has not been escalated yet.
 * The notification is sent before `escalated_at` is stamped: a crash in
 * between re-sends the alert on the next tick, which is the right side to
 * err on (a duplicate email beats a silently unreported sale).
 *
 * Audit H-9 follow-ups:
 *   - Rows are grouped by dispensary. A dispensary with one failure gets
 *     the per-order email; two or more get one digest, so a backlog (or
 *     the first deploy, which escalates every pre-existing failed row)
 *     sends one email per recipient instead of one per order.
 *   - An undelivered escalation (no email provider, every recipient
 *     failed) is deferred on a 5 min to 6 h backoff instead of retried
 *     every tick, which kept writing failed notification rows forever.
 */
export async function escalateFailedReports(
  deps: EscalateFailedReportsDeps,
  now: Date,
  limit = ESCALATION_BATCH_LIMIT,
): Promise<EscalationSummary> {
  const rows = await deps.metricTransactions.listUnescalatedFailed(limit, now);
  let escalated = 0;
  let failed = 0;

  const groups = new Map<string, { dispensaryId: string | null; rows: MetrcTransaction[] }>();
  const alerts = new Map<string, MetrcReportFailedAlert>();
  for (const row of rows) {
    let dispensaryId: string | null = null;
    try {
      dispensaryId = (await deps.orders.findById(row.orderId))?.dispensaryId ?? null;
    } catch (err) {
      // Still escalate: the admins get it even without the store.
      deps.logger.warn(
        {
          event: 'metrc.escalation_order_lookup_failed',
          metrcTransactionId: row.id,
          orderId: row.orderId,
          err: err instanceof Error ? err.message : String(err),
        },
        'metrc: could not load order for escalation; sending to admins only',
      );
    }
    alerts.set(row.id, {
      metrcTransactionId: row.id,
      orderId: row.orderId,
      dispensaryId,
      reason: row.failureReason ?? 'unknown',
    });
    const key = dispensaryId ?? '';
    const group = groups.get(key) ?? { dispensaryId, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }

  for (const group of groups.values()) {
    const failures = group.rows
      .map((row) => alerts.get(row.id))
      .filter((a): a is MetrcReportFailedAlert => a !== undefined);
    const [single] = failures;
    try {
      if (failures.length === 1 && single !== undefined) {
        await deps.notifier.reportFailed(single);
      } else {
        await deps.notifier.reportFailedDigest({ dispensaryId: group.dispensaryId, failures });
      }
    } catch (err) {
      failed += group.rows.length;
      deps.metrics.escalation('report_failed', 'failed');
      deps.logger.error(
        {
          event: 'metrc.escalation_failed',
          dispensaryId: group.dispensaryId,
          metrcTransactionIds: group.rows.map((r) => r.id),
          err: err instanceof Error ? err.message : String(err),
        },
        'metrc: failed to escalate terminal failures; deferred with backoff',
      );
      await deferAll(deps, group.rows, now);
      continue;
    }
    deps.metrics.escalation('report_failed', 'sent');
    for (const row of group.rows) {
      await deps.metricTransactions.markEscalated(row.id, now);
      escalated += 1;
    }
  }
  return { escalated, failed };
}

async function deferAll(
  deps: EscalateFailedReportsDeps,
  rows: readonly MetrcTransaction[],
  now: Date,
): Promise<void> {
  for (const row of rows) {
    const nextAt = nextEscalationAttemptAt(now, row.escalationAttempts);
    try {
      await deps.metricTransactions.deferEscalation(row.id, nextAt);
    } catch (err) {
      // Without the deferral the row is simply retried next tick.
      deps.logger.error(
        {
          event: 'metrc.escalation_defer_failed',
          metrcTransactionId: row.id,
          err: err instanceof Error ? err.message : String(err),
        },
        'metrc: could not record escalation backoff',
      );
    }
  }
}
