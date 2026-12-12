import { describe, expect, it } from 'vitest';
import {
  formatFingerprint,
  hostOf,
  insecureTlsWarning,
  isValidSha256Fingerprint,
  normalizeFingerprint,
  shouldOfferObservedFingerprint,
  validateTls,
} from './tls.ts';

const FP = 'aa'.repeat(32);

describe('tls helpers', () => {
  it('names the host in the insecure warning', () => {
    const text = insecureTlsWarning('pve.example.test');
    expect(text).toContain('traffic to pve.example.test is encrypted');
    expect(text).toContain('really talking to pve.example.test.');
    expect(text).toContain('including destructive ones.');
  });

  it('normalises and validates fingerprints', () => {
    const colon = FP.toUpperCase().match(/.{2}/g)!.join(':');
    expect(normalizeFingerprint(colon)).toBe(FP);
    expect(normalizeFingerprint(`sha256:${FP}`)).toBe(FP);
    expect(isValidSha256Fingerprint(colon)).toBe(true);
    expect(isValidSha256Fingerprint('abcd')).toBe(false);
    expect(formatFingerprint(FP).split(':')).toHaveLength(32);
  });

  it('extracts hosts', () => {
    expect(hostOf('https://pve.example.test:8006/api2')).toBe('pve.example.test');
    expect(hostOf('nope')).toBe('');
  });

  it('validates each mode', () => {
    const base = {
      mode: 'system' as const,
      caPem: '',
      fingerprintSha256: '',
      acknowledgedInsecure: false,
    };
    expect(validateTls(base)).toEqual({});
    expect(validateTls({ ...base, mode: 'custom_ca' })).toHaveProperty('caPem');
    expect(
      validateTls({
        ...base,
        mode: 'custom_ca',
        caPem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
      }),
    ).toEqual({});
    expect(validateTls({ ...base, mode: 'pinned' })).toHaveProperty('fingerprintSha256');
    expect(validateTls({ ...base, mode: 'pinned', fingerprintSha256: FP })).toEqual({});
    expect(validateTls({ ...base, mode: 'insecure' })).toHaveProperty('acknowledgedInsecure');
    expect(validateTls({ ...base, mode: 'insecure', acknowledgedInsecure: true })).toEqual({});
  });

  it('offers the observed certificate unless it is the one already pinned', () => {
    const other = 'bb'.repeat(32);
    expect(shouldOfferObservedFingerprint({ mode: 'system', fingerprintSha256: null }, FP)).toBe(
      true,
    );
    expect(shouldOfferObservedFingerprint({ mode: 'system', fingerprintSha256: null }, null)).toBe(
      false,
    );
    // The pinned certificate was renewed: the new one must be offered.
    expect(shouldOfferObservedFingerprint({ mode: 'pinned', fingerprintSha256: FP }, other)).toBe(
      true,
    );
    expect(
      shouldOfferObservedFingerprint(
        { mode: 'pinned', fingerprintSha256: formatFingerprint(FP) },
        FP.toUpperCase(),
      ),
    ).toBe(false);
  });
});
