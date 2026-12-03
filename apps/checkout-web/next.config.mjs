/**
 * Next.js config for the consumer checkout web surface (Apple §10.4).
 *
 * - `transpilePackages: ['@dankdash/types']` so the workspace package's `.ts`
 *   sources compile through Next without a separate build step.
 * - `webpack.resolve.extensionAlias` maps `.js` → [`.ts`, `.tsx`, `.js`] so
 *   the repo-wide NodeNext convention of writing `.js` extensions in TS
 *   imports resolves through Next's bundler.
 * - `poweredByHeader: false` and a strict-ish header set — this surface
 *   handles a payment flow, so it should not advertise its stack or allow
 *   itself to be framed. L-9 adds HSTS, Permissions-Policy and a static
 *   CSP fallback; the script-locking nonce CSP is set per request by
 *   `src/middleware.ts`.
 */
/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  transpilePackages: ['@dankdash/types'],
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(), usb=(), interest-cohort=()',
          },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
          {
            key: 'Content-Security-Policy',
            value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
          },
        ],
      },
    ];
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
