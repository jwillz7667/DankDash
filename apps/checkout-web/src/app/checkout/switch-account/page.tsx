import { redirect } from 'next/navigation';
import { type ReactNode } from 'react';
import { confirmAccountSwitch, keepCurrentAccount } from '@/app/checkout/actions';
import { Brand } from '@/components/brand';
import { getCheckoutSession, getPendingSession } from '@/lib/session';

/**
 * L-9 account-switch confirmation. Reached when a checkout link was opened
 * for a different DankDash account than the checkout already open in this
 * browser. The new session is held in the pending cookie and only replaces
 * the current one when the customer explicitly continues, so a crafted
 * `?handoff=` link cannot silently move them into someone else's account.
 * Nothing auto-submits here.
 */
export default async function SwitchAccountPage(): Promise<ReactNode> {
  const pending = await getPendingSession();
  if (pending === null) {
    redirect('/checkout');
  }
  const hasCurrent = (await getCheckoutSession()) !== null;

  return (
    <main className="page">
      <Brand />
      <h1>You’re about to continue as a different account</h1>
      <p className="sub">
        This checkout link belongs to a different DankDash account than the checkout already open in
        this browser. Only continue if you just tapped <strong>Continue to checkout</strong> in the
        DankDash app yourself.
      </p>
      <div className="notice">
        If you did not open this link from your own app, choose{' '}
        <strong>{hasCurrent ? 'Keep my current checkout' : 'Cancel'}</strong>.
      </div>
      <form action={confirmAccountSwitch}>
        <button type="submit" className="btn btn-primary">
          Continue as the other account
        </button>
      </form>
      <form action={keepCurrentAccount}>
        <button type="submit" className="btn btn-ghost">
          {hasCurrent ? 'Keep my current checkout' : 'Cancel'}
        </button>
      </form>
    </main>
  );
}
