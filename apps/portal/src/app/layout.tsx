import { type Metadata, type Viewport } from 'next';
import { Inter, JetBrains_Mono } from 'next/font/google';
import { type ReactNode } from 'react';
import { QueryClientProvider } from '../providers/query-client-provider.js';
import './globals.css';

/**
 * Inter — variable, latin only. Loaded as a CSS variable so Tailwind's
 * font-family stack can reach it via `font-sans`. We skip the auto
 * Google fetch in dev (`adjustFontFallback` keeps cumulative-layout-shift
 * down without us hand-tuning a fallback metric).
 */
const inter = Inter({
  subsets: ['latin'],
  variable: '--font-inter',
  display: 'swap',
});

/**
 * JetBrains Mono for monospaced surfaces — order IDs, dispensary
 * license numbers, code-shaped UI in compliance.
 */
const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  variable: '--font-jetbrains-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: {
    default: 'DankDash for Business',
    template: '%s · DankDash for Business',
  },
  description: 'Vendor portal for DankDash — orders, inventory, payouts, compliance, analytics.',
  robots: {
    index: false,
    follow: false,
  },
  icons: {
    icon: '/brand/favicon.svg',
  },
};

/**
 * Every page renders per request: the Content-Security-Policy carries a
 * per-request script nonce (set by middleware, L-8), and Next can only
 * stamp that nonce on its scripts when the page is rendered dynamically.
 * A statically prerendered page would ship nonce-less scripts that the
 * policy blocks. The portal is fully authenticated, so nothing here was
 * cacheable anyway.
 */
export const dynamic = 'force-dynamic';

export const viewport: Viewport = {
  themeColor: '#FFFFFF',
};

export default function RootLayout({ children }: { readonly children: ReactNode }): ReactNode {
  return (
    <html lang="en" className={`${inter.variable} ${jetbrainsMono.variable} h-full`}>
      <body className="h-full bg-surface font-sans text-foreground">
        <QueryClientProvider>{children}</QueryClientProvider>
      </body>
    </html>
  );
}
