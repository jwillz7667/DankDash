import { type Metadata } from 'next';
import { type ReactNode } from 'react';
import { Brand } from '@/components/brand';

export const metadata: Metadata = {
  title: 'Bank account linked · DankDash',
};

/**
 * Aeropay return page (audit L-22). Both iOS apps send
 * `returnUrl = <checkout-web origin>/payment-methods/linked` when linking a
 * bank account (consumer payment method and driver payout account), so
 * Aeropay lands the browser here when the link flow finishes.
 *
 * Deliberately static and unauthenticated: it reads no session cookie and
 * no query parameter, and it claims nothing about the link's outcome. The
 * Aeropay webhook is the source of truth; the app re-reads the account when
 * the user returns to it. The layout's CSP middleware still applies.
 */
export default function PaymentMethodLinkedPage(): ReactNode {
  return (
    <main className="page">
      <Brand />
      <h1>Bank account linked</h1>
      <p className="sub">
        You can close this page and return to the DankDash app. Your bank account will show up there
        once it is confirmed.
      </p>
      <div className="notice info">
        If the account does not appear after a minute, open the app and check your payment settings.
      </div>
    </main>
  );
}
