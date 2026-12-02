/**
 * Next.js config for the vendor portal.
 *
 * - `reactStrictMode` on. The portal's realtime client uses effects to
 *   manage socket lifecycle; strict mode double-mount catches missing
 *   cleanups before they ship.
 * - `transpilePackages: ['@dankdash/types']` so the workspace package's
 *   `.ts` sources are compiled by Next without a separate build step.
 * - `webpack.resolve.extensionAlias` maps `.js` → [`.ts`, `.tsx`, `.js`]
 *   so the project-wide convention of writing `.js` extensions in TS
 *   source imports (per NodeNext ESM rules) resolves correctly through
 *   Next's bundler. Without this every cross-file import in src/ fails
 *   with `Module not found: Can't resolve './x.js'`.
 * - No `experimental.serverActions` flag — server actions are stable in
 *   Next 15.
 * - Security headers (L-8) on every response, static assets included.
 *   The script-locking Content-Security-Policy needs a per-request nonce
 *   and is therefore set by middleware (`lib/security/csp.ts`); the
 *   static policy below only carries the nonce-independent directives
 *   (clickjacking, plugins, base URI), so it also covers the files the
 *   middleware matcher skips. Browsers enforce both policies.
 */
const SECURITY_HEADERS = [
  {
    key: 'Strict-Transport-Security',
    value: 'max-age=63072000; includeSubDomains; preload',
  },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  {
    key: 'Permissions-Policy',
    value:
      'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), hid=(), interest-cohort=()',
  },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  {
    key: 'Content-Security-Policy',
    value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
  },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    return [{ source: '/:path*', headers: SECURITY_HEADERS }];
  },
  transpilePackages: ['@dankdash/types'],
  experimental: {
    typedRoutes: false,
  },
  webpack(config) {
    config.resolve.extensionAlias = {
      ...(config.resolve.extensionAlias ?? {}),
      '.js': ['.ts', '.tsx', '.js'],
      '.jsx': ['.tsx', '.jsx'],
    };
    return config;
  },
};

export default nextConfig;
