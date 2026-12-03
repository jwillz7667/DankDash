import { Registry } from 'prom-client';
import { describe, expect, it } from 'vitest';
import { NOOP_METRC_METRICS, createMetrcMetrics } from './metrc-metrics.js';

describe('createMetrcMetrics (audit H-9)', () => {
  it('exposes metrc_report_total{outcome} and friends for the alert rules', async () => {
    const registry = new Registry();
    const metrics = createMetrcMetrics(registry);
    metrics.reportOutcome('reported');
    metrics.reportOutcome('failed_terminal');
    metrics.discrepancy('missing_upstream');
    metrics.escalation('report_failed', 'sent');
    metrics.reportingTickCompleted(new Date('2026-05-19T12:00:00.000Z'));
    const text = await registry.metrics();
    expect(text).toContain('metrc_report_total{outcome="reported"} 1');
    expect(text).toContain('metrc_report_total{outcome="failed_terminal"} 1');
    expect(text).toContain('metrc_reconciliation_discrepancies_total{kind="missing_upstream"} 1');
    expect(text).toContain('metrc_escalations_total{kind="report_failed",result="sent"} 1');
    expect(text).toContain('metrc_reporting_last_tick_timestamp_seconds 1779192000');
  });

  it('has a no-op sink', () => {
    expect(() => {
      NOOP_METRC_METRICS.reportOutcome('error');
      NOOP_METRC_METRICS.discrepancy('duplicate_upstream');
      NOOP_METRC_METRICS.escalation('discrepancy', 'failed');
      NOOP_METRC_METRICS.reportingTickCompleted(new Date());
    }).not.toThrow();
  });
});
