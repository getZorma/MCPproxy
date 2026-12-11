import { X509Certificate } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { TEST_CA_PEM } from '../testing-instances.ts';
import { normalizeFingerprint, normalizeTls, toUpstreamTls } from './tls.ts';

describe('normalizeTls', () => {
  it('clears unused fields for system and insecure', () => {
    for (const mode of ['system', 'insecure'] as const) {
      expect(normalizeTls({ mode, caPem: 'x', fingerprintSha256: 'y' })).toEqual({
        ok: true,
        value: { mode, caPem: null, fingerprint: null },
      });
    }
  });

  it('requires and validates a CA bundle for custom_ca', () => {
    expect(normalizeTls({ mode: 'custom_ca' }).ok).toBe(false);
    expect(normalizeTls({ mode: 'custom_ca', caPem: 'not a cert' }).ok).toBe(false);
    expect(
      normalizeTls({
        mode: 'custom_ca',
        caPem: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----',
      }).ok,
    ).toBe(false);
    const good = normalizeTls({ mode: 'custom_ca', caPem: `  ${TEST_CA_PEM}\n\n` });
    expect(good.ok).toBe(true);
    if (good.ok) {
      expect(new X509Certificate(good.value.caPem!).subject).toContain('Amazon');
      expect(toUpstreamTls(good.value)).toEqual({ mode: 'custom_ca', caPem: good.value.caPem });
    }
  });

  it('normalises pinned fingerprints', () => {
    const hex = 'ab'.repeat(32);
    const colons = hex.toUpperCase().match(/../g)!.join(':');
    const result = normalizeTls({ mode: 'pinned', fingerprintSha256: colons });
    expect(result.ok && result.value.fingerprint?.toString('hex')).toBe(hex);
    expect(normalizeTls({ mode: 'pinned' }).ok).toBe(false);
    expect(normalizeTls({ mode: 'pinned', fingerprintSha256: 'abcd' }).ok).toBe(false);
    expect(normalizeFingerprint(`${hex}zz`)).toBeNull();
  });
});
