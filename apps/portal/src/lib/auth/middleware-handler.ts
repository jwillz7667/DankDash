/**
 * Edge middleware implementation (wired by `src/middleware.ts`).
 *
 * Why not `auth((req) => …)` from next-auth: that wrapper runs the `jwt`
 * callback (which rotates the API refresh token when the access token is
 * about to expire) and appends the re-encoded session cookie to the
 * *response* only. The page, route handler or server action that runs
 * after middleware still sees the *old* cookie on its request, decodes the
 * old refresh token and rotates it a second time. The API treats reuse of
 * a consumed refresh token as theft and revokes the whole family, which is
 * the "forced logout" in audit L-8.
 *
 * This handler asks Auth.js for the session the same way the wrapper does
 * (`GET {basePath}/session` through `Auth()`), then:
 *
 *   1. applies the pure routing decision (`routeRequest`),
 *   2. forwards the re-encoded session cookie to the downstream request
 *      (`NextResponse.next({ request: { headers } })`), so rotation
 *      happens exactly once per request and server code reads the rotated
 *      tokens, and
 *   3. persists it on the response for the browser.
 *
 * It also sets the per-request Content-Security-Policy with a fresh nonce
 * (L-8) on both the forwarded request (Next reads the nonce from it for
 * its own inline scripts) and the response.
 */
import { Auth, type AuthConfig } from '@auth/core';
import { NextResponse, type NextRequest } from 'next/server';
import { createLogger } from '../log.js';
import { buildContentSecurityPolicy, generateNonce, type CspOptions } from '../security/csp.js';
import {
  LOGIN_PATH,
  routeRequest,
  SESSION_COOKIE_NAMES,
  type MiddlewareSession,
} from './middleware-routing.js';

const log = createLogger('middleware');

export interface PortalMiddlewareOptions {
  readonly authConfig: AuthConfig;
  readonly csp: CspOptions;
}

/**
 * Replace (or delete) cookies in a `Cookie` request header according to a
 * list of `Set-Cookie` response headers. A Set-Cookie with an empty value,
 * `Max-Age=0` or an `Expires` in the past deletes the cookie.
 */
export function mergeSetCookiesIntoCookieHeader(
  cookieHeader: string,
  setCookies: readonly string[],
  now: Date = new Date(),
): string {
  const jar = new Map<string, string>();
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    jar.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }
  for (const header of setCookies) {
    const [pair = '', ...attributes] = header.split(';');
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (value.length === 0 || isExpired(attributes, now)) {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

function isExpired(attributes: readonly string[], now: Date): boolean {
  for (const raw of attributes) {
    const attr = raw.trim();
    const eq = attr.indexOf('=');
    const key = (eq === -1 ? attr : attr.slice(0, eq)).toLowerCase();
    const value = eq === -1 ? '' : attr.slice(eq + 1);
    if (key === 'max-age' && Number(value) <= 0) return true;
    if (key === 'expires') {
      const at = Date.parse(value);
      if (!Number.isNaN(at) && at <= now.getTime()) return true;
    }
  }
  return false;
}

function sessionActionUrl(req: NextRequest, basePath: string): URL {
  const envUrl = process.env['AUTH_URL'] ?? process.env['NEXTAUTH_URL'];
  if (envUrl !== undefined && envUrl.length > 0 && URL.canParse(envUrl)) {
    return new URL(`${basePath}/session`, new URL(envUrl).origin);
  }
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? req.nextUrl.host;
  const proto = (req.headers.get('x-forwarded-proto') ?? req.nextUrl.protocol).replace(/:$/u, '');
  return new URL(`${proto}://${host}${basePath}/session`);
}

async function loadSession(
  req: NextRequest,
  config: AuthConfig,
): Promise<{ session: MiddlewareSession; setCookies: string[] }> {
  const basePath = config.basePath ?? '/api/auth';
  const sessionRequest = new Request(sessionActionUrl(req, basePath), {
    headers: { cookie: req.headers.get('cookie') ?? '' },
  });
  const response = await Auth(sessionRequest, config);
  const setCookies = response.headers.getSetCookie();
  if (!response.ok) {
    log.error('session lookup failed in middleware', { status: response.status });
    return { session: null, setCookies };
  }
  const body = (await response.json()) as unknown;
  if (typeof body !== 'object' || body === null) return { session: null, setCookies };
  const record = body as Record<string, unknown>;
  const session: MiddlewareSession = {
    ...(typeof record['error'] === 'string' ? { error: record['error'] } : {}),
    mfaRequired: record['mfaRequired'] === true,
    inviteAcceptanceRequired: record['inviteAcceptanceRequired'] === true,
  };
  return { session, setCookies };
}

function clearSessionCookies(response: NextResponse): void {
  for (const name of SESSION_COOKIE_NAMES) {
    response.cookies.set(name, '', {
      path: '/',
      maxAge: 0,
      httpOnly: true,
      sameSite: 'lax',
      secure: name.startsWith('__Secure-'),
    });
  }
}

export function createPortalMiddleware(
  options: PortalMiddlewareOptions,
): (req: NextRequest) => Promise<NextResponse> {
  const basePath = options.authConfig.basePath ?? '/api/auth';
  return async function portalMiddleware(req: NextRequest): Promise<NextResponse> {
    const nonce = generateNonce();
    const csp = buildContentSecurityPolicy(nonce, options.csp);
    const path = req.nextUrl.pathname;

    // Auth.js owns its own routes — never gate them.
    if (path === basePath || path.startsWith(`${basePath}/`)) {
      const response = NextResponse.next();
      response.headers.set('Content-Security-Policy', csp);
      return response;
    }

    const { session, setCookies } = await loadSession(req, options.authConfig);
    const decision = routeRequest({ path, session });

    let response: NextResponse;
    if (decision.kind === 'next') {
      const forwarded = new Headers(req.headers);
      forwarded.set('x-nonce', nonce);
      forwarded.set('Content-Security-Policy', csp);
      if (setCookies.length > 0 && decision.clearSession !== true) {
        forwarded.set(
          'cookie',
          mergeSetCookiesIntoCookieHeader(req.headers.get('cookie') ?? '', setCookies),
        );
      }
      response = NextResponse.next({ request: { headers: forwarded } });
    } else if (path.startsWith('/api/')) {
      // A fetch() to a portal route handler must get a machine-readable
      // refusal, not a redirect to an HTML page it would follow and then
      // fail to parse.
      const unauthenticated = decision.to === LOGIN_PATH;
      response = NextResponse.json(
        {
          error: unauthenticated
            ? { code: 'UNAUTHENTICATED', message: 'sign in required', details: {} }
            : {
                code: 'SESSION_STEP_REQUIRED',
                message: 'finish the pending sign-in step first',
                details: { next: decision.to },
              },
        },
        { status: unauthenticated ? 401 : 403, headers: { 'Cache-Control': 'no-store' } },
      );
    } else {
      const target = new URL(decision.to, req.nextUrl);
      if (decision.callbackUrl !== undefined) {
        target.searchParams.set('callbackUrl', decision.callbackUrl);
      }
      response = NextResponse.redirect(target);
    }

    if (decision.clearSession === true) {
      clearSessionCookies(response);
    } else {
      for (const cookie of setCookies) {
        response.headers.append('set-cookie', cookie);
      }
    }
    response.headers.set('Content-Security-Policy', csp);
    return response;
  };
}
