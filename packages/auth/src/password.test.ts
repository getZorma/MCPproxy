import { hash } from '@node-rs/argon2';
import { describe, expect, it } from 'vitest';
import {
  checkPasswordPolicy,
  hashPassword,
  passwordNeedsRehash,
  verifyPassword,
} from './password.ts';

describe('checkPasswordPolicy', () => {
  it.each([
    ['short', 'too_short'],
    ['elevenchars', 'too_short'],
    ['password1234', 'too_common'],
    ['PASSWORD1234', 'too_common'],
    ['aaaaaaaaaaaaaaaa', 'too_common'],
    ['x'.repeat(1025), 'too_long'],
    ['alice-is-the-best', 'contains_username'],
  ])('%s → %s', (password, violation) => {
    expect(checkPasswordPolicy(password, { username: 'Alice' })).toEqual({
      ok: false,
      error: violation,
    });
  });

  it('accepts a long unusual password and counts code points', () => {
    expect(checkPasswordPolicy('violet-tractor-glides', { username: 'alice' }).ok).toBe(true);
    // 12 emoji are 12 characters even though they are 24 UTF-16 code units.
    expect(checkPasswordPolicy('🙂🙃🙂🙃🙂🙃🙂🙃🙂🙃🙂').ok).toBe(false);
    expect(checkPasswordPolicy('🙂🙃🙂🙃🙂🙃🙂🙃🙂🙃🙂🙃').ok).toBe(true);
  });
});

describe('hashPassword / verifyPassword', () => {
  it('hashes with Argon2id and verifies', async () => {
    const stored = await hashPassword('violet-tractor-glides');
    expect(stored).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(stored, 'violet-tractor-glides')).toEqual({
      ok: true,
      needsRehash: false,
    });
    expect((await verifyPassword(stored, 'violet-tractor-glide')).ok).toBe(false);
  });

  it('flags hashes with outdated parameters for rehashing', async () => {
    const weak = await hash('violet-tractor-glides', { memoryCost: 8192, timeCost: 1 });
    expect(passwordNeedsRehash(weak)).toBe(true);
    expect(await verifyPassword(weak, 'violet-tractor-glides')).toEqual({
      ok: true,
      needsRehash: true,
    });
    expect(passwordNeedsRehash('not a hash')).toBe(true);
  });

  it('runs a dummy verification for missing or malformed hashes', async () => {
    expect(await verifyPassword(null, 'whatever-password')).toEqual({
      ok: false,
      needsRehash: false,
    });
    expect(await verifyPassword('garbage', 'whatever-password')).toEqual({
      ok: false,
      needsRehash: false,
    });
    expect((await verifyPassword(null, '')).ok).toBe(false);
  });
});
