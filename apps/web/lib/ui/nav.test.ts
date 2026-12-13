import { describe, expect, it } from 'vitest';
import { ME_NAV, isActivePath, navFor } from './nav.ts';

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

describe('own servers', () => {
  it('keeps "My servers" active on the create wizard and on every own server page', () => {
    const mine = ME_NAV.find((item) => item.label === 'My servers');
    expect(mine?.href).toBe('/me/servers');
    for (const path of ['/me/servers/new', '/me/servers/pve-ab12cd34/settings']) {
      expect(isActivePath(path, mine!.href)).toBe(true);
    }
  });

  it('shows plain users the same link, outside the admin section', () => {
    const sections = navFor('user');
    expect(sections.map((s) => s.id)).toEqual(['me']);
    expect(sections[0]!.items.some((item) => item.href === '/me/servers')).toBe(true);
  });
});
