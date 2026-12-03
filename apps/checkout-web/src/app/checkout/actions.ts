'use server';

import { redirect } from 'next/navigation';
import { exchangeHandoff, placeCheckout } from '@/lib/api';
import { CheckoutError } from '@/lib/errors';
import { isValidTipCents, MIN_DRIVER_TIP_CENTS, MAX_DELIVERY_INSTRUCTIONS } from '@/lib/format';
import { createLogger } from '@/lib/log';
import {
  clearCheckoutSession,
  confirmationMaxAgeSeconds,
  decideHandoff,
  digestHandoff,
  getCheckoutSession,
  setCheckoutSession,
  setConfirmationSession,
} from '@/lib/session';

const log = createLogger('checkout-actions');

/**
 * Exchange the one-shot hand-off token for a session and move to review.
 *
 * L-9: a hand-off always wins over an existing `dd_checkout` cookie unless it
 * is the *same* hand-off that cookie came from (a reload or React strict-mode
 * double submit), which is recognised by its SHA-256 digest and sent straight
 * to review without a second exchange (the API's `jti` is single-use). A new
 * hand-off is exchanged and replaces the cookie, so an old cart or address
 * can never ride along into a new checkout, and a crafted page cannot pin
 * the victim to an attacker's session. A failed exchange clears the cookie.
 *
 * The hand-off token itself is never logged. All `redirect()` calls sit
 * outside try/catch so the framework's redirect signal is never swallowed.
 */
export async function startCheckout(formData: FormData): Promise<void> {
  const handoff = formData.get('handoff');
  if (typeof handoff !== 'string' || handoff.length === 0) {
    await clearCheckoutSession();
    redirect('/checkout/error?reason=link');
  }

  const digest = await digestHandoff(handoff);
  if (decideHandoff(await getCheckoutSession(), digest) === 'review') {
    redirect('/checkout/review');
  }

  let target = '/checkout/review';
  try {
    const session = await exchangeHandoff(handoff);
    await setCheckoutSession(
      {
        accessToken: session.accessToken,
        cartId: session.cartId,
        deliveryAddressId: session.deliveryAddressId,
        handoffDigest: digest,
        driverTipCents: session.driverTipCents,
        expiresAt: Date.now() + session.expiresInSeconds * 1000,
      },
      session.expiresInSeconds,
    );
  } catch (err) {
    log.warn('checkout hand-off exchange failed', {
      code: err instanceof CheckoutError ? err.code : 'unknown',
      status: err instanceof CheckoutError ? err.status : undefined,
    });
    await clearCheckoutSession();
    target = `/checkout/error?reason=${err instanceof CheckoutError ? err.code : 'unknown'}`;
  }
  redirect(target);
}

/** Statuses after which the checkout session cannot be reused. */
const TERMINAL_STATUSES: ReadonlySet<number> = new Set([401, 403, 410]);

/**
 * Place the order with the cart + address bound to the session, plus the tip
 * and instructions from the form. The API re-runs compliance inside the same
 * transaction, so a stale client view cannot push a non-compliant order
 * through. On success the checkout session is cleared and a read-only
 * confirmation session (order id + token, ≤ 10 min, confirmation path only)
 * lets the confirmation page load the code and total from the API (L-9).
 */
export async function placeOrder(formData: FormData): Promise<void> {
  const session = await getCheckoutSession();
  if (session === null) {
    redirect('/checkout/error?reason=session');
  }

  const rawTip = Number(formData.get('driverTipCents'));
  const driverTipCents = isValidTipCents(rawTip) ? rawTip : MIN_DRIVER_TIP_CENTS;
  const rawInstructions = formData.get('deliveryInstructions');
  const deliveryInstructions =
    typeof rawInstructions === 'string'
      ? rawInstructions.trim().slice(0, MAX_DELIVERY_INSTRUCTIONS)
      : '';
  const rawScheduledFor = formData.get('scheduledFor');
  const scheduledFor = typeof rawScheduledFor === 'string' ? rawScheduledFor.trim() : '';

  let target: string;
  try {
    const result = await placeCheckout(session.cartId, session.accessToken, {
      deliveryAddressId: session.deliveryAddressId,
      driverTipCents,
      ...(deliveryInstructions.length > 0 ? { deliveryInstructions } : {}),
      ...(scheduledFor.length > 0 ? { scheduledFor } : {}),
    });
    await clearCheckoutSession();
    await setConfirmationSession(
      { accessToken: session.accessToken, orderId: result.order.id },
      confirmationMaxAgeSeconds(session.expiresAt),
    );
    target = '/checkout/confirmation';
  } catch (err) {
    const status = err instanceof CheckoutError ? err.status : undefined;
    log.warn('checkout failed', {
      code: err instanceof CheckoutError ? err.code : 'unknown',
      status,
    });
    if (status !== undefined && TERMINAL_STATUSES.has(status)) {
      // The token or cart is gone; a retry from this session cannot work.
      await clearCheckoutSession();
      target = `/checkout/error?reason=${status === 410 ? 'cart' : 'session'}`;
    } else {
      // Keep the session so the customer can retry; surface the reason on review.
      target = `/checkout/review?error=${err instanceof CheckoutError ? err.code : 'unknown'}`;
    }
  }
  redirect(target);
}

/** Abandon the checkout: clear the session and show the cancelled state. */
export async function cancelCheckout(): Promise<void> {
  await clearCheckoutSession();
  redirect('/checkout/error?reason=cancelled');
}
