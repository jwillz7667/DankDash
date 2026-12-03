/**
 * Server-only access to the API tokens in the portal session (H-18).
 *
 * The Auth.js `session` callback no longer exposes `accessToken` /
 * `refreshToken` (that object is served as JSON at `/api/auth/session` to
 * any same-origin script). Server code that needs to call the API decodes
 * the encrypted session cookie directly with `getToken`, which never
 * crosses into a client bundle: it imports `next/headers`, which Next
 * refuses to compile into client components.
 *
 * `getToken` does not run the `jwt` callback, so it never refreshes. That
 * is deliberate: token rotation happens once per request in middleware,
 * which forwards the rotated cookie to the downstream handler (see
 * `lib/auth/middleware-handler.ts`). By the time a route handler, server
 * action or server component runs, the cookie it reads is already fresh.
 */
import { getToken, type JWT } from '@auth/core/jwt';
import { headers } from 'next/headers';
import { loadServerEnv } from '../env.js';

/** Matches the HTTPS (`__Secure-`) session cookie or one of its chunks. */
const SECURE_SESSION_COOKIE = /(?:^|;\s*)__Secure-authjs\.session-token(?:\.\d+)?=/u;

/**
 * Decode the session JWT from a request's headers. Returns null when there
 * is no cookie or it fails to decrypt (wrong secret, tampered, expired).
 */
export async function readSessionTokenFromHeaders(
  requestHeaders: Headers,
  secret: string,
): Promise<JWT | null> {
  const cookie = requestHeaders.get('cookie') ?? '';
  return getToken({
    req: { headers: requestHeaders },
    secret,
    secureCookie: SECURE_SESSION_COOKIE.test(cookie),
  });
}

/** Decode the current request's session JWT (route handlers, actions, RSC). */
export async function readSessionToken(): Promise<JWT | null> {
  const incoming = await headers();
  return readSessionTokenFromHeaders(new Headers(incoming), loadServerEnv().AUTH_SECRET);
}

export type SessionGate = 'full' | 'mfa-enrollment' | 'invite-acceptance';

/**
 * Which session states may call the API for a given purpose. Fails closed:
 * a dead session (`error`) is never usable, and a session that still owes
 * MFA enrollment or an invite acceptance is only usable by the flow that
 * resolves it.
 */
export function isSessionUsable(token: JWT | null, gate: SessionGate = 'full'): token is JWT {
  if (token === null) return false;
  if (token.error !== undefined) return false;
  if (typeof token.accessToken !== 'string' || token.accessToken.length === 0) return false;
  const mfaPending = token.mfaRequired;
  const invitePending = token.inviteAcceptanceRequired === true;
  switch (gate) {
    case 'full':
      return !mfaPending && !invitePending;
    case 'mfa-enrollment':
      return mfaPending;
    case 'invite-acceptance':
      return !mfaPending;
  }
}
