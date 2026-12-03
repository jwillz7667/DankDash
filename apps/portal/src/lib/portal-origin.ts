/**
 * The portal's own origin, resolved on the server.
 *
 * `AUTH_URL` (or the legacy `NEXTAUTH_URL`) wins when it is set: it is the
 * operator-configured public URL and cannot be influenced by a request.
 * Without it the origin comes from the request's `x-forwarded-host` /
 * `host` and `x-forwarded-proto`, the same headers Auth.js trusts under
 * `trustHost: true`. A browser cannot set those headers, and Next.js
 * rejects a server action whose `Origin` does not match the host, so a
 * cross-site caller cannot steer the result. Anything that is not a bare
 * `host[:port]` over http(s) is refused (fail closed) rather than
 * normalised.
 */
import { ConfigError } from '@dankdash/types';

export interface PortalOriginSource {
  readonly authUrl?: string | undefined;
  readonly headers: Pick<Headers, 'get'>;
  /** Last-resort host/protocol (e.g. `req.nextUrl`) when no header names one. */
  readonly fallback?: { readonly host: string; readonly protocol: string } | undefined;
}

const HOST_PATTERN = /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/iu;

export function resolvePortalOrigin(source: PortalOriginSource): string {
  const { authUrl, headers, fallback } = source;
  if (authUrl !== undefined && authUrl.length > 0 && URL.canParse(authUrl)) {
    const configured = new URL(authUrl);
    if (configured.protocol === 'https:' || configured.protocol === 'http:') {
      return configured.origin;
    }
  }
  const host =
    firstValue(headers.get('x-forwarded-host')) ??
    firstValue(headers.get('host')) ??
    fallback?.host;
  const proto = (
    firstValue(headers.get('x-forwarded-proto')) ??
    fallback?.protocol ??
    'https'
  ).replace(/:$/u, '');
  if (host === undefined || !HOST_PATTERN.test(host)) {
    throw new ConfigError('CONFIG_INVALID', 'portal origin cannot be resolved from the request');
  }
  if (proto !== 'https' && proto !== 'http') {
    throw new ConfigError('CONFIG_INVALID', 'portal origin has an unsupported protocol');
  }
  return new URL(`${proto}://${host}`).origin;
}

/** Reads `AUTH_URL` / `NEXTAUTH_URL` from the process environment. */
export function configuredAuthUrl(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  return env['AUTH_URL'] ?? env['NEXTAUTH_URL'];
}

/** Proxies may append to forwarded headers; the first entry is the client-facing one. */
function firstValue(value: string | null): string | undefined {
  if (value === null) return undefined;
  const first = value.split(',')[0]?.trim();
  return first === undefined || first.length === 0 ? undefined : first;
}
