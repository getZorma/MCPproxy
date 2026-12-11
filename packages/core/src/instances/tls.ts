import { X509Certificate } from 'node:crypto';
import type { UpstreamTls } from '@zorma/connector-sdk';
import { Result, type TlsMode } from '@zorma/shared';
import type { TlsInput } from './types.ts';

const MAX_CA_PEM_BYTES = 64 * 1024;
const CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/** TLS settings ready to store. Fields not used by the mode are null. */
export interface NormalizedTls {
  mode: TlsMode;
  caPem: string | null;
  /** 32 bytes. */
  fingerprint: Buffer | null;
}

export function normalizeFingerprint(input: string): string | null {
  const hex = input.replace(/[:\s]/g, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

export function normalizeTls(input: TlsInput): Result<NormalizedTls, Record<string, string[]>> {
  switch (input.mode) {
    case 'system':
    case 'insecure':
      return Result.ok({ mode: input.mode, caPem: null, fingerprint: null });
    case 'custom_ca': {
      const pem = input.caPem?.trim() ?? '';
      if (pem === '') return Result.err({ caPem: ['A CA certificate (PEM) is required'] });
      if (Buffer.byteLength(pem) > MAX_CA_PEM_BYTES) {
        return Result.err({ caPem: ['The CA bundle is too large'] });
      }
      const blocks = pem.match(CERT_BLOCK) ?? [];
      if (blocks.length === 0) return Result.err({ caPem: ['No PEM certificate found'] });
      try {
        for (const block of blocks) new X509Certificate(block);
      } catch {
        return Result.err({ caPem: ['The PEM bundle contains an invalid certificate'] });
      }
      return Result.ok({ mode: 'custom_ca', caPem: `${blocks.join('\n')}\n`, fingerprint: null });
    }
    case 'pinned': {
      const hex = normalizeFingerprint(input.fingerprintSha256 ?? '');
      if (!hex) {
        return Result.err({
          fingerprintSha256: ['Expected a SHA-256 fingerprint of 64 hexadecimal digits'],
        });
      }
      return Result.ok({ mode: 'pinned', caPem: null, fingerprint: Buffer.from(hex, 'hex') });
    }
  }
}

export function toUpstreamTls(tls: NormalizedTls): UpstreamTls {
  const out: UpstreamTls = { mode: tls.mode };
  if (tls.caPem) out.caPem = tls.caPem;
  if (tls.fingerprint) out.fingerprintSha256 = tls.fingerprint.toString('hex');
  return out;
}
