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
import { type MetrcTransactionsRepository, type OrdersRepository } from '@dankdash/db';
import { type MetrcMetrics } from '../../instrumentation/metrc-metrics.js';

export interface MetrcReportFailedAlert {
  readonly metrcTransactionId: string;
  readonly orderId: string;
  /** Null when the order (and therefore its dispensary) could not be loaded. */
  readonly dispensaryId: string | null;
  readonly reason: string;
}

export interface MetrcDiscrepancyAlert {
  readonly dispensaryId: string;
  readonly kinds: readonly string[];
  readonly discrepancyCount: number;
}

export interface MetrcAlertNotifier {
  /** Resolves when every recipient was attempted; rejects only on infrastructure failure. */
  reportFailed(alert: MetrcReportFailedAlert): Promise<void>;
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
 */
export async function escalateFailedReports(
  deps: EscalateFailedReportsDeps,
  now: Date,
  limit = 50,
): Promise<EscalationSummary> {
  const rows = await deps.metricTransactions.listUnescalatedFailed(limit);
  let escalated = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const order = await deps.orders.findById(row.orderId);
      await deps.notifier.reportFailed({
        metrcTransactionId: row.id,
        orderId: row.orderId,
        dispensaryId: order?.dispensaryId ?? null,
        reason: row.failureReason ?? 'unknown',
      });
      await deps.metricTransactions.markEscalated(row.id, now);
      deps.metrics.escalation('report_failed', 'sent');
      escalated += 1;
    } catch (err) {
      failed += 1;
      deps.metrics.escalation('report_failed', 'failed');
      deps.logger.error(
        {
          event: 'metrc.escalation_failed',
          metrcTransactionId: row.id,
          orderId: row.orderId,
          err: err instanceof Error ? err.message : String(err),
        },
        'metrc: failed to escalate terminal failure; will retry next tick',
      );
    }
  }
  return { escalated, failed };
}
