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
    // Style sheets and <style> elements: own files and nonced elements only.
    `style-src 'self' 'nonce-${nonce}'`,
    `style-src-elem 'self' 'nonce-${nonce}'`,
    // Inline style *attributes* are allowed. Server-rendered HeroUI / React Aria controls carry
    // them (the visually hidden input of Switch, Radio and Checkbox, the scroll shadow of Tabs),
    // and so do the server-highlighted code snippets (shiki colour variables); attributes cannot
    // carry a nonce, and blocking them breaks those controls and reports a violation per element.
    // Residual risk: markup injected into a page could restyle or overlay parts of it (UI
    // redressing). It cannot run script (script-src stays nonce-only), add style sheets or
    // selectors (style-src-elem), or load anything from elsewhere (img-src, font-src and
    // connect-src are 'self'). React escapes all rendered text; the only raw HTML is shiki's
    // output, which is generated from escaped text.
    `style-src-attr 'unsafe-inline'`,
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
