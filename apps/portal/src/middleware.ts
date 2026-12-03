/**
 * Edge middleware — gates every route on a valid session cookie, rotates
 * the API tokens at most once per request (forwarding the rotated cookie
 * to the downstream handler), and sets the per-request nonce CSP.
 *
 *   - `/login` is public (a signed-in user landing there is bounced to
 *     `/dashboard`, or to the step they still owe).
 *   - `/api/auth/*` is always passthrough — Auth.js owns those.
 *   - Everything else requires a session. Without one we redirect to
 *     `/login?callbackUrl=<requested-path>`.
 *   - A session whose `mfaRequired` is true can only see `/two-factor`
 *     and the enrollment route handlers (C-5).
 *   - A session with only pending staff invites can only see
 *     `/invitations` (C-6).
 *   - A `RefreshAccessTokenError` clears the cookie and forces re-login.
 *
 * The routing graph is the pure `routeRequest` in
 * `lib/auth/middleware-routing`; the request/response plumbing lives in
 * `lib/auth/middleware-handler` (both unit-tested). This file only wires
 * env into them.
 */
import { type NextRequest, type NextResponse } from 'next/server';
import { resolveAuthConfig } from './lib/auth/config.js';
import { createPortalMiddleware } from './lib/auth/middleware-handler.js';
import { loadPublicEnv } from './lib/env.js';

const publicEnv = loadPublicEnv();

const handler = createPortalMiddleware({
  authConfig: resolveAuthConfig(),
  csp: {
    realtimeUrl: publicEnv.NEXT_PUBLIC_REALTIME_URL,
    ...(publicEnv.NEXT_PUBLIC_R2_PUBLIC_BASE_URL !== undefined
      ? { imageBaseUrl: publicEnv.NEXT_PUBLIC_R2_PUBLIC_BASE_URL }
      : {}),
    isDevelopment: process.env.NODE_ENV === 'development',
  },
});

export default function middleware(req: NextRequest): Promise<NextResponse> {
  return handler(req);
}

/**
 * Skip middleware only for real static files: Next's build output and
 * image optimizer, and the files that actually exist under `public/`
 * (`favicon.ico`, `robots.txt`, `brand/*`). The previous matcher skipped
 * ANY path ending in an image extension (e.g. `/orders/x.png`), which let
 * such paths reach route handlers without the session gate (L-8).
 */
export const config = {
  matcher: ['/((?!_next/static/|_next/image|favicon\\.ico$|robots\\.txt$|brand/).*)'],
};
