/**
 * Auth.js v5 (next-auth) configuration for the portal.
 *
 * - **Credentials provider** posts to `/v1/auth/login` on the DankDash API
 *   and stores the resulting JWT pair in the encrypted JWT session
 *   cookie. Auth.js does not manage user passwords itself — it relays
 *   them to our API once and never sees them again.
 *
 * - **Two-step MFA flow.** The login form submits twice when the API
 *   responds `mfa_required`. The page renders a 6-digit code input on
 *   that response and re-submits with `mode='mfa'` carrying the same
 *   email + the code + the `challengeId` from the first response. The
 *   *first* leg throws `MfaRequiredError` from `authorize` (we don't
 *   want a half-authenticated cookie); the *second* leg returns the
 *   user once the API has accepted the TOTP. The thrown error's `code`
 *   field reaches the client as `SignInResponse.code === 'mfa_required'`,
 *   which is how the login form tells "needs MFA" apart from "wrong
 *   password" (the latter still resolves to a null return).
 *
 * - **Token refresh** happens inside the `jwt` callback whenever the
 *   incoming token's `accessTokenExpiresAt` is within the refresh
 *   window. Concurrent callers (parallel SSR fetches on one page render)
 *   share a single in-flight refresh — the API rotates refresh tokens and
 *   treats reuse of a consumed token as theft, revoking the whole family.
 *   A refresh the API *rejects* (4xx) sets
 *   `token.error = 'RefreshAccessTokenError'`, which middleware turns
 *   into a forced re-login; once set, no further refresh is attempted for
 *   that session. A *transient* failure (network, 5xx, 429) leaves the
 *   token untouched so a later request can retry.
 *
 * - **Portal entry gate (C-6).** Portal roles sign in normally. Any
 *   other role (an invited `customer`) is admitted only when it holds at
 *   least one staff membership, accepted or pending; a user with only
 *   pending invites gets `inviteAcceptanceRequired` and middleware keeps
 *   them on `/invitations` until they accept one.
 *
 * - **2FA enforcement** for `manager` / `owner` / `admin`, and for any
 *   user holding an accepted `manager` / `owner` staff seat, is delegated
 *   to middleware (since the cookie is already minted by the time we
 *   get here). The session carries `mfaRequired: boolean` so middleware
 *   can force a redirect to `/two-factor` until enrollment completes
 *   (C-5). The API is authoritative: it flags `mfaEnrollmentRequired`
 *   and refuses everything but the enrollment allowlist until then.
 *
 * - **Server-side session updates.** After MFA enrollment or an invite
 *   acceptance the session must change (new tokens, new role). Route
 *   handlers call `unstable_update` with a `portalUpdate` request; the
 *   `jwt` callback applies it only after the API confirms it (`GET
 *   /v1/me` with the adopted access token must name the same user, or a
 *   forced refresh succeeds). A forged `update()` from the browser can
 *   therefore never upgrade a session: it either carries tokens the
 *   attacker already holds for the same user, or does nothing.
 *
 * - **Tokens never reach the browser (H-18).** The `session` callback
 *   omits access and refresh tokens; server code reads them from the
 *   encrypted cookie via `lib/auth/session-token.ts`.
 *
 * - **Sign-out revokes the API session (L-8).** `events.signOut` posts the
 *   refresh token to `/v1/auth/logout` with the access token as bearer
 *   (refreshing first if it has expired); failures are logged.
 */
import { CredentialsSignin } from '@auth/core/errors';
import { type JWT } from '@auth/core/jwt';
import { type NextAuthConfig } from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import { z } from 'zod';
import { ApiClient, ApiError } from '../api/client.js';
import {
  holdsMfaStaffSeat,
  isPortalRole,
  requiresMfa,
  type DispensaryMembership,
  type LoginResponse,
  type MeResponse,
  type StaffRole,
  type UserRole,
} from '../api/types.js';
import { loadPublicEnv, loadServerEnv, resolveApiBaseUrl } from '../env.js';
import { createLogger } from '../log.js';
import { DEFAULT_CALLBACK_PATH, isSafeCallbackPath } from './callback-url.js';

const log = createLogger('auth');

/**
 * Thrown from `authorize()` when the API responds `mfa_required`. Auth.js
 * surfaces the `code` to the client (`SignInResponse.code`) so the login
 * form can render the TOTP input *only* in this case — without it, the
 * form can't distinguish "needs MFA" from "wrong password" since both
 * paths otherwise look like `CredentialsSignin`.
 */
export class MfaRequiredError extends CredentialsSignin {
  override code = 'mfa_required';
}

/**
 * Shape of the User object authorize() returns. Auth.js's base `User`
 * is too permissive (id/email are optional) — we narrow to a portal
 * shape locally and cast at the framework boundaries (authorize return
 * + jwt callback `user` parameter). Keeping this private to config.ts
 * means tokens never leak into the global `next-auth` User type used
 * by the session callback.
 */
interface AuthorizedPortalUser {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
  readonly role: UserRole;
  readonly mfaEnabled: boolean;
  readonly kycVerified: boolean;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly accessTokenExpiresAt: string;
  readonly refreshTokenExpiresAt: string;
  readonly mfaRequired: boolean;
  readonly inviteAcceptanceRequired: boolean;
  readonly pendingInviteCount: number;
  readonly dispensaryId: string | null;
  readonly dispensaryName: string | null;
  readonly staffRole: StaffRole | null;
}

// 60-second window before access-token expiry where we proactively
// refresh. Keeps a slow render from racing with the token's death.
const REFRESH_WINDOW_SECONDS = 60;

// Cookie ttl on the Auth.js session — matches the API's refresh-token
// TTL so the longest possible session never outlives the upstream
// credential.
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 14; // 14 days

interface CredentialsInput {
  readonly mode: 'password' | 'mfa';
  readonly email: string;
  readonly password: string;
  readonly mfaCode?: string;
  readonly challengeId?: string;
}

export interface BuildAuthConfigOptions {
  readonly apiBaseUrl: string;
  readonly authSecret: string;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Pure factory — takes all I/O dependencies as args so unit tests
 * can build an entirely deterministic config without touching env or
 * the real network. The lazy `resolveAuthConfig` below threads env
 * through this factory for production code.
 */
export function buildAuthConfig(options: BuildAuthConfigOptions): NextAuthConfig {
  const { apiBaseUrl, authSecret, fetchImpl } = options;

  return {
    secret: authSecret,
    // Explicit so the middleware's direct `Auth()` session call resolves
    // the same action URL next-auth would (see lib/auth/middleware-handler).
    basePath: '/api/auth',
    session: { strategy: 'jwt', maxAge: SESSION_MAX_AGE_SECONDS },
    pages: {
      signIn: '/login',
      error: '/login',
    },
    trustHost: true,
    providers: [
      Credentials({
        name: 'DankDash',
        credentials: {
          mode: { label: 'Mode', type: 'text' },
          email: { label: 'Email', type: 'email' },
          password: { label: 'Password', type: 'password' },
          mfaCode: { label: '2FA code', type: 'text' },
          challengeId: { label: 'Challenge ID', type: 'text' },
        },
        async authorize(rawCredentials) {
          const credentials = parseCredentials(rawCredentials);
          if (credentials === null) return null;

          const client = new ApiClient({
            baseUrl: apiBaseUrl,
            ...(fetchImpl !== undefined ? { fetchImpl } : {}),
          });
          let response: LoginResponse;
          try {
            response = await client.login({
              email: credentials.email,
              password: credentials.password,
              ...(credentials.mfaCode !== undefined ? { mfaCode: credentials.mfaCode } : {}),
            });
          } catch (err) {
            // Don't leak whether the email exists or the password was
            // wrong — both surface as a generic credentials error.
            if (err instanceof ApiError) {
              return null;
            }
            throw err;
          }

          if (response.status === 'mfa_required') {
            // First leg of the two-step. We throw a coded error
            // instead of returning null so the login form can tell
            // "needs MFA" apart from "wrong password" — both produce
            // CredentialsSignin otherwise. Auth.js exposes `code` on
            // the SignInResponse and as a query param on the error URL.
            throw new MfaRequiredError();
          }

          const { user, tokens } = response;
          const portalRole = isPortalRole(user.role);
          // The API flag is authoritative; the role check covers an API
          // that predates it.
          const enrollmentFlagged =
            response.mfaEnrollmentRequired === true || (requiresMfa(user.role) && !user.mfaEnabled);

          // Memberships decide both the dispensary context and, for a
          // non-portal role, whether the user may enter at all (C-6). An
          // unenrolled privileged user resolves them after enrollment.
          const memberships =
            enrollmentFlagged && portalRole
              ? null
              : await fetchMemberships(apiBaseUrl, tokens.accessToken, fetchImpl);
          // An accepted manager / owner seat requires 2FA even when the
          // global role does not (a driver who accepted a manager invite).
          const mfaRequired =
            enrollmentFlagged || (!user.mfaEnabled && holdsMfaStaffSeat(memberships));
          if (!portalRole && (memberships === null || memberships.length === 0)) {
            return null;
          }
          const context = deriveMembershipContext(user.role, memberships);

          const fullName = composeName(user.firstName, user.lastName);
          const authorized: AuthorizedPortalUser = {
            id: user.id,
            email: user.email,
            name: fullName,
            role: user.role,
            mfaEnabled: user.mfaEnabled,
            kycVerified: user.kycVerified,
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            accessTokenExpiresAt: tokens.accessTokenExpiresAt,
            refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
            mfaRequired,
            ...context,
          };
          // Cast to the framework's `User` — our extras ride along
          // into the jwt callback's `user` parameter, where we narrow
          // them back.
          return authorized;
        },
      }),
    ],
    callbacks: {
      /**
       * Every Auth.js-driven redirect (signIn/signOut with `redirectTo`)
       * stays on the portal origin (H-17). Relative paths must pass the
       * same single-leading-slash rule as the login form's callbackUrl.
       */
      redirect({ url, baseUrl }) {
        return resolveSafeRedirect(url, baseUrl);
      },
      async jwt({ token, user, trigger, session }) {
        if (trigger === 'signIn' || trigger === 'signUp') {
          // First-leg sign-in: `user` is the object authorize() returned.
          // Auth.js v5 types `user` as always-defined here, but the
          // runtime only populates it when `trigger` indicates sign-in,
          // so gate on the trigger rather than a truthiness check.
          const portalUser = user as unknown as AuthorizedPortalUser;
          token.userId = portalUser.id;
          token.email = portalUser.email;
          token.name = portalUser.name;
          token.role = portalUser.role;
          token.mfaEnabled = portalUser.mfaEnabled;
          token.kycVerified = portalUser.kycVerified;
          token.accessToken = portalUser.accessToken;
          token.refreshToken = portalUser.refreshToken;
          token.accessTokenExpiresAt = portalUser.accessTokenExpiresAt;
          token.refreshTokenExpiresAt = portalUser.refreshTokenExpiresAt;
          token.mfaRequired = portalUser.mfaRequired;
          token.inviteAcceptanceRequired = portalUser.inviteAcceptanceRequired;
          token.pendingInviteCount = portalUser.pendingInviteCount;
          token.dispensaryId = portalUser.dispensaryId;
          token.dispensaryName = portalUser.dispensaryName;
          token.staffRole = portalUser.staffRole;
          delete token.error;
          return token;
        }

        if (trigger === 'update') {
          // Only a well-formed `portalUpdate` is acted on, and only after
          // the API vouches for it (see applyPortalSessionUpdate). Any
          // other payload (e.g. a browser POST to /api/auth/session trying
          // to flip `mfaRequired`) leaves the token untouched.
          const request = parsePortalSessionUpdate(session);
          if (request === null) return token;
          return applyPortalSessionUpdate(token, request, apiBaseUrl, fetchImpl);
        }

        if (token.error === 'RefreshAccessTokenError') {
          // The API already rejected this session's refresh token.
          // Re-attempting on every request hammers /v1/auth/refresh
          // (and trips its rate limit) for a session that can only end
          // in re-login — middleware sees the error and clobbers the
          // cookie on the next page navigation.
          return token;
        }

        if (!isAccessTokenExpiringSoon(token.accessTokenExpiresAt)) {
          return token;
        }

        const result = await refreshAccessTokenOnce(token.refreshToken, apiBaseUrl, fetchImpl);
        if (result.status === 'refreshed') {
          token.accessToken = result.tokens.accessToken;
          token.refreshToken = result.tokens.refreshToken;
          token.accessTokenExpiresAt = result.tokens.accessTokenExpiresAt;
          token.refreshTokenExpiresAt = result.tokens.refreshTokenExpiresAt;
          delete token.error;
          return token;
        }
        if (result.status === 'rejected') {
          token.error = 'RefreshAccessTokenError';
          return token;
        }
        // Transient failure (network blip, API 5xx, refresh rate limit):
        // keep the session intact and let a later request retry. Forcing
        // a re-login over a blip would be worse than one render with an
        // expired access token.
        return token;
      },
      session({ session, token }) {
        session.user = {
          id: token.userId,
          // email/name inherit from DefaultJWT as optional + nullable;
          // we wrote them in the jwt callback above, so we coerce
          // back to the non-null portal shape here.
          email: token.email ?? '',
          name: token.name ?? null,
          role: token.role,
          mfaEnabled: token.mfaEnabled,
          kycVerified: token.kycVerified,
          // Auth.js types session.user as `AdapterUser & PortalShape`,
          // and AdapterUser requires `emailVerified`. We don't use the
          // database adapter path so this field is meaningless — set
          // it to null to satisfy the intersection.
          emailVerified: null,
        };
        // H-18: no accessToken / refreshToken here. This object is what
        // GET /api/auth/session returns to browser JavaScript.
        session.mfaRequired = token.mfaRequired;
        // Cookies minted before C-6 lack these fields.
        session.inviteAcceptanceRequired = token.inviteAcceptanceRequired === true;
        session.pendingInviteCount = token.pendingInviteCount ?? 0;
        session.dispensaryId = token.dispensaryId;
        session.dispensaryName = token.dispensaryName;
        session.staffRole = token.staffRole;
        if (token.error !== undefined) {
          session.error = token.error;
        }
        return session;
      },
    },
    events: {
      async signOut(message) {
        const token = 'token' in message ? message.token : null;
        if (token === null || typeof token.refreshToken !== 'string') return;
        await revokeApiSession(token, apiBaseUrl, fetchImpl);
      },
    },
  };
}

/**
 * L-8: signing out of the portal must end the API session too, or the
 * refresh token in the discarded cookie stays usable for 14 days.
 *
 * `/v1/auth/logout` sits behind the API's JWT guard, so the call carries
 * the session's access token. When that token is expired (or about to
 * be), the refresh token is rotated first and the logout goes out with
 * the new pair; logging out with the new refresh token revokes the same
 * session. A refresh the API rejects means the session is already dead,
 * so there is nothing left to revoke. Failures are logged (the cookie is
 * cleared regardless).
 */
async function revokeApiSession(
  token: JWT,
  apiBaseUrl: string,
  fetchImpl?: typeof fetch,
): Promise<void> {
  let accessToken = token.accessToken;
  let refreshToken = token.refreshToken;
  if (typeof accessToken !== 'string' || isAccessTokenExpiringSoon(token.accessTokenExpiresAt)) {
    const outcome = await refreshAccessTokenOnce(refreshToken, apiBaseUrl, fetchImpl);
    if (outcome.status === 'rejected') {
      log.info('sign-out skipped API revocation: the refresh token is already invalid', {
        userId: token.userId,
      });
      return;
    }
    if (outcome.status === 'transient') {
      log.error('sign-out could not revoke the API session: refresh before logout failed', {
        userId: token.userId,
      });
      return;
    }
    accessToken = outcome.tokens.accessToken;
    refreshToken = outcome.tokens.refreshToken;
  }
  const client = new ApiClient({
    baseUrl: apiBaseUrl,
    accessToken,
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
  });
  try {
    await client.logout(refreshToken);
  } catch (error) {
    log.error('sign-out could not revoke the API session', { error });
  }
}

// ---------------------------------------------------------------------------
// Membership context (C-6)
// ---------------------------------------------------------------------------

interface MembershipContext {
  readonly inviteAcceptanceRequired: boolean;
  readonly pendingInviteCount: number;
  readonly dispensaryId: string | null;
  readonly dispensaryName: string | null;
  readonly staffRole: StaffRole | null;
}

const PLATFORM_ADMIN_ROLES: ReadonlySet<UserRole> = new Set<UserRole>(['admin', 'superadmin']);

/**
 * The first accepted membership is the active dispensary (the API orders
 * by `joinedAt`). Pending invites never become the active context; a
 * non-admin user whose memberships are all pending must accept one first.
 * `memberships === null` means "not fetched" (MFA pending) or "fetch
 * failed": no context, no forced invite screen.
 */
export function deriveMembershipContext(
  role: UserRole,
  memberships: readonly DispensaryMembership[] | null,
): MembershipContext {
  if (memberships === null) {
    return {
      inviteAcceptanceRequired: false,
      pendingInviteCount: 0,
      dispensaryId: null,
      dispensaryName: null,
      staffRole: null,
    };
  }
  const active = memberships.find((m) => m.acceptedAt !== null) ?? null;
  const pendingInviteCount = memberships.filter((m) => m.acceptedAt === null).length;
  return {
    inviteAcceptanceRequired:
      active === null && pendingInviteCount > 0 && !PLATFORM_ADMIN_ROLES.has(role),
    pendingInviteCount,
    dispensaryId: active === null ? null : (active.dispensaryId ?? active.id),
    dispensaryName: active === null ? null : (active.dispensaryName ?? active.displayName),
    staffRole: active?.staffRole ?? null,
  };
}

// ---------------------------------------------------------------------------
// Server-side session updates (C-5 enrollment, C-6 invite acceptance)
// ---------------------------------------------------------------------------

const AdoptTokensSchema = z
  .object({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    accessTokenExpiresAt: z.string().min(1),
    refreshTokenExpiresAt: z.string().min(1),
  })
  .strip();

const PortalSessionUpdateSchema = z.discriminatedUnion('kind', [
  /** Swap in the token pair returned by /v1/auth/mfa/confirm. */
  z.object({ kind: z.literal('adopt'), tokens: AdoptTokensSchema }),
  /** Rotate the current refresh token and re-read role + memberships. */
  z.object({ kind: z.literal('reload') }),
]);

export type PortalSessionUpdate = z.infer<typeof PortalSessionUpdateSchema>;

function parsePortalSessionUpdate(payload: unknown): PortalSessionUpdate | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const parsed = PortalSessionUpdateSchema.safeParse(
    (payload as Record<string, unknown>)['portalUpdate'],
  );
  return parsed.success ? parsed.data : null;
}

/**
 * Apply a `portalUpdate`. Fails closed: whenever the API cannot vouch for
 * the change, the token is returned unchanged (and the event logged).
 */
async function applyPortalSessionUpdate(
  token: JWT,
  request: PortalSessionUpdate,
  apiBaseUrl: string,
  fetchImpl?: typeof fetch,
): Promise<JWT> {
  let tokens: {
    accessToken: string;
    refreshToken: string;
    accessTokenExpiresAt: string;
    refreshTokenExpiresAt: string;
  };
  if (request.kind === 'adopt') {
    tokens = request.tokens;
  } else {
    const outcome = await refreshAccessTokenOnce(token.refreshToken, apiBaseUrl, fetchImpl);
    if (outcome.status === 'rejected') {
      token.error = 'RefreshAccessTokenError';
      return token;
    }
    if (outcome.status === 'transient') {
      log.warn('session reload deferred: refresh failed transiently', { userId: token.userId });
      return token;
    }
    tokens = outcome.tokens;
  }

  let me: MeResponse;
  try {
    me = await new ApiClient({
      baseUrl: apiBaseUrl,
      accessToken: tokens.accessToken,
      ...(fetchImpl !== undefined ? { fetchImpl } : {}),
    }).me();
  } catch (error) {
    log.warn('session update rejected: /v1/me failed for the new tokens', {
      kind: request.kind,
      userId: token.userId,
      error,
    });
    return token;
  }
  if (me.id !== token.userId) {
    log.error('session update rejected: tokens belong to a different user', {
      kind: request.kind,
      userId: token.userId,
    });
    return token;
  }

  const roleRequiresMfa = requiresMfa(me.role) && !me.mfaEnabled;
  const memberships = roleRequiresMfa
    ? null
    : await fetchMemberships(apiBaseUrl, tokens.accessToken, fetchImpl);
  // Same rule as the API's mfaEnrollmentRequired (H-15, C-5): a privileged
  // global role or an accepted manager / owner seat, while MFA is off.
  const mfaRequired = roleRequiresMfa || (!me.mfaEnabled && holdsMfaStaffSeat(memberships));
  const context = deriveMembershipContext(me.role, memberships);

  token.accessToken = tokens.accessToken;
  token.refreshToken = tokens.refreshToken;
  token.accessTokenExpiresAt = tokens.accessTokenExpiresAt;
  token.refreshTokenExpiresAt = tokens.refreshTokenExpiresAt;
  token.role = me.role;
  token.mfaEnabled = me.mfaEnabled;
  token.kycVerified = me.kycVerified;
  token.name = composeName(me.firstName, me.lastName);
  token.mfaRequired = mfaRequired;
  token.inviteAcceptanceRequired = context.inviteAcceptanceRequired;
  token.pendingInviteCount = context.pendingInviteCount;
  token.dispensaryId = context.dispensaryId;
  token.dispensaryName = context.dispensaryName;
  token.staffRole = context.staffRole;
  delete token.error;
  return token;
}

/** Exported for tests: the Auth.js `redirect` callback body. */
export function resolveSafeRedirect(url: string, baseUrl: string): string {
  if (isSafeCallbackPath(url)) return `${baseUrl}${url}`;
  if (URL.canParse(url) && URL.canParse(baseUrl)) {
    const target = new URL(url);
    if (target.origin === new URL(baseUrl).origin && isSafeCallbackPath(target.pathname)) {
      return target.toString();
    }
  }
  return `${baseUrl}${DEFAULT_CALLBACK_PATH}`;
}

function parseCredentials(raw: unknown): CredentialsInput | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Record<string, unknown>;
  const mode = candidate['mode'];
  const email = candidate['email'];
  const password = candidate['password'];
  if (mode !== 'password' && mode !== 'mfa') return null;
  if (typeof email !== 'string' || email.length === 0) return null;
  if (typeof password !== 'string' || password.length === 0) return null;
  const mfaCode = candidate['mfaCode'];
  const challengeId = candidate['challengeId'];
  return {
    mode,
    email,
    password,
    ...(typeof mfaCode === 'string' && mfaCode.length > 0 ? { mfaCode } : {}),
    ...(typeof challengeId === 'string' && challengeId.length > 0 ? { challengeId } : {}),
  };
}

function composeName(first: string | null, last: string | null): string | null {
  const f = first?.trim() ?? '';
  const l = last?.trim() ?? '';
  if (f.length === 0 && l.length === 0) return null;
  return `${f} ${l}`.trim();
}

function isAccessTokenExpiringSoon(expiresAt: string): boolean {
  const expiry = Date.parse(expiresAt);
  if (Number.isNaN(expiry)) return true; // unparseable -> refresh immediately
  return expiry - Date.now() < REFRESH_WINDOW_SECONDS * 1000;
}

interface RefreshedTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly accessTokenExpiresAt: string;
  readonly refreshTokenExpiresAt: string;
}

type RefreshOutcome =
  | { readonly status: 'refreshed'; readonly tokens: RefreshedTokens }
  /** The API rejected the token (4xx) — it is dead; never retry it. */
  | { readonly status: 'rejected' }
  /** Network / 5xx / 429 — the token may still be good; retry later. */
  | { readonly status: 'transient' };

/**
 * In-flight refresh de-duplication, keyed by refresh-token value.
 *
 * The API rotates refresh tokens and treats a second use of an
 * already-consumed token as theft — it revokes the whole token family.
 * One page render fans out into parallel SSR fetches that each run the
 * jwt callback, so without de-dupe two concurrent requests race the
 * same refresh token: the first rotation wins, the second trips reuse
 * detection and bricks the session. Sharing the promise means every
 * concurrent caller gets the same rotated pair from a single POST.
 * Module scope is per server instance — exactly the blast radius of
 * the race (cross-instance races are already serialized by the cookie).
 */
const inFlightRefreshes = new Map<string, Promise<RefreshOutcome>>();

function refreshAccessTokenOnce(
  refreshToken: string,
  apiBaseUrl: string,
  fetchImpl?: typeof fetch,
): Promise<RefreshOutcome> {
  const existing = inFlightRefreshes.get(refreshToken);
  if (existing !== undefined) return existing;
  const pending = refreshAccessToken(refreshToken, apiBaseUrl, fetchImpl).finally(() => {
    inFlightRefreshes.delete(refreshToken);
  });
  inFlightRefreshes.set(refreshToken, pending);
  return pending;
}

/**
 * `GET /v1/me/dispensaries` with the given bearer token. The endpoint is
 * user-scoped (no `X-Dispensary-Id`) and lists pending invites too.
 *
 * Fail-open for sign-in: any error (network, 5xx, parse) is logged and
 * returns null, so the dashboard renders its "no dispensary context"
 * state instead of blocking sign-in. A non-portal role with a null result
 * is still refused entry by `authorize`.
 */
async function fetchMemberships(
  apiBaseUrl: string,
  accessToken: string,
  fetchImpl?: typeof fetch,
): Promise<readonly DispensaryMembership[] | null> {
  const client = new ApiClient({
    baseUrl: apiBaseUrl,
    accessToken,
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
  });
  try {
    const response = await client.listMyDispensaries();
    const list: unknown = response.memberships;
    if (!Array.isArray(list)) {
      log.error('dispensary memberships response is malformed');
      return null;
    }
    return response.memberships;
  } catch (error) {
    log.warn('could not load dispensary memberships', { error });
    return null;
  }
}

async function refreshAccessToken(
  refreshToken: string,
  apiBaseUrl: string,
  fetchImpl?: typeof fetch,
): Promise<RefreshOutcome> {
  const client = new ApiClient({
    baseUrl: apiBaseUrl,
    refreshToken,
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
  });
  try {
    const { tokens } = await client.refresh(refreshToken);
    return {
      status: 'refreshed',
      tokens: {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        accessTokenExpiresAt: tokens.accessTokenExpiresAt,
        refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
      },
    };
  } catch (err) {
    // 429 is the refresh endpoint's own rate limit — the token may be
    // perfectly valid, so it must not be treated as a rejection.
    if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429) {
      log.warn('refresh token rejected by the API; session must re-login', {
        status: err.status,
        code: err.code,
      });
      return { status: 'rejected' };
    }
    log.warn('refresh failed transiently; keeping the session', { error: err });
    return { status: 'transient' };
  }
}

/**
 * Threads env through `buildAuthConfig`. The `auth.ts` shim at the
 * src root calls this once at server boot; tests build their own
 * config via `buildAuthConfig` directly.
 */
export function resolveAuthConfig(): NextAuthConfig {
  const publicEnv = loadPublicEnv();
  const serverEnv = loadServerEnv();
  const apiBaseUrl = resolveApiBaseUrl(serverEnv, publicEnv);
  return buildAuthConfig({ apiBaseUrl, authSecret: serverEnv.AUTH_SECRET });
}
