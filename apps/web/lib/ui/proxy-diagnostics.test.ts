import { describe, expect, it } from 'vitest';
import { diagnoseProxy, isNonPublicIp } from './proxy-diagnostics.ts';

const headers = (init: Record<string, string>) => new Headers(init);
const check = (checks: ReturnType<typeof diagnoseProxy>, id: string) =>
  checks.find((c) => c.id === id)!;

describe('isNonPublicIp', () => {
  it.each(['10.1.2.3', '192.168.1.5', '172.20.0.1', '127.0.0.1', '100.64.1.1', '::1', 'fd00::1'])(
    '%s is not public',
    (ip) => expect(isNonPublicIp(ip)).toBe(true),
  );
  it.each(['203.0.113.7', '8.8.8.8', '2001:db8::1', '172.32.0.1'])('%s is public', (ip) =>
    expect(isNonPublicIp(ip)).toBe(false),
  );
});

describe('diagnoseProxy', () => {
  const base = { publicBaseUrl: 'https://mcp.example.test', trustedProxyHops: 1 };

  it('is quiet for a correctly configured proxy', () => {
    const checks = diagnoseProxy({
      ...base,
      headers: headers({ host: 'mcp.example.test', 'x-forwarded-for': '203.0.113.7' }),
    });
    expect(checks.filter((c) => c.status === 'problem' || c.status === 'warning')).toEqual([]);
    expect(check(checks, 'client-ip').value).toBe('203.0.113.7');
  });

  it('warns when the client address is private', () => {
    const checks = diagnoseProxy({
      ...base,
      headers: headers({ host: 'mcp.example.test', 'x-forwarded-for': '10.0.0.4' }),
    });
    expect(check(checks, 'client-ip').status).toBe('warning');
    expect(check(checks, 'client-ip').hint).toMatch(/not forwarding the real client address/);
  });

  it('explains a missing X-Forwarded-For', () => {
    const checks = diagnoseProxy({ ...base, headers: headers({ host: 'mcp.example.test' }) });
    expect(check(checks, 'client-ip')).toMatchObject({ status: 'problem', value: 'unknown' });
    expect(check(checks, 'client-ip').hint).toMatch(/No X-Forwarded-For/);
    expect(check(checks, 'xff').value).toBe('not sent');
  });

  it('explains an unusable address and a zero hop count', () => {
    expect(
      check(
        diagnoseProxy({
          ...base,
          headers: headers({ host: 'mcp.example.test', 'x-forwarded-for': 'garbage' }),
        }),
        'client-ip',
      ),
    ).toMatchObject({ status: 'problem', value: 'unusable' });
    expect(
      check(
        diagnoseProxy({
          ...base,
          trustedProxyHops: 0,
          headers: headers({ host: 'mcp.example.test', 'x-forwarded-for': '203.0.113.7' }),
        }),
        'client-ip',
      ).hint,
    ).toMatch(/TRUSTED_PROXY_HOPS is 0/);
  });

  it('counts hops from the right', () => {
    const checks = diagnoseProxy({
      ...base,
      trustedProxyHops: 2,
      headers: headers({
        host: 'mcp.example.test',
        'x-forwarded-for': '198.51.100.1, 203.0.113.9, 10.0.0.2',
      }),
    });
    expect(check(checks, 'client-ip').value).toBe('203.0.113.9');
    expect(check(checks, 'xff').hint).toMatch(/3 entries/);
  });

  it('flags a host mismatch', () => {
    const checks = diagnoseProxy({
      ...base,
      headers: headers({ host: 'internal:3000', 'x-forwarded-for': '203.0.113.7' }),
    });
    expect(check(checks, 'host')).toMatchObject({ status: 'problem' });
    expect(check(checks, 'host-match').value).toBe('no');
  });

  it('flags a plain-http public URL', () => {
    const checks = diagnoseProxy({
      ...base,
      publicBaseUrl: 'http://localhost:3125',
      headers: headers({ host: 'localhost:3125', 'x-forwarded-for': '203.0.113.7' }),
    });
    expect(check(checks, 'https')).toMatchObject({ status: 'warning', value: 'no' });
  });
});
