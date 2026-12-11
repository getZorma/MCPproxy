import { describe, expect, it } from 'vitest';
import { baseSecurityHeaders, checkDashboardRequest } from './guard.ts';

const config = {
  publicBaseUrl: 'https://mcp.example.com',
  trustedProxyHops: 1,
  adminAllowedCidrs: null as readonly string[] | null,
};
const h = (init: Record<string, string>) =>
  new Headers({ host: 'mcp.example.com', 'x-forwarded-for': '203.0.113.7', ...init });

describe('checkDashboardRequest', () => {
  it('lets GET and HEAD through without Origin', () => {
    expect(checkDashboardRequest('GET', h({}), config)).toBeNull();
    expect(checkDashboardRequest('HEAD', h({}), config)).toBeNull();
    expect(checkDashboardRequest('get', h({}), config)).toBeNull();
  });

  it('answers 421 for a foreign or missing Host, before anything else', () => {
    expect(checkDashboardRequest('GET', h({ host: 'evil.example.com' }), config)?.status).toBe(421);
    expect(checkDashboardRequest('POST', h({ host: 'evil.example.com' }), config)?.status).toBe(
      421,
    );
    expect(
      checkDashboardRequest('GET', h({ 'x-forwarded-host': 'evil.example.com' }), config)?.status,
    ).toBe(421);
    const noHost = new Headers({ 'x-forwarded-for': '203.0.113.7' });
    expect(checkDashboardRequest('GET', noHost, config)?.status).toBe(421);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])('%s needs a same-origin Origin', (m) => {
    expect(checkDashboardRequest(m, h({}), config)?.status).toBe(403);
    expect(checkDashboardRequest(m, h({ origin: 'null' }), config)?.status).toBe(403);
    expect(
      checkDashboardRequest(m, h({ origin: 'https://evil.example.com' }), config)?.status,
    ).toBe(403);
    expect(checkDashboardRequest(m, h({ origin: 'http://mcp.example.com' }), config)?.status).toBe(
      403,
    );
    expect(checkDashboardRequest(m, h({ origin: 'https://mcp.example.com' }), config)).toBeNull();
  });

  it('does not accept a forged Host as proof of same origin', () => {
    const headers = h({ host: 'evil.example.com', origin: 'https://evil.example.com' });
    expect(checkDashboardRequest('POST', headers, config)?.status).toBe(421);
  });

  describe('ADMIN_ALLOWED_CIDRS', () => {
    const restricted = { ...config, adminAllowedCidrs: ['203.0.113.0/24', '2001:db8::/32'] };

    it('allows listed clients', () => {
      expect(checkDashboardRequest('GET', h({}), restricted)).toBeNull();
      expect(
        checkDashboardRequest('GET', h({ 'x-forwarded-for': '2001:db8::5' }), restricted),
      ).toBeNull();
    });

    it('denies others and unknown clients', () => {
      expect(
        checkDashboardRequest('GET', h({ 'x-forwarded-for': '198.51.100.1' }), restricted)?.status,
      ).toBe(403);
      const noXff = new Headers({ host: 'mcp.example.com' });
      expect(checkDashboardRequest('GET', noXff, restricted)?.status).toBe(403);
      expect(
        checkDashboardRequest('GET', h({}), { ...restricted, trustedProxyHops: 0 })?.status,
      ).toBe(403);
    });

    it('is not fooled by a forged left entry or other headers', () => {
      const headers = h({
        'x-forwarded-for': '203.0.113.9, 198.51.100.1',
        'x-real-ip': '203.0.113.9',
        forwarded: 'for=203.0.113.9',
      });
      expect(checkDashboardRequest('GET', headers, restricted)?.status).toBe(403);
    });
  });
});

describe('baseSecurityHeaders', () => {
  it('sets the fixed headers', () => {
    expect(baseSecurityHeaders()).toMatchObject({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    });
  });
});
