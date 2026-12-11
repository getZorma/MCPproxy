import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  isSecretKey,
  MAX_AUDIT_ARGS_BYTES,
  REDACTED,
  redactArgs,
} from './redact.ts';

describe('redactArgs', () => {
  it('detects secret-looking keys', () => {
    for (const k of [
      'password',
      'api_key',
      'apiKey',
      'X-Auth-Token',
      'sshKey',
      'key',
      'client_secret',
      'Cookie',
    ]) {
      expect(isSecretKey(k), k).toBe(true);
    }
    for (const k of ['vmid', 'node', 'name', 'description', 'keyboard']) {
      expect(isSecretKey(k), k).toBe(false);
    }
  });

  it('redacts nested values and keeps the rest', () => {
    expect(
      redactArgs({ vmid: 100, auth: { password: 'p', user: 'root' }, list: [{ token: 't' }, 1] }),
    ).toEqual({
      vmid: 100,
      auth: { password: REDACTED, user: 'root' },
      list: [{ token: REDACTED }, 1],
    });
  });

  it('caps the serialized size', () => {
    const out = redactArgs({ blob: 'ü'.repeat(10_000) }) as { truncated: boolean; bytes: number };
    expect(out.truncated).toBe(true);
    expect(out.bytes).toBeGreaterThan(MAX_AUDIT_ARGS_BYTES);
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(MAX_AUDIT_ARGS_BYTES);
  });

  it('serializes canonically', () => {
    expect(canonicalJson({ b: [{ d: 1, c: 2 }], a: null })).toBe('{"a":null,"b":[{"c":2,"d":1}]}');
  });
});
