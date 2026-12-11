import { describe, expect, it } from 'vitest';
import { MAX_AUDIT_JSON_BYTES, REDACTED, isSecretKey, redact } from './redact.ts';

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

describe('redact', () => {
  it('replaces values of secret-looking keys at any depth', () => {
    const out = redact({
      vmid: 100,
      cipassword: 'hunter2',
      Password: 'x',
      nested: { apiKey: 'k', 'x-auth-token': 't', list: [{ secret: 's', ok: 1 }] },
      headers: { Authorization: 'Bearer abc' },
      sshkeys: 'ssh-ed25519 AAAA',
      client_secret: 's',
    });
    expect(out).toEqual({
      vmid: 100,
      cipassword: REDACTED,
      Password: REDACTED,
      nested: {
        apiKey: REDACTED,
        'x-auth-token': REDACTED,
        list: [{ secret: REDACTED, ok: 1 }],
      },
      headers: { Authorization: REDACTED },
      sshkeys: REDACTED,
      client_secret: REDACTED,
    });
  });

  it('redacts credential-looking values under harmless keys', () => {
    expect(redact({ note: 'Bearer abc.def', h: 'PVEAPIToken=root@pam!x=1234', t: 'fine' })).toEqual(
      {
        note: REDACTED,
        h: REDACTED,
        t: 'fine',
      },
    );
  });

  it('keeps identifiers that merely mention a token', () => {
    expect(
      redact({ tokenId: 'abc', tokenPrefix: 'zt_1', maxTokenLifetime: 3, keyboard: 'de' }),
    ).toEqual({
      tokenId: 'abc',
      tokenPrefix: 'zt_1',
      maxTokenLifetime: 3,
      keyboard: 'de',
    });
  });

  it('does not leak secrets through arrays, null or odd values', () => {
    const out = redact({ a: [null, undefined, 1n, new Date(0), Buffer.from('abc'), () => 1] });
    expect(out).toEqual({ a: [null, null, '1', '1970-01-01T00:00:00.000Z', '[3 bytes]', null] });
  });

  it('survives cycles and deep nesting', () => {
    const a: Record<string, unknown> = { name: 'a' };
    a.self = a;
    expect(redact(a)).toEqual({ name: 'a', self: '[Circular]' });
    let deep: unknown = 'leaf';
    for (let i = 0; i < 30; i++) deep = { d: deep };
    expect(size(redact(deep))).toBeLessThan(MAX_AUDIT_JSON_BYTES);
  });

  it('returns null for undefined and passes small values through unchanged', () => {
    expect(redact(undefined)).toBeNull();
    expect(redact({ a: 1, b: ['x'] })).toEqual({ a: 1, b: ['x'] });
  });

  it('caps the serialized JSON at 4 KB with a marker', () => {
    const big = { items: Array.from({ length: 100 }, (_, i) => ({ i, text: 'x'.repeat(100) })) };
    const out = redact(big) as { truncated: boolean; originalBytes: number; preview: string };
    expect(out.truncated).toBe(true);
    expect(out.originalBytes).toBeGreaterThan(MAX_AUDIT_JSON_BYTES);
    expect(out.preview.startsWith('{"items":[{"i":0')).toBe(true);
    expect(size(out)).toBeLessThanOrEqual(MAX_AUDIT_JSON_BYTES);
  });

  it('keeps multi-byte and escaped content within the byte cap', () => {
    const out = redact({ s: '€"\\\n'.repeat(1000), t: '😀'.repeat(900) });
    expect(size(out)).toBeLessThanOrEqual(MAX_AUDIT_JSON_BYTES);
    expect(() => JSON.parse(JSON.stringify(out))).not.toThrow();
  });

  it('does not let secrets reach the truncated preview', () => {
    const out = redact({ password: 'topsecret', filler: 'y'.repeat(10_000) });
    expect(JSON.stringify(out)).not.toContain('topsecret');
  });

  it('never throws', () => {
    const hostile = {
      get boom(): string {
        throw new Error('nope');
      },
    };
    expect(() => redact(hostile)).not.toThrow();
  });
});

describe('isSecretKey', () => {
  it.each([
    'password',
    'new_password',
    'cipassword',
    'token',
    'accessToken',
    'api-key',
    'key',
    'Authorization',
    'privateKey',
    'totp',
  ])('%s is secret', (key) => expect(isSecretKey(key)).toBe(true));
  it.each(['vmid', 'name', 'node', 'tokenId', 'monkeyness', 'description'])('%s is not', (key) =>
    expect(isSecretKey(key)).toBe(false),
  );
});
