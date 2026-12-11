import { describe, expect, it } from 'vitest';
import { isActivePath, navFor } from './nav.ts';

describe('navigation', () => {
  it('shows the admin section only to admins', () => {
    expect(navFor('admin').map((s) => s.id)).toEqual(['admin', 'me']);
    expect(navFor('user').map((s) => s.id)).toEqual(['me']);
  });

  it('matches sub-paths but not prefixes of other segments', () => {
    expect(isActivePath('/servers', '/servers')).toBe(true);
    expect(isActivePath('/servers/abc/grants', '/servers')).toBe(true);
    expect(isActivePath('/servers-old', '/servers')).toBe(false);
  });
});
