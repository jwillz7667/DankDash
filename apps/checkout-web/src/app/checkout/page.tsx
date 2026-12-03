import { redirect } from 'next/navigation';
import { type ReactNode } from 'react';
import { startCheckout } from '@/app/checkout/actions';
import { StartForm } from '@/app/checkout/start-form';
import { Brand } from '@/components/brand';
import {
  decideHandoff,
  digestHandoff,
  getCheckoutSession,
  getPendingSession,
  SWITCH_ACCOUNT_PATH,
} from '@/lib/session';

/**
 * The fixed landing the iOS Safari hand-off opens:
 * `${CHECKOUT_BASE_URL}/checkout?handoff=<jwt>`.
 *
 * The exchange must run inside a Server Action (only those may set the
 * session cookie, and the one-shot token must be consumed exactly once), so
 * this page only stages the token into an auto-submitting form, which also
 * strips it from the address bar. L-9: a hand-off parameter is exchanged even
 * when a session cookie already exists, unless it is the same hand-off that
 * cookie came from (a reload) or the one already waiting for an account-switch
 * confirmation. The exchange only replaces the cookie directly for the same
 * user (or when there is no session); a hand-off for a different account is
 * held until the customer confirms on `/checkout/switch-account`. Without a
 * hand-off, an existing session goes to review and a missing one shows the
 * expired-link state.
 */
export default async function CheckoutEntryPage(props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactNode> {
  const { handoff } = await props.searchParams;
  const token = typeof handoff === 'string' ? handoff : '';
  const decision = decideHandoff(
    await getCheckoutSession(),
    token.length > 0 ? await digestHandoff(token) : null,
    await getPendingSession(),
  );

  if (decision === 'review') {
    redirect('/checkout/review');
  }
  if (decision === 'confirm') {
    redirect(SWITCH_ACCOUNT_PATH);
  }

  if (decision === 'expired') {
    return (
      <main className="page">
        <Brand />
        <h1>Checkout link expired</h1>
        <p className="sub">
          This checkout link is missing or has expired. Return to the DankDash app and tap
          <strong> Continue to checkout</strong> again.
        </p>
      </main>
    );
  }

  return (
    <main className="page">
      <Brand />
      <h1>Preparing your checkout…</h1>
      <p className="sub">Securely signing you in. This only takes a moment.</p>
      <StartForm handoff={token} action={startCheckout} />
    </main>
  );
}
