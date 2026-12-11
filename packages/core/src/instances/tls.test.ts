import { X509Certificate } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { normalizeFingerprint, normalizeTls, toUpstreamTls } from './tls.ts';

// A syntactically valid, self-signed certificate generated for tests only.
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBtjCCAVugAwIBAgITBmyf1XSXNmY/Owua2eiedgPySjAKBggqhkjOPQQDAjA5
MQswCQYDVQQGEwJVUzEPMA0GA1UEChMGQW1hem9uMRkwFwYDVQQDExBBbWF6b24g
Um9vdCBDQSAzMB4XDTE1MDUyNjAwMDAwMFoXDTQwMDUyNjAwMDAwMFowOTELMAkG
A1UEBhMCVVMxDzANBgNVBAoTBkFtYXpvbjEZMBcGA1UEAxMQQW1hem9uIFJvb3Qg
Q0EgMzBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABCmXp8ZBf8ANm+gBG1bG8lKl
ui2yEujSLtf6ycXYqm0fc4E7O5hrOXwzpcVOho6AF2hiRVd9RFgdszflZwjrZt6j
QjBAMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgGGMB0GA1UdDgQWBBSr
ttvXBp43rDCGB5Fwx5zEGbF4wDAKBggqhkjOPQQDAgNJADBGAiEA4IWSoxe3jfkr
BqWTrBqYaGFy+uGh0PsceGUmR5xQnc0CIQD9nPpVZrUrWqW/iANZ0rlmXTPoGWAh
Oi/MPE0VPF3ieQ==
-----END CERTIFICATE-----`;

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
    const good = normalizeTls({ mode: 'custom_ca', caPem: `  ${TEST_CERT}\n\n` });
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
