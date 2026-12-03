import { type ReactNode } from 'react';
import { Brand } from '@/components/brand';
import { getOrder } from '@/lib/api';
import { type CustomerOrder } from '@/lib/api-schemas';
import { formatCents, orderCompleteDeepLink } from '@/lib/format';
import { createLogger } from '@/lib/log';
import { getConfirmationSession } from '@/lib/session';

const log = createLogger('confirmation');

/**
 * Order confirmation. Shows the short code + total and, crucially, the deep
 * link back into the iOS app (`dankdash://order/complete?orderId=…`) — the
 * return trip the consumer app's OrderTracking flow is waiting on. We render
 * it as a normal link (a tap target) rather than auto-navigating, so the
 * Safari hand-off stays user-initiated.
 *
 * L-9: nothing here comes from the query string. The order id and a
 * read-only token come from the short-lived `dd_checkout_done` cookie set by
 * the place-order action, and the code and total are loaded from the API,
 * so a crafted link cannot show a fake confirmation code or amount.
 */
export default async function ConfirmationPage(): Promise<ReactNode> {
  const confirmation = await getConfirmationSession();

  if (confirmation === null) {
    return (
      <main className="page">
        <Brand />
        <h1>Order received</h1>
        <p className="sub">Your order is being prepared. You can track it in the DankDash app.</p>
      </main>
    );
  }

  let order: CustomerOrder['order'] | null = null;
  try {
    order = (await getOrder(confirmation.orderId, confirmation.accessToken)).order;
  } catch (error) {
    log.warn('confirmation could not load the order', { orderId: confirmation.orderId, error });
  }

  return (
    <main className="page center">
      <Brand />
      <div className="success-check" aria-hidden="true">
        ✓
      </div>
      <h1>Order placed</h1>
      <p className="sub">
        {order !== null ? (
          <>
            Confirmation <strong className="mono">{order.shortCode}</strong>.{' '}
          </>
        ) : null}
        Your driver will verify your ID (21+) at handoff.
      </p>

      {order !== null ? (
        <div className="card">
          <div className="row total" style={{ borderTop: 'none', marginTop: 0, paddingTop: 0 }}>
            <span>Total charged</span>
            <span className="mono">{formatCents(order.totalCents)}</span>
          </div>
        </div>
      ) : null}

      <a className="btn btn-primary" href={orderCompleteDeepLink(confirmation.orderId)}>
        Return to the DankDash app
      </a>
      <p className="fineprint">
        Track your delivery in real time from the app. You can close this window.
      </p>
    </main>
  );
}
