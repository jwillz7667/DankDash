/**
 * Content-Security-Policy for the vendor portal (L-8, and the second half
 * of the H-17/H-18 XSS chain).
 *
 * Script execution is locked to a per-request nonce plus `'strict-dynamic'`:
 * Next.js reads the nonce from the request's CSP header (set by middleware)
 * and stamps it on its own bootstrap scripts, and scripts those load are
 * trusted transitively. No `'unsafe-inline'` for scripts, so an injected
 * `<script>` or `javascript:` URL does not run even if markup injection is
 * found. `frame-ancestors 'none'` blocks clickjacking.
 *
 * Allowed network peers are only what the browser actually talks to:
 *   - the portal origin itself (server actions, `/api/portal/*`),
 *   - the realtime service (Socket.io over WebSocket),
 *   - Cloudflare R2 presigned uploads (`*.r2.cloudflarestorage.com`),
 *   - the map tile host used by the delivery map,
 *   - the public image CDN, when configured (images only).
 *
 * Styles keep `'unsafe-inline'`: React `style={}` attributes, Recharts and
 * MapLibre all set inline styles, and style injection is not a script
 * execution vector under this policy.
 */

export interface CspOptions {
  /** `NEXT_PUBLIC_REALTIME_URL` (http(s) or ws(s)). */
  readonly realtimeUrl: string;
  /** `NEXT_PUBLIC_R2_PUBLIC_BASE_URL`, when set. */
  readonly imageBaseUrl?: string;
  /** Development relaxations: eval for React Refresh, ws: for HMR. */
  readonly isDevelopment: boolean;
}

export const MAP_TILE_ORIGIN = 'https://tiles.openfreemap.org';
export const R2_UPLOAD_SOURCE = 'https://*.r2.cloudflarestorage.com';

export function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function originOf(url: string | undefined): string | null {
  if (url === undefined || !URL.canParse(url)) return null;
  return new URL(url).origin;
}

/** The http(s) and ws(s) forms of the realtime origin. */
function realtimeSources(url: string): string[] {
  if (!URL.canParse(url)) return [];
  const parsed = new URL(url);
  const secure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  const host = parsed.host;
  return secure ? [`https://${host}`, `wss://${host}`] : [`http://${host}`, `ws://${host}`];
}

export function buildContentSecurityPolicy(nonce: string, options: CspOptions): string {
  const imageOrigin = originOf(options.imageBaseUrl);
  const scriptSrc = [
    "'self'",
    `'nonce-${nonce}'`,
    "'strict-dynamic'",
    ...(options.isDevelopment ? ["'unsafe-eval'"] : []),
  ];
  const connectSrc = [
    "'self'",
    ...realtimeSources(options.realtimeUrl),
    R2_UPLOAD_SOURCE,
    MAP_TILE_ORIGIN,
    ...(options.isDevelopment ? ['ws:'] : []),
  ];
  const imgSrc = [
    "'self'",
    'data:',
    'blob:',
    MAP_TILE_ORIGIN,
    ...(imageOrigin !== null ? [imageOrigin] : []),
  ];
  const directives: Array<[string, readonly string[]]> = [
    ['default-src', ["'self'"]],
    ['script-src', scriptSrc],
    ['style-src', ["'self'", "'unsafe-inline'"]],
    ['img-src', imgSrc],
    ['font-src', ["'self'", 'data:']],
    ['connect-src', connectSrc],
    ['worker-src', ["'self'", 'blob:']],
    ['child-src', ["'self'", 'blob:']],
    ['media-src', ["'self'"]],
    ['manifest-src', ["'self'"]],
    ['object-src', ["'none'"]],
    ['base-uri', ["'self'"]],
    ['form-action', ["'self'"]],
    ['frame-ancestors', ["'none'"]],
  ];
  const policy = directives.map(([name, values]) => `${name} ${values.join(' ')}`);
  if (!options.isDevelopment) policy.push('upgrade-insecure-requests');
  return policy.join('; ');
}
