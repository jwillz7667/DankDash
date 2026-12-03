/**
 * Auth.js module augmentation.
 *
 *   - We augment `Session` and the `JWT` interfaces — not `User`. The
 *     base `User` shape is used in the session-callback's `session.user`
 *     intersection via `AdapterUser`, so adding fields to `User` would
 *     force every assignment to `session.user` to redundantly include
 *     them. Tokens and role live on `JWT` (server-only) and project
 *     into `Session` at the callback boundary.
 *
 *   - The fields authorize() returns above-and-beyond the base `User`
 *     shape (role, mfaEnabled, tokens, …) are typed via the local
 *     `AuthorizedUser` interface in `config.ts`; the credentials
 *     provider casts its return type, and the jwt callback casts its
 *     `user` parameter, so the type narrowing stays scoped to the
 *     callback site.
 *
 *   - `next-auth/jwt` is documented but cannot be augmented directly
 *     under `moduleResolution: 'bundler'` because it `export *`s from
 *     `@auth/core/jwt`. We augment the underlying module instead.
 */
import type { StaffRole, UserRole } from '../api/types.js';

declare module 'next-auth' {
  /**
   * What `auth()` and `GET /api/auth/session` return. **No API tokens**
   * (H-18): Auth.js serves this object as JSON to any same-origin script,
   * so the access and refresh tokens stay on the encrypted JWT cookie and
   * server code reads them through `lib/auth/session-token.ts`.
   */
  interface Session {
    user: {
      id: string;
      email: string;
      name: string | null;
      role: UserRole;
      mfaEnabled: boolean;
      kycVerified: boolean;
    };
    mfaRequired: boolean;
    /**
     * True when the user holds staff invites but no accepted membership
     * (C-6). Middleware confines such sessions to `/invitations`.
     */
    inviteAcceptanceRequired: boolean;
    /** Pending (not yet accepted) staff invites at sign-in / last reload. */
    pendingInviteCount: number;
    /**
     * Active dispensary context resolved at sign-in. Null when the user
     * holds no accepted memberships (e.g. a global admin without store
     * staffing) — the dashboard renders a "no dispensary context" state
     * and vendor-scoped requests will 403 until the user accepts an
     * invite.
     */
    dispensaryId: string | null;
    dispensaryName: string | null;
    staffRole: StaffRole | null;
    error?: 'RefreshAccessTokenError';
  }
}

declare module '@auth/core/jwt' {
  /** Server-only: lives in the encrypted session cookie, never sent to JS. */
  interface JWT {
    userId: string;
    role: UserRole;
    mfaEnabled: boolean;
    kycVerified: boolean;
    accessToken: string;
    refreshToken: string;
    accessTokenExpiresAt: string;
    refreshTokenExpiresAt: string;
    mfaRequired: boolean;
    /** Optional: cookies minted before C-6 do not carry it. */
    inviteAcceptanceRequired?: boolean;
    /** Optional: cookies minted before C-6 do not carry it. */
    pendingInviteCount?: number;
    dispensaryId: string | null;
    dispensaryName: string | null;
    staffRole: StaffRole | null;
    error?: 'RefreshAccessTokenError';
  }
}

export {};
