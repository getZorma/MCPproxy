import { describe, expect, it } from 'vitest';
import { isTabActive, scopeView } from './server-scope.ts';

describe('scopeView', () => {
  it('keeps the admin area where it was', () => {
    const admin = scopeView('admin');
    expect(admin.listPath).toBe('/servers');
    expect(admin.serverPath('pve')).toBe('/servers/pve');
    expect(admin.donePath('pve lab')).toBe('/servers/new/done?slug=pve%20lab');
    expect(admin.tabs.map((t) => t.segment)).toEqual([
      'overview',
      'tools',
      'access',
      'activity',
      'settings',
    ]);
  });

  it('puts own servers below /me/servers, without an Access tab', () => {
    const own = scopeView('own');
    expect(own.listPath).toBe('/me/servers');
    expect(own.newPath).toBe('/me/servers/new');
    expect(own.serverPath('pve-ab12cd34')).toBe('/me/servers/pve-ab12cd34');
    expect(own.donePath('pve-ab12cd34')).toBe('/me/servers/new/done?slug=pve-ab12cd34');
    expect(own.tabs.map((t) => t.segment)).not.toContain('access');
  });

  it('never talks about grants on own servers', () => {
    const { copy } = scopeView('own');
    const texts = [
      copy.enableReauth,
      copy.enabledHint,
      copy.disabledHint,
      copy.riskCap,
      copy.riskCapHint,
      copy.toolsDescription(1, 2),
      copy.disableDestructive(2),
      ...copy.deleteBullets,
    ];
    for (const text of texts) expect(text).not.toMatch(/grant/i);
  });
});

describe('isTabActive', () => {
  it('matches the tab and its sub-pages only', () => {
    expect(isTabActive('/me/servers/a/tools', '/me/servers/a/tools')).toBe(true);
    expect(isTabActive('/me/servers/a/tools/x', '/me/servers/a/tools')).toBe(true);
    expect(isTabActive('/me/servers/a/tools-old', '/me/servers/a/tools')).toBe(false);
  });
});
