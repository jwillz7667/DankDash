import { formatOrderShort, formatUsdCents } from './format.js';
import type { Template } from './template.js';

/**
 * Vendor alert that a customer reported a problem with a delivered order.
 * Portal is web-only (no push), so this renders email (reach-when-closed)
 * plus an in_app row the portal's Disputes surface can list — same shape as
 * `vendor.new_order`.
 */
export const disputeOpenedTemplate: Template<'dispute.opened'> = (payload) => {
  const subject = `Order dispute opened — ${payload.shortCode} (${payload.categoryLabel})`;
  const body = `A customer reported an issue (${payload.categoryLabel}) with order ${payload.shortCode} at ${payload.dispensaryName}. Open the vendor portal → Disputes to review and resolve it.`;
  const text = `Hi,\n\nA customer opened a dispute on a delivered order at ${payload.dispensaryName}.\n\nOrder: ${payload.shortCode}\nReason: ${payload.categoryLabel}\n\nOpen the vendor portal → Disputes to review the details and resolve it (issue a refund or record a no-action decision).\n\n— DankDash`;
  return [
    { channel: 'email', subject, text },
    {
      channel: 'in_app',
      title: 'Order dispute opened',
      body,
      data: {
        templateKey: 'dispute.opened',
        orderId: payload.orderId,
        shortCode: payload.shortCode,
      },
    },
  ];
};

/**
 * Consumer notification that their reported issue was resolved. Refund
 * resolutions call out the amount and lean on the separate `refund.issued`
 * notification for statement timing; no-action resolutions are informational.
 */
export const disputeResolvedTemplate: Template<'dispute.resolved'> = (payload) => {
  const short = formatOrderShort(payload.shortCode);
  const body =
    payload.resolution === 'refund'
      ? `We resolved your reported issue with order ${short}${
          payload.refundAmountCents !== undefined
            ? ` and issued a ${formatUsdCents(payload.refundAmountCents)} refund`
            : ''
        }.`
      : `We reviewed your reported issue with order ${short}. No further action was taken — check the app for details.`;
  return [
    {
      channel: 'push',
      title: 'Dispute resolved',
      body,
      data: {
        templateKey: 'dispute.resolved',
        orderId: payload.orderId,
        resolution: payload.resolution,
      },
      contentAvailable: false,
      collapseId: `dispute-${payload.orderId}`,
    },
    {
      channel: 'in_app',
      title: 'Dispute resolved',
      body,
      data: {
        templateKey: 'dispute.resolved',
        orderId: payload.orderId,
        resolution: payload.resolution,
      },
    },
  ];
};
