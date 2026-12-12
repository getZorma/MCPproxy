import { RESERVED_SLUGS } from '@zorma/shared';
import { describe, expect, it } from 'vitest';
import { nextFreeSlug, slugBase, validateSlug } from './slug.ts';

describe('validateSlug', () => {
  it.each(['proxmox-1', 'abc', 'a1-b2-c3', 'x'.repeat(48)])('accepts %s', (slug) => {
    expect(validateSlug(slug).ok).toBe(true);
  });

  it.each(['ab', 'x'.repeat(49), 'Proxmox-1', '-abc', 'abc-', 'a--b', 'a_b', 'a b', 'ä-1', ''])(
    'rejects %j',
    (slug) => {
      expect(validateSlug(slug).ok).toBe(false);
    },
  );

  it.each(RESERVED_SLUGS)('rejects the reserved route segment %s', (slug) => {
    const result = validateSlug(slug);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(/reserved/);
  });

  it('reserves the fixed segments below /servers/', () => {
    expect(RESERVED_SLUGS).toContain('new');
  });
});

describe('nextFreeSlug', () => {
  it('numbers from 1 and skips taken slugs', () => {
    expect(nextFreeSlug('proxmox', new Set())).toBe('proxmox-1');
    expect(nextFreeSlug('proxmox', new Set(['proxmox-1', 'proxmox-2', 'proxmox-4']))).toBe(
      'proxmox-3',
    );
  });

  it('turns connector type characters into slug-safe ones', () => {
    expect(slugBase('my_connector')).toBe('my-connector');
    expect(nextFreeSlug('My__Type', new Set())).toBe('my-type-1');
    expect(validateSlug(nextFreeSlug('x'.repeat(64), new Set())).ok).toBe(true);
  });
});
