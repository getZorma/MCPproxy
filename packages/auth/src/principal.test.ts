import type { InstanceId } from '@zorma/shared';
import { describe, expect, it } from 'vitest';
import { denyAllPolicy, parseBearer } from './index.ts';

describe('parseBearer', () => {
  it('extracts the token', () => {
    expect(parseBearer('Bearer abc.def_123')).toBe('abc.def_123');
    expect(parseBearer('bearer   abc  ')).toBe('abc');
  });

  it('rejects missing or malformed headers', () => {
    expect(parseBearer(null)).toBeNull();
    expect(parseBearer('')).toBeNull();
    expect(parseBearer('Basic dXNlcjpwYXNz')).toBeNull();
    expect(parseBearer('Bearer ')).toBeNull();
    expect(parseBearer('Bearer a b')).toBeNull();
  });
});

describe('denyAllPolicy', () => {
  it('denies every tool', () => {
    const policy = denyAllPolicy('0190b2c4-0000-7000-8000-000000000000' as InstanceId);
    expect(policy.allows({ name: 'pve_guest_list', risk: 'read' })).toBe(false);
    expect(policy.decide({ name: 'x', risk: 'read' }).denyReason).toBe('no_grant');
  });
});
