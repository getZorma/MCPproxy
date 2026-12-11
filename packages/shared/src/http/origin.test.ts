import { describe, expect, it } from 'vitest';
import { hostAllowed, normalizeOrigin, originAllowed, sameOrigin } from './origin.ts';

const h = (init: Record<string, string>) => new Headers(init);
const PUBLIC = 'https://mcp.example.com';

describe('hostAllowed', () => {
  it('accepts the public host, case-insensitively and with the default port', () => {
    expect(hostAllowed(h({ host: 'mcp.example.com' }), PUBLIC)).toBe(true);
    expect(hostAllowed(h({ host: 'MCP.Example.COM' }), PUBLIC)).toBe(true);
    expect(hostAllowed(h({ host: 'mcp.example.com:443' }), PUBLIC)).toBe(true);
    expect(hostAllowed(h({ host: 'mcp.example.com.' }), PUBLIC)).toBe(true);
    expect(hostAllowed(h({ host: 'mcp.example.com' }), new URL(PUBLIC))).toBe(true);
  });

  it('rejects other hosts and ports', () => {
    for (const host of [
      'evil.example.com',
      'mcp.example.com:8443',
      'mcp.example.com:80',
      'xmcp.example.com',
      'mcp.example.com.evil.com',
      'mcp.example.com@evil.com',
      'evil.com#mcp.example.com',
      'evil.com/mcp.example.com',
      'mcp.example.com evil.com',
      'mcp.example.com,evil.com',
      'mcp.example.com:99999',
      '127.0.0.1:3000',
      '',
    ]) {
      expect(hostAllowed(h({ host }), PUBLIC), host).toBe(false);
    }
  });

  it('rejects a missing Host header', () => {
    expect(hostAllowed(h({}), PUBLIC)).toBe(false);
  });

  it('requires X-Forwarded-Host, when present, to match too', () => {
    expect(
      hostAllowed(h({ host: 'mcp.example.com', 'x-forwarded-host': 'mcp.example.com' }), PUBLIC),
    ).toBe(true);
    expect(
      hostAllowed(h({ host: 'mcp.example.com', 'x-forwarded-host': 'evil.example.com' }), PUBLIC),
    ).toBe(false);
    // The proxy appended instead of overwriting: a client-supplied value is still in the list.
    expect(
      hostAllowed(
        h({ host: 'mcp.example.com', 'x-forwarded-host': 'evil.example.com, mcp.example.com' }),
        PUBLIC,
      ),
    ).toBe(false);
    expect(hostAllowed(h({ host: 'mcp.example.com', 'x-forwarded-host': '' }), PUBLIC)).toBe(false);
  });

  it('does not let X-Forwarded-Host stand in for Host', () => {
    expect(
      hostAllowed(h({ host: 'evil.example.com', 'x-forwarded-host': 'mcp.example.com' }), PUBLIC),
    ).toBe(false);
  });

  it('compares non-default ports', () => {
    expect(hostAllowed(h({ host: 'localhost:3108' }), 'http://localhost:3108')).toBe(true);
    expect(hostAllowed(h({ host: 'localhost:3000' }), 'http://localhost:3108')).toBe(false);
    expect(hostAllowed(h({ host: 'localhost' }), 'http://localhost:3108')).toBe(false);
    expect(hostAllowed(h({ host: 'localhost' }), 'http://localhost:80')).toBe(true);
    expect(hostAllowed(h({ host: '[::1]:3108' }), 'http://[::1]:3108')).toBe(true);
  });

  it('never trusts X-Forwarded-Proto or Forwarded', () => {
    expect(
      hostAllowed(
        h({
          host: 'evil.example.com',
          'x-forwarded-proto': 'https',
          forwarded: 'host=mcp.example.com',
        }),
        PUBLIC,
      ),
    ).toBe(false);
  });

  it('is false for an unusable public URL', () => {
    expect(hostAllowed(h({ host: 'a' }), 'not a url')).toBe(false);
  });
});

describe('originAllowed', () => {
  const allowed = ['https://app.example.com', 'http://localhost:5173'];

  it('accepts requests without Origin', () => {
    expect(originAllowed(h({}), [])).toBe(true);
    expect(originAllowed(h({}), allowed)).toBe(true);
  });

  it('accepts listed origins', () => {
    expect(originAllowed(h({ origin: 'https://app.example.com' }), allowed)).toBe(true);
    expect(originAllowed(h({ origin: 'HTTPS://APP.example.com' }), allowed)).toBe(true);
    expect(originAllowed(h({ origin: 'http://localhost:5173' }), allowed)).toBe(true);
    expect(originAllowed(h({ origin: 'https://app.example.com:443' }), allowed)).toBe(true);
  });

  it('rejects everything else when Origin is present', () => {
    expect(originAllowed(h({ origin: 'https://app.example.com' }), [])).toBe(false);
    for (const origin of [
      'https://evil.example.com',
      'http://app.example.com',
      'https://app.example.com:8443',
      'https://app.example.com.evil.com',
      'https://app.example.com@evil.com',
      'https://evil.com\\@app.example.com',
      'https://app.example.com/',
      'https://app.example.com/path',
      'null',
      '',
      '*',
      'https://app.example.com, https://evil.com',
      'file://app.example.com',
      'javascript://app.example.com',
    ]) {
      expect(originAllowed(h({ origin }), allowed), origin).toBe(false);
    }
  });
});

describe('sameOrigin', () => {
  it('requires Origin to equal the public origin', () => {
    expect(sameOrigin(h({ origin: 'https://mcp.example.com' }), PUBLIC)).toBe(true);
    expect(sameOrigin(h({ origin: 'https://MCP.example.com:443' }), PUBLIC)).toBe(true);
  });

  it('rejects absent, foreign and malformed origins', () => {
    for (const origin of [
      undefined,
      'null',
      '',
      'https://evil.example.com',
      'http://mcp.example.com',
      'https://mcp.example.com:8443',
      'https://mcp.example.com.evil.com',
      'https://mcp.example.com@evil.com',
      'https://mcp.example.com/',
    ]) {
      expect(sameOrigin(h(origin === undefined ? {} : { origin }), PUBLIC), String(origin)).toBe(
        false,
      );
    }
  });

  it('is scheme-sensitive and ignores forwarded headers', () => {
    expect(
      sameOrigin(h({ origin: 'http://mcp.example.com', 'x-forwarded-proto': 'http' }), PUBLIC),
    ).toBe(false);
    expect(
      sameOrigin(
        h({
          origin: 'https://evil.example.com',
          host: 'evil.example.com',
          'x-forwarded-host': 'evil.example.com',
        }),
        PUBLIC,
      ),
    ).toBe(false);
  });
});

describe('normalizeOrigin', () => {
  it('canonicalises', () => {
    expect(normalizeOrigin('HTTPS://Example.com:443')).toBe('https://example.com');
    expect(normalizeOrigin('http://example.com:8080')).toBe('http://example.com:8080');
    expect(normalizeOrigin('http://[::1]:3000')).toBe('http://[::1]:3000');
  });
  it('rejects non-origins', () => {
    expect(normalizeOrigin('example.com')).toBeNull();
    expect(normalizeOrigin('https://example.com/x')).toBeNull();
    expect(normalizeOrigin('https://example.com?x')).toBeNull();
  });
});
