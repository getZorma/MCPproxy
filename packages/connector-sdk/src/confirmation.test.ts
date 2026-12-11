import { describe, expect, it } from 'vitest';
import { canonicalJson, issueConfirmationToken, verifyConfirmationToken } from './confirmation.ts';
import type { ConfirmationBinding } from './confirmation.ts';

const binding: ConfirmationBinding = {
  principalId: 'p1',
  instanceId: 'i1',
  tool: 'pve_guest_stop',
  args: { vmid: 100, node: 'pve1' },
  stateDigest: 'abc',
};

describe('confirmation tokens', () => {
  it('accepts the token once for the same binding', () => {
    const { token, expiresAt } = issueConfirmationToken(binding);
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now() + 100_000);
    // Argument order does not matter.
    const same = { ...binding, args: { node: 'pve1', vmid: 100 } };
    expect(verifyConfirmationToken(token, same)).toEqual({ ok: true });
    expect(verifyConfirmationToken(token, same)).toEqual({ ok: false, reason: 'used' });
  });

  it.each([
    ['principal', { principalId: 'p2' }],
    ['instance', { instanceId: 'i2' }],
    ['tool', { tool: 'pve_guest_delete' }],
    ['arguments', { args: { vmid: 101, node: 'pve1' } }],
    ['state digest', { stateDigest: 'def' }],
  ])('rejects a different %s', (_label, change) => {
    const { token } = issueConfirmationToken(binding);
    expect(verifyConfirmationToken(token, { ...binding, ...change })).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });

  it('expires', () => {
    const now = Date.now();
    const { token } = issueConfirmationToken(binding, { now, ttlMs: 1_000 });
    expect(verifyConfirmationToken(token, binding, { now: now + 1_001 })).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('rejects malformed and tampered tokens', () => {
    expect(verifyConfirmationToken('nope', binding)).toEqual({ ok: false, reason: 'malformed' });
    const { token } = issueConfirmationToken(binding);
    const [exp, nonce, sig] = token.split('.') as [string, string, string];
    const later = (parseInt(exp, 36) + 600_000).toString(36);
    expect(verifyConfirmationToken(`${later}.${nonce}.${sig}`, binding)).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });

  it('serialises canonically', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { f: 1, e: 2 }], c: undefined } })).toBe(
      '{"a":{"d":[1,{"e":2,"f":1}]},"b":1}',
    );
  });
});
