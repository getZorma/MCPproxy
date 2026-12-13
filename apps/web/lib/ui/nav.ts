import type { UserRole } from '@zorma/shared';

export type NavIcon =
  | 'servers'
  | 'users'
  | 'groups'
  | 'audit'
  | 'settings'
  | 'my-servers'
  | 'tokens'
  | 'connect'
  | 'security'
  | 'profile'
  | 'activity';

export interface NavItem {
  href: string;
  label: string;
  icon: NavIcon;
  /** Marks the item with a dot, for example Settings when a new version is available. */
  attention?: string;
}

export interface NavSection {
  id: 'admin' | 'me';
  label: string;
  items: NavItem[];
}

/** Single source of truth for dashboard routes. Feature pages live at these paths. */
export const ADMIN_NAV: NavItem[] = [
  { href: '/servers', label: 'Servers', icon: 'servers' },
  { href: '/users', label: 'Users', icon: 'users' },
  { href: '/groups', label: 'Groups', icon: 'groups' },
  { href: '/audit', label: 'Audit log', icon: 'audit' },
  { href: '/settings', label: 'Settings', icon: 'settings' },
];

export const ME_NAV: NavItem[] = [
  { href: '/me/servers', label: 'My servers', icon: 'my-servers' },
  { href: '/me/tokens', label: 'My tokens', icon: 'tokens' },
  { href: '/me/connect', label: 'Connect', icon: 'connect' },
  { href: '/me/security', label: 'Security', icon: 'security' },
  { href: '/me/profile', label: 'Profile', icon: 'profile' },
  { href: '/me/activity', label: 'My activity', icon: 'activity' },
];

export interface NavOptions {
  /** A newer version of the gateway is available; shown to admins as a dot on Settings. */
  updateAvailable?: boolean;
}

/** Sections visible to a role. The admin section never appears for plain users. */
export function navFor(role: UserRole, options: NavOptions = {}): NavSection[] {
  const sections: NavSection[] = [];
  if (role === 'admin') {
    const items = ADMIN_NAV.map((item) =>
      item.href === '/settings' && options.updateAvailable
        ? { ...item, attention: 'Update available' }
        : item,
    );
    sections.push({ id: 'admin', label: 'Administration', items });
  }
  sections.push({ id: 'me', label: 'Me', items: ME_NAV });
  return sections;
}

/** A link is active on its own path and on any sub-path (`/servers/abc`). */
export function isActivePath(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}
