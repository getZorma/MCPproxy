/**
 * Content Security Policy for dashboard pages.
 *
 * Scripts: only the ones carrying the per-request nonce (Next.js attaches it to its own scripts
 * when the request carries the policy), plus whatever those load (`strict-dynamic`). The host
 * allow-list entries are ignored by browsers that support `strict-dynamic` and only act as a
 * fallback for old ones.
 */
export function generateNonce(): string {
  return Buffer.from(crypto.randomUUID()).toString('base64');
}

export function buildCsp(nonce: string, options: { development?: boolean } = {}): string {
  const dev = options.development === true;
  const directives = [
    `default-src 'self'`,
    // React needs eval in development only (debug stack reconstruction).
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`,
    `style-src 'self' 'nonce-${nonce}'`,
    // No inline style attributes in server-rendered HTML (they cannot carry a nonce). React sets
    // styles from the client through the CSSOM, which this directive does not restrict. Use
    // classes instead; HeroUI works without them.
    `style-src-attr 'none'`,
    `img-src 'self' data: blob:`,
    `font-src 'self'`,
    `connect-src 'self'${dev ? ' ws: wss:' : ''}`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
    `frame-ancestors 'none'`,
  ];
  return directives.join('; ');
}
