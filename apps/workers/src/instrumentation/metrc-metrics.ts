/**
 * Metrc reporting and reconciliation metrics (audit H-9; spec §8.4 pages
 * on "Metrc sync failure rate > 5% in 1 hour").
 *
 *   - `metrc_report_total{outcome}`: one increment per processed
 *     metrc_transactions row per tick. The alert in
 *     `infra/grafana/alerts/metrc.yaml` divides the failure outcomes by the
 *     total.
 *   - `metrc_reconciliation_discrepancies_total{kind}`: one increment per
 *     discrepancy the nightly reconciliation finds.
 *   - `metrc_escalations_total{kind,result}`: escalation notifications
 *     sent to humans (`kind` = report_failed | discrepancy).
 *   - `metrc_reporting_last_tick_timestamp_seconds`: unix time the last
 *     reporting tick finished; a stale value means the job is not running.
 *
 * Label values are closed unions so series cardinality is fixed at
 * typecheck time.
 */
import { Counter, Gauge, type Registry } from 'prom-client';

export type MetrcReportOutcome =
  | 'reported'
  | 'recovered'
  | 'retried'
  | 'unknown_outcome'
  | 'failed_terminal'
  | 'lease_lost'
  | 'error';

export type MetrcDiscrepancyKind =
  | 'missing_upstream'
  | 'unexpected_upstream'
  | 'failed_but_present_upstream'
  | 'receipt_id_mismatch'
  | 'duplicate_upstream';

export type MetrcEscalationKind = 'report_failed' | 'discrepancy';

export interface MetrcMetrics {
  reportOutcome(outcome: MetrcReportOutcome): void;
  discrepancy(kind: MetrcDiscrepancyKind): void;
  escalation(kind: MetrcEscalationKind, result: 'sent' | 'failed'): void;
  /** Stamps the end of a reporting tick so a dead scheduler is detectable. */
  reportingTickCompleted(at: Date): void;
}

export function createMetrcMetrics(registry: Registry): MetrcMetrics {
  const reports = new Counter({
    name: 'metrc_report_total',
    help: 'Metrc receipt reporting attempts by outcome.',
    labelNames: ['outcome'],
    registers: [registry],
  });
  const discrepancies = new Counter({
    name: 'metrc_reconciliation_discrepancies_total',
    help: 'Discrepancies found by the nightly Metrc reconciliation, by kind.',
    labelNames: ['kind'],
    registers: [registry],
  });
  const escalations = new Counter({
    name: 'metrc_escalations_total',
    help: 'Metrc escalation notifications sent to humans, by kind and result.',
    labelNames: ['kind', 'result'],
    registers: [registry],
  });
  const lastTick = new Gauge({
    name: 'metrc_reporting_last_tick_timestamp_seconds',
    help: 'Unix timestamp of the most recent completed Metrc reporting tick.',
    registers: [registry],
  });
  return {
    reportOutcome: (outcome) => {
      reports.inc({ outcome });
    },
    discrepancy: (kind) => {
      discrepancies.inc({ kind });
    },
    reportingTickCompleted: (at) => {
      lastTick.set(Math.floor(at.getTime() / 1000));
    },
    escalation: (kind, result) => {
      escalations.inc({ kind, result });
    },
  };
}

/** Metrics sink for tests and for code paths constructed without a registry. */
export const NOOP_METRC_METRICS: MetrcMetrics = Object.freeze({
  reportOutcome: (): void => undefined,
  discrepancy: (): void => undefined,
  escalation: (): void => undefined,
  reportingTickCompleted: (): void => undefined,
});
