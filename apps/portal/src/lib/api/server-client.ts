/**
 * Helper for building an `ApiClient` inside a server context (route
 * handler, server action, server component). Decodes the encrypted
 * Auth.js session cookie server-side (`lib/auth/session-token.ts`),
 * injects the access token, and wires the API base URL from env.
 *
 * The returned client is request-scoped — never cache it across requests
 * or it will leak tokens.
 *
 * Two deliberate restrictions (L-8 / H-18):
 *
 *   - **Fails closed on half-authenticated sessions.** A session with a
 *     dead refresh token (`error`), outstanding MFA enrollment, or only
 *     pending invites gets `null`, exactly like no session. Those states
 *     have their own narrowly-scoped helpers (`buildSessionApiClient` with
 *     an explicit gate) used only by the flows that resolve them.
 *   - **No refresh token on the client.** Token rotation happens once per
 *     request in middleware, which persists the rotated pair to the cookie
 *     and forwards it to this handler. A refresh-on-401 here could not be
 *     written back from a server component, and the next request would
 *     replay the consumed refresh token, tripping the API's reuse
 *     detection and revoking the whole session family.
 *
 * The access token itself is never returned to callers: pages hand the
 * realtime client a ticket endpoint instead (`/api/portal/realtime/ticket`).
 */
import { type JWT } from '@auth/core/jwt';
import { isSessionUsable, readSessionToken, type SessionGate } from '../auth/session-token.js';
import { loadPublicEnv, loadServerEnv, resolveApiBaseUrl } from '../env.js';
import { ApiClient } from './client.js';
import { type StaffRole, type UserRole } from './types.js';

export interface ServerApiContext {
  readonly client: ApiClient;
  readonly user: {
    readonly id: string;
    readonly email: string;
    readonly role: UserRole;
  };
  /**
   * Active dispensary the client is scoped to. Null when the user has
   * no accepted memberships — vendor-scoped pages should redirect to a
   * picker (or render an empty state) rather than calling the API.
   */
  readonly dispensary: {
    readonly id: string;
    readonly name: string;
    readonly staffRole: StaffRole;
  } | null;
}

/**
 * Pure projection from a decoded session token to the server context.
 * Exported for tests.
 */
export function contextFromToken(
  token: JWT | null,
  baseUrl: string,
  gate: SessionGate = 'full',
  fetchImpl?: typeof fetch,
): ServerApiContext | null {
  if (!isSessionUsable(token, gate)) return null;

  const dispensary =
    token.dispensaryId !== null && token.dispensaryName !== null && token.staffRole !== null
      ? { id: token.dispensaryId, name: token.dispensaryName, staffRole: token.staffRole }
      : null;

  const client = new ApiClient({
    baseUrl,
    accessToken: token.accessToken,
    ...(dispensary !== null ? { dispensaryId: dispensary.id } : {}),
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
  });

  return {
    client,
    user: { id: token.userId, email: token.email ?? '', role: token.role },
    dispensary,
  };
}

function apiBaseUrl(): string {
  return resolveApiBaseUrl(loadServerEnv(), loadPublicEnv());
}

/**
 * Build a request-scoped API client bound to the caller's fully
 * authenticated session. Returns `null` when there is no usable session —
 * callers treat that as "redirect to /login" (pages) or 401 (handlers).
 */
export async function buildServerApiClient(): Promise<ServerApiContext | null> {
  return contextFromToken(await readSessionToken(), apiBaseUrl(), 'full');
}

/**
 * Same as `buildServerApiClient` but for the flows that resolve a pending
 * session state: `'mfa-enrollment'` (C-5) or `'invite-acceptance'` (C-6).
 */
export async function buildSessionApiClient(gate: SessionGate): Promise<ServerApiContext | null> {
  return contextFromToken(await readSessionToken(), apiBaseUrl(), gate);
}
