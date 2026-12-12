import { describe, expect, it } from 'vitest';
import { buildCsp, generateNonce } from './csp.ts';

describe('buildCsp', () => {
  it('embeds the nonce and forbids framing, plugins and foreign bases', () => {
    const csp = buildCsp('abc123');
    expect(csp).toContain(`script-src 'self' 'nonce-abc123' 'strict-dynamic'`);
    expect(csp).toContain(`style-src 'self' 'nonce-abc123'`);
    expect(csp).toContain(`frame-ancestors 'none'`);
    expect(csp).toContain(`style-src-attr 'unsafe-inline'`);
    expect(csp).toMatch(/style-src-elem 'self' 'nonce-[^']+';/);
    expect(csp).not.toMatch(/style-src(-elem)? [^;]*unsafe-inline/);
    expect(csp).toContain(`object-src 'none'`);
    expect(csp).toContain(`base-uri 'self'`);
    expect(csp).toContain(`form-action 'self'`);
  });

  it('allows eval and websockets in development only', () => {
    expect(buildCsp('n')).not.toContain('unsafe-eval');
    expect(buildCsp('n')).not.toContain('ws:');
    expect(buildCsp('n', { development: true })).toContain(`'unsafe-eval'`);
    expect(buildCsp('n', { development: true })).toContain('ws:');
  });

  it('never allows inline or eval scripts in production', () => {
    const scriptSrc = buildCsp('n')
      .split('; ')
      .find((d) => d.startsWith('script-src'))!;
    expect(scriptSrc).not.toContain('unsafe');
  });
});

describe('generateNonce', () => {
  it('is unique and base64', () => {
    const a = generateNonce();
    expect(a).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(generateNonce()).not.toBe(a);
  });
});
