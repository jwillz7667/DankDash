import { formatOrderShort, formatUsdCents } from './format.js';
import type { Template } from './template.js';

/**
 * New-order alert for dispensary staff. The vendor portal is web-only
 * (no APNs variant — see `push-token.dto.ts`), so this renders email +
 * in_app rather than push: email is the reach-when-the-tab-is-closed
 * channel, and the in_app row is the durable per-staff record the portal
 * surfaces. The realtime `order:created` socket event already lights up
 * the live queue for an open tab; this template covers the staff who
 * aren't looking.
 */
export const vendorNewOrderTemplate: Template<'vendor.new_order'> = (payload) => {
  const amount = formatUsdCents(payload.totalCents);
  const subject = `New order ${payload.shortCode} — ${amount}`;
  const body = `You have a new ${amount} order (${payload.shortCode}) at ${payload.dispensaryName}. Open the vendor portal to accept it before it times out.`;
  const text = `Hi,\n\nA new order just came in for ${payload.dispensaryName}.\n\nOrder: ${payload.shortCode}\nTotal: ${amount}\n\nOpen the vendor portal → Orders to accept it. Orders that aren't accepted promptly are surfaced to the customer as delayed, so please review it soon.\n\n— DankDash`;
  return [
    {
      channel: 'email',
      subject,
      text,
    },
    {
      channel: 'in_app',
      title: 'New order',
      body,
      data: {
        templateKey: 'vendor.new_order',
        orderId: payload.orderId,
        shortCode: payload.shortCode,
      },
    },
  ];
};

export const vendorPayoutCompletedTemplate: Template<'vendor.payout.completed'> = (payload) => {
  const amount = formatUsdCents(payload.amountCents);
  const subject = `Payout of ${amount} sent for period ending ${payload.periodEnd}`;
  const text = `Hi,\n\nWe just sent a ${amount} payout to your bank account for the period ending ${payload.periodEnd}.\n\nFunds typically arrive within 1–2 business days. Your full payout report is available in the vendor portal under Finance → Payouts (reference: ${payload.payoutId}).\n\n— DankDash Finance`;
  return [
    {
      channel: 'email',
      subject,
      text,
    },
  ];
};

export const vendorMetrcReconciliationDiscrepancyTemplate: Template<
  'vendor.metrc.reconciliation_discrepancy'
> = (payload) => {
  const kindsList = payload.kinds.length > 0 ? payload.kinds.join(', ') : 'unknown';
  const subject = `Action needed: Metrc reconciliation discrepancies for ${payload.dispensaryName}`;
  const text = `Tonight's Metrc reconciliation run flagged ${payload.discrepancyCount} discrepancy(s) for ${payload.dispensaryName}.\n\nDiscrepancy kinds: ${kindsList}.\n\nPlease open the vendor portal → Compliance → Metrc Reconciliation to review and resolve. Unresolved discrepancies can result in audit findings — please address within 24 hours.\n\n— DankDash Compliance`;
  return [
    {
      channel: 'email',
      subject,
      text,
    },
  ];
};

/**
 * Escalation for a sale Metrc never accepted (spec §7.2 "persistent
 * failures escalate to admin email"; audit H-9). Sent to the dispensary's
 * owners/managers and to platform admins. The sale must be reported by
 * hand in Metrc (or the cause fixed and the row re-queued) to stay
 * compliant.
 */
export const vendorMetrcReportFailedTemplate: Template<'vendor.metrc.report_failed'> = (
  payload,
) => {
  const short = formatOrderShort(payload.shortCode);
  const subject = `Action needed: Metrc receipt for order ${short} was not accepted`;
  const text = `DankDash could not report order ${short} at ${payload.dispensaryName} to Metrc after retrying for up to 24 hours.\n\nLast error: ${payload.reason}\n\nThis sale is not yet on the state's books. Please record the receipt in Metrc manually or contact DankDash support so we can fix the cause and resubmit it. Unreported sales can result in audit findings.\n\n— DankDash Compliance`;
  return [
    {
      channel: 'email',
      subject,
      text,
    },
  ];
};

/** Most orders a digest lists before summarising the rest as a count. */
const DIGEST_LIST_LIMIT = 20;

/**
 * One email covering several unreported sales at one dispensary (audit
 * H-9): a backlog (or the first deploy, which escalates every pre-existing
 * failed row) must not send one email per order.
 */
export const vendorMetrcReportFailedDigestTemplate: Template<
  'vendor.metrc.report_failed_digest'
> = (payload) => {
  const listed = payload.orders.slice(0, DIGEST_LIST_LIMIT);
  const lines = listed
    .map((o) => `  - order ${formatOrderShort(o.shortCode)}: ${o.reason}`)
    .join('\n');
  const more = payload.failedCount - listed.length;
  const moreLine = more > 0 ? `\n  - and ${String(more)} more` : '';
  const subject = `Action needed: ${String(payload.failedCount)} Metrc receipts for ${payload.dispensaryName} were not accepted`;
  const text = `DankDash could not report ${String(payload.failedCount)} sale(s) at ${payload.dispensaryName} to Metrc.\n\n${lines}${moreLine}\n\nThese sales are not yet on the state's books. Please record the receipts in Metrc manually or contact DankDash support so we can fix the cause and resubmit them. Unreported sales can result in audit findings.\n\n— DankDash Compliance`;
  return [
    {
      channel: 'email',
      subject,
      text,
    },
  ];
};
