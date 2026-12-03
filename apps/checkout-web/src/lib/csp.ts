/**
 * Content-Security-Policy for checkout-web (L-9).
 *
 * The page set is tiny and talks only to its own origin (every API call is
 * server-side), so the policy is: scripts only with the per-request nonce
 * (`'strict-dynamic'` for Next's chunk loader), everything else `'self'`,
 * no framing, no plugins, forms only to this origin. Inline styles are
 * allowed for React `style={}` attributes.
 */

export function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function buildContentSecurityPolicy(nonce: string, isDevelopment: boolean): string {
  const directives: Array<[string, readonly string[]]> = [
    ['default-src', ["'self'"]],
    [
      'script-src',
      [
        "'self'",
        `'nonce-${nonce}'`,
        "'strict-dynamic'",
        ...(isDevelopment ? ["'unsafe-eval'"] : []),
      ],
    ],
    ['style-src', ["'self'", "'unsafe-inline'"]],
    ['img-src', ["'self'", 'data:']],
    ['font-src', ["'self'"]],
    ['connect-src', ["'self'", ...(isDevelopment ? ['ws:'] : [])]],
    ['object-src', ["'none'"]],
    ['base-uri', ["'self'"]],
    ['form-action', ["'self'"]],
    ['frame-ancestors', ["'none'"]],
  ];
  const policy = directives.map(([name, values]) => `${name} ${values.join(' ')}`);
  if (!isDevelopment) policy.push('upgrade-insecure-requests');
  return policy.join('; ');
}
