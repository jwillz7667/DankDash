/**
 * Checkout session cookies. The exchanged access token never reaches the
 * browser as JS-readable state — it lives in httpOnly cookies set by Server
 * Actions and read back only on the server.
 *
 * Two cookies (L-9):
 *
 *   - `dd_checkout` — the in-progress checkout: token, cart, address, the
 *     tip handed off from the app, and a SHA-256 digest of the hand-off token
 *     it came from. A *different* hand-off always replaces it (the digest is
 *     how a reload or strict-mode double submit of the *same* link is told
 *     apart from a new link). Cleared on success, cancel and fatal errors.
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

export type HandoffDecision = 'exchange' | 'review' | 'expired';

/**
 * What to do with an incoming request (L-9):
 *   - a hand-off token that differs from the one behind the current session
 *     (or no session) → exchange it and replace the cookie;
 *   - the same hand-off again (reload, double submit) → go to review;
 *   - no hand-off → review if a session exists, otherwise the link expired.
 */
export function decideHandoff(
  existing: CheckoutSession | null,
  handoffDigest: string | null,
): HandoffDecision {
  if (handoffDigest !== null) {
    return existing !== null && existing.handoffDigest === handoffDigest ? 'review' : 'exchange';
  }
  return existing !== null ? 'review' : 'expired';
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
