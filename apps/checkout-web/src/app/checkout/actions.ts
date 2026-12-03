'use server';

import { redirect } from 'next/navigation';
import { exchangeHandoff, placeCheckout } from '@/lib/api';
import { CheckoutError } from '@/lib/errors';
import { isValidTipCents, MIN_DRIVER_TIP_CENTS, MAX_DELIVERY_INSTRUCTIONS } from '@/lib/format';
import { createLogger } from '@/lib/log';
import {
  type CheckoutSession,
  clearCheckoutSession,
  clearPendingSession,
  confirmationMaxAgeSeconds,
  decideHandoff,
  decideSessionReplacement,
  digestHandoff,
  getCheckoutSession,
  getPendingSession,
  setCheckoutSession,
  setConfirmationSession,
  setPendingSession,
  SWITCH_ACCOUNT_PATH,
} from '@/lib/session';

const log = createLogger('checkout-actions');

/**
 * Exchange the one-shot hand-off token for a session and move to review.
 *
 * L-9: the *same* hand-off an existing `dd_checkout` cookie came from (a
 * reload or React strict-mode double submit) is recognised by its SHA-256
 * digest and sent straight to review without a second exchange (the API's
 * `jti` is single-use). A new hand-off is exchanged, so an old cart or
 * address can never ride along into a new checkout. The exchanged session
 * replaces the cookie directly only when there is no session or the
 * hand-off is for the same user. A hand-off for a *different* user could
 * come from a crafted page (`?handoff=` is a login CSRF vector: anyone can
 * mint a hand-off for their own account and send the link to a victim), so
 * it is parked in the pending cookie and the customer must confirm the
 * account switch on `/checkout/switch-account` first. A failed exchange
 * clears the cookie.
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
  const existing = await getCheckoutSession();
  const decision = decideHandoff(existing, digest, await getPendingSession());
  if (decision === 'review') {
    redirect('/checkout/review');
  }
  if (decision === 'confirm') {
    redirect(SWITCH_ACCOUNT_PATH);
  }

  let target = '/checkout/review';
  try {
    const exchanged = await exchangeHandoff(handoff);
    const session: CheckoutSession = {
      accessToken: exchanged.accessToken,
      cartId: exchanged.cartId,
      deliveryAddressId: exchanged.deliveryAddressId,
      handoffDigest: digest,
      driverTipCents: exchanged.driverTipCents,
      expiresAt: Date.now() + exchanged.expiresInSeconds * 1000,
      userId: exchanged.userId,
    };
    if (decideSessionReplacement(existing, exchanged.userId) === 'confirm') {
      log.warn('checkout hand-off is for a different account; asking for confirmation');
      await setPendingSession(session, exchanged.expiresInSeconds);
      target = SWITCH_ACCOUNT_PATH;
    } else {
      await setCheckoutSession(session, exchanged.expiresInSeconds);
      await clearPendingSession();
    }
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

/**
 * The customer confirmed the account switch (L-9): the pending session
 * replaces the current one. Server Actions only accept same-origin posts,
 * so a cross-site page cannot submit this for the victim.
 */
export async function confirmAccountSwitch(): Promise<void> {
  const pending = await getPendingSession();
  if (pending === null) {
    redirect('/checkout');
  }
  const remainingSeconds = Math.floor((pending.expiresAt - Date.now()) / 1000);
  await clearPendingSession();
  if (remainingSeconds <= 0) {
    redirect('/checkout/error?reason=session');
  }
  await setCheckoutSession(pending, remainingSeconds);
  redirect('/checkout/review');
}

/** The customer declined the account switch: drop the pending session. */
export async function keepCurrentAccount(): Promise<void> {
  await clearPendingSession();
  redirect('/checkout');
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
