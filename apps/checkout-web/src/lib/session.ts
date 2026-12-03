/**
 * Checkout session cookies. The exchanged access token never reaches the
 * browser as JS-readable state — it lives in httpOnly cookies set by Server
 * Actions and read back only on the server.
 *
 * Three cookies (L-9):
 *
 *   - `dd_checkout`: the in-progress checkout: token, cart, address, the
 *     tip handed off from the app, the user it belongs to, and a SHA-256
 *     digest of the hand-off token it came from. A *different* hand-off for
 *     the same user (or with no session) replaces it directly; the digest is
 *     how a reload or strict-mode double submit of the *same* link is told
 *     apart from a new link. Cleared on success, cancel and fatal errors.
 *   - `dd_checkout_pending`: a hand-off for a *different* user than the
 *     current session, already exchanged but held back until the customer
 *     confirms the account switch. Without this step a crafted
 *     `?handoff=` link could silently swap the victim's checkout for the
 *     attacker's session (login CSRF). Short-lived and scoped to /checkout.
 *   - `dd_checkout_done` — a read-only, short-lived (≤ 10 min) confirmation
 *     session set after an order is placed, scoped to the confirmation path.
 *     The confirmation page loads the order's code and total from the API
 *     with it instead of trusting query-string values.
 *
 * The (de)serialization and the hand-off decision are pure and unit-tested;
 * the cookie I/O is a thin wrapper over `next/headers`.
 */
import { cookies } from 'next/headers';
import { z } from 'zod';
import { cookieSecure } from './env.js';
import { createLogger } from './log.js';

export const SESSION_COOKIE = 'dd_checkout';
export const CONFIRMATION_COOKIE = 'dd_checkout_done';
export const PENDING_COOKIE = 'dd_checkout_pending';
export const PENDING_PATH = '/checkout';
/** Where the customer confirms or declines an account switch (L-9). */
export const SWITCH_ACCOUNT_PATH = '/checkout/switch-account';
/** Upper bound on how long an account switch may wait for confirmation. */
export const PENDING_MAX_AGE_SECONDS = 300;

const log = createLogger('session');
export const CONFIRMATION_PATH = '/checkout/confirmation';
/** Upper bound on the confirmation session, whatever the token TTL. */
export const CONFIRMATION_MAX_AGE_SECONDS = 600;

const sessionSchema = z.object({
  accessToken: z.string().min(1),
  cartId: z.string().uuid(),
  deliveryAddressId: z.string().uuid(),
  /** Hex SHA-256 of the hand-off token this session was exchanged from. */
  handoffDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  /** Tip chosen in the app (M-31), or null when none was handed off. */
  driverTipCents: z.number().int().nullable(),
  /** Epoch ms when the access token expires. */
  expiresAt: z.number().int().positive(),
  /** The user the access token belongs to (from the verified exchange). */
  userId: z.string().uuid(),
});

export type CheckoutSession = z.infer<typeof sessionSchema>;

const confirmationSchema = z.object({
  accessToken: z.string().min(1),
  orderId: z.string().uuid(),
});

export type ConfirmationSession = z.infer<typeof confirmationSchema>;

export function serializeSession(session: CheckoutSession): string {
  return JSON.stringify(session);
}

/**
 * A malformed cookie is treated exactly like a missing one: the caller
 * falls back to "no session". It is logged with the cookie name only. The
 * parse error itself is not logged, because V8's SyntaxError message
 * quotes the input, and the session cookie carries an access token.
 */
function parseJson(raw: string | undefined, cookieName: string): unknown {
  if (raw === undefined || raw.length === 0) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    log.warn('ignoring a malformed checkout cookie', {
      source: cookieName,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return undefined;
  }
}

/** Parse a raw cookie value back into a session, or null if malformed. */
export function parseSession(raw: string | undefined): CheckoutSession | null {
  const result = sessionSchema.safeParse(parseJson(raw, SESSION_COOKIE));
  return result.success ? result.data : null;
}

export function parseConfirmation(raw: string | undefined): ConfirmationSession | null {
  const result = confirmationSchema.safeParse(parseJson(raw, CONFIRMATION_COOKIE));
  return result.success ? result.data : null;
}

/** Hex SHA-256 of a hand-off token (Web Crypto: works in Node and edge). */
export async function digestHandoff(handoff: string): Promise<string> {
  const bytes = new TextEncoder().encode(handoff);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}

export type HandoffDecision = 'exchange' | 'review' | 'confirm' | 'expired';

/**
 * What to do with an incoming request (L-9):
 *   - the same hand-off as the current session (reload, double submit) →
 *     go to review;
 *   - the same hand-off as the one pending an account-switch confirmation →
 *     back to the confirmation step (the token is single-use, so it cannot
 *     be exchanged again);
 *   - any other hand-off → exchange it (`decideSessionReplacement` then
 *     says whether the result replaces the cookie or waits for consent);
 *   - no hand-off → review if a session exists, otherwise the link expired.
 */
export function decideHandoff(
  existing: CheckoutSession | null,
  handoffDigest: string | null,
  pending: CheckoutSession | null = null,
): HandoffDecision {
  if (handoffDigest !== null) {
    if (existing !== null && existing.handoffDigest === handoffDigest) return 'review';
    if (pending !== null && pending.handoffDigest === handoffDigest) return 'confirm';
    return 'exchange';
  }
  return existing !== null ? 'review' : 'expired';
}

export type ReplacementDecision = 'replace' | 'confirm';

/**
 * Whether a freshly exchanged session may replace the current one without
 * asking (L-9): yes when there is no session or it belongs to the same
 * user; otherwise the customer confirms the account switch first.
 */
export function decideSessionReplacement(
  existing: CheckoutSession | null,
  exchangedUserId: string,
): ReplacementDecision {
  return existing === null || existing.userId === exchangedUserId ? 'replace' : 'confirm';
}

export function confirmationMaxAgeSeconds(
  tokenExpiresAt: number,
  now: number = Date.now(),
): number {
  const remaining = Math.floor((tokenExpiresAt - now) / 1000);
  return Math.max(0, Math.min(CONFIRMATION_MAX_AGE_SECONDS, remaining));
}

export async function setCheckoutSession(
  session: CheckoutSession,
  maxAgeSeconds: number,
): Promise<void> {
  const store = await cookies();
  store.set(SESSION_COOKIE, serializeSession(session), {
    httpOnly: true,
    secure: cookieSecure(),
    sameSite: 'lax',
    path: '/',
    maxAge: maxAgeSeconds,
  });
}

export async function getCheckoutSession(): Promise<CheckoutSession | null> {
  const store = await cookies();
  return parseSession(store.get(SESSION_COOKIE)?.value);
}

export async function clearCheckoutSession(): Promise<void> {
  const store = await cookies();
  store.set(SESSION_COOKIE, '', {
    httpOnly: true,
    secure: cookieSecure(),
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  });
}

export async function setPendingSession(
  session: CheckoutSession,
  maxAgeSeconds: number,
): Promise<void> {
  const store = await cookies();
  store.set(PENDING_COOKIE, serializeSession(session), {
    httpOnly: true,
    secure: cookieSecure(),
    sameSite: 'lax',
    path: PENDING_PATH,
    maxAge: Math.max(0, Math.min(PENDING_MAX_AGE_SECONDS, maxAgeSeconds)),
  });
}

export async function getPendingSession(): Promise<CheckoutSession | null> {
  const store = await cookies();
  return parseSession(store.get(PENDING_COOKIE)?.value);
}

export async function clearPendingSession(): Promise<void> {
  const store = await cookies();
  store.set(PENDING_COOKIE, '', {
    httpOnly: true,
    secure: cookieSecure(),
    sameSite: 'lax',
    path: PENDING_PATH,
    maxAge: 0,
  });
}

export async function setConfirmationSession(
  session: ConfirmationSession,
  maxAgeSeconds: number,
): Promise<void> {
  if (maxAgeSeconds <= 0) return;
  const store = await cookies();
  store.set(CONFIRMATION_COOKIE, JSON.stringify(session), {
    httpOnly: true,
    secure: cookieSecure(),
    sameSite: 'lax',
    path: CONFIRMATION_PATH,
    maxAge: maxAgeSeconds,
  });
}

export async function getConfirmationSession(): Promise<ConfirmationSession | null> {
  const store = await cookies();
  return parseConfirmation(store.get(CONFIRMATION_COOKIE)?.value);
}
