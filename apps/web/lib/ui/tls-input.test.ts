import { describe, expect, it } from 'vitest';
import { stripFieldPrefixes, toTlsInput } from './tls-input.ts';

const base = { caPem: '', fingerprintSha256: '', acknowledgedInsecure: false };

describe('toTlsInput', () => {
  it('keeps only the fields of the chosen mode', () => {
    expect(toTlsInput({ ...base, mode: 'system', caPem: 'stale' })).toEqual({ mode: 'system' });
    expect(toTlsInput({ ...base, mode: 'custom_ca', caPem: '  PEM  ' })).toEqual({
      mode: 'custom_ca',
      caPem: 'PEM',
    });
    expect(
      toTlsInput({ ...base, mode: 'pinned', fingerprintSha256: 'AB:CD', caPem: 'stale' }),
    ).toEqual({ mode: 'pinned', fingerprintSha256: 'abcd' });
    expect(toTlsInput({ ...base, mode: 'insecure', acknowledgedInsecure: true })).toEqual({
      mode: 'insecure',
    });
  });
});

describe('stripFieldPrefixes', () => {
  it('drops config. and secrets. prefixes only', () => {
    expect(
      stripFieldPrefixes({
        'config.baseUrl': 'a',
        'secrets.tokenId': 'b',
        slug: 'c',
        secrets: 'd',
      }),
    ).toEqual({ baseUrl: 'a', tokenId: 'b', slug: 'c', secrets: 'd' });
  });
  it('accepts undefined', () => expect(stripFieldPrefixes(undefined)).toEqual({}));
});
