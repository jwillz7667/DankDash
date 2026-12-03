/**
 * Production {@link MetrcAlertNotifier}: emails Metrc escalations to the
 * dispensary's accepted owners and managers and to every active platform
 * admin, through the shared notification dispatcher (audit H-9).
 *
 * The call rejects when nobody could be told (no recipients, or every
 * dispatch failed). The caller then leaves the row unescalated and tries
 * again next tick, and `metrc_escalations_total{result="failed"}` climbs,
 * which the Grafana rule alerts on. Silence is the one outcome not allowed.
 */
import { createHash } from 'node:crypto';
import {
  type DispensariesRepository,
  type DispensaryStaffRepository,
  type OrdersRepository,
  type UsersRepository,
} from '@dankdash/db';
import {
  type DispatchInput,
  type DispatchOutcome,
  type NotificationTemplateKey,
} from '@dankdash/notifications';
import { DomainError, type ErrorDetails } from '@dankdash/types';
import { DateTime } from 'luxon';
import { type MetrcAlertNotifier } from './escalation.js';

/** Platform roles that receive every Metrc escalation. */
const ADMIN_ROLES = ['admin', 'superadmin'] as const;
/** Dispensary staff roles that receive their store's Metrc escalations. */
const STAFF_ROLES: ReadonlySet<string> = new Set(['owner', 'manager']);

export class MetrcEscalationUndeliveredError extends DomainError {
  public readonly code = 'METRC_ESCALATION_UNDELIVERED';
  public readonly statusCode = 503;

  constructor(message: string, details: ErrorDetails = {}, cause?: unknown) {
    super(message, details, cause);
  }
}

export interface MetrcAlertDispatcher {
  dispatch<TKey extends NotificationTemplateKey>(
    input: DispatchInput<TKey>,
  ): Promise<DispatchOutcome>;
}

export interface MetrcAlertNotifierDeps {
  readonly dispatcher: MetrcAlertDispatcher;
  readonly dispensaries: DispensariesRepository;
  readonly staff: DispensaryStaffRepository;
  readonly users: UsersRepository;
  readonly orders: OrdersRepository;
  readonly clock?: () => Date;
}

const BUSINESS_TIMEZONE = 'America/Chicago';

export function createMetrcAlertNotifier(deps: MetrcAlertNotifierDeps): MetrcAlertNotifier {
  const clock = deps.clock ?? ((): Date => new Date());

  async function recipientsFor(dispensaryId: string | null): Promise<readonly string[]> {
    const ids = new Set<string>();
    if (dispensaryId !== null) {
      const staff = await deps.staff.listActiveForDispensary(dispensaryId);
      for (const member of staff) {
        if (member.acceptedAt !== null && STAFF_ROLES.has(member.role)) ids.add(member.userId);
      }
    }
    for (const admin of await deps.users.listActiveByRoles(ADMIN_ROLES)) ids.add(admin.id);
    return [...ids];
  }

  async function dispensaryName(dispensaryId: string | null): Promise<string> {
    if (dispensaryId === null) return 'an unknown dispensary';
    const dispensary = await deps.dispensaries.findById(dispensaryId);
    return dispensary === null ? dispensaryId : (dispensary.dba ?? dispensary.legalName);
  }

  async function fanOut<TKey extends NotificationTemplateKey>(
    recipients: readonly string[],
    build: (userId: string) => DispatchInput<TKey>,
    context: Record<string, unknown>,
  ): Promise<void> {
    if (recipients.length === 0) {
      throw new MetrcEscalationUndeliveredError('no recipients for metrc escalation', context);
    }
    let reached = 0;
    for (const userId of recipients) {
      const outcome = await deps.dispatcher.dispatch(build(userId));
      // A duplicate means this alert already reached the user earlier.
      if (
        outcome.skipped ? outcome.reason === 'duplicate' : outcome.results.some((r) => r.outcome.ok)
      ) {
        reached += 1;
      }
    }
    if (reached === 0) {
      throw new MetrcEscalationUndeliveredError('metrc escalation reached no recipient', {
        ...context,
        recipients: recipients.length,
      });
    }
  }

  return {
    async reportFailed(alert) {
      const [name, order, recipients] = await Promise.all([
        dispensaryName(alert.dispensaryId),
        deps.orders.findById(alert.orderId),
        recipientsFor(alert.dispensaryId),
      ]);
      await fanOut(
        recipients,
        (userId) => ({
          userId,
          templateKey: 'vendor.metrc.report_failed',
          payload: {
            dispensaryName: name,
            shortCode: order?.shortCode ?? alert.orderId,
            reason: alert.reason,
          },
          appVariant: 'consumer',
          idempotencyKey: `metrc-report-failed:${alert.metrcTransactionId}`,
        }),
        { metrcTransactionId: alert.metrcTransactionId },
      );
    },

    async reportFailedDigest(alert) {
      const [name, recipients] = await Promise.all([
        dispensaryName(alert.dispensaryId),
        recipientsFor(alert.dispensaryId),
      ]);
      const orders = await Promise.all(
        alert.failures.map(async (failure) => ({
          shortCode: (await deps.orders.findById(failure.orderId))?.shortCode ?? failure.orderId,
          reason: failure.reason,
        })),
      );
      // The batch's row ids identify the digest: a retry of the same
      // batch is deduplicated, a different batch is a new email.
      const batchKey = createHash('sha256')
        .update(
          alert.failures
            .map((f) => f.metrcTransactionId)
            .sort()
            .join(','),
        )
        .digest('hex')
        .slice(0, 32);
      await fanOut(
        recipients,
        (userId) => ({
          userId,
          templateKey: 'vendor.metrc.report_failed_digest',
          payload: { dispensaryName: name, failedCount: alert.failures.length, orders },
          appVariant: 'consumer',
          idempotencyKey: `metrc-report-failed-digest:${alert.dispensaryId ?? 'unknown'}:${batchKey}`,
        }),
        { dispensaryId: alert.dispensaryId, failures: alert.failures.length },
      );
    },

    async reconciliationDiscrepancies(alert) {
      const [name, recipients] = await Promise.all([
        dispensaryName(alert.dispensaryId),
        recipientsFor(alert.dispensaryId),
      ]);
      // One summary per dispensary per Central-time day: a rerun on the
      // same night does not email twice.
      const day =
        DateTime.fromJSDate(clock()).setZone(BUSINESS_TIMEZONE).toISODate() ?? 'unknown-day';
      await fanOut(
        recipients,
        (userId) => ({
          userId,
          templateKey: 'vendor.metrc.reconciliation_discrepancy',
          payload: {
            dispensaryName: name,
            discrepancyCount: alert.discrepancyCount,
            kinds: alert.kinds,
          },
          appVariant: 'consumer',
          idempotencyKey: `metrc-discrepancy:${alert.dispensaryId}:${day}:${String(alert.discrepancyCount)}`,
        }),
        { dispensaryId: alert.dispensaryId },
      );
    },
  };
}
