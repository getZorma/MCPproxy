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

/** Sections visible to a role. The admin section never appears for plain users. */
export function navFor(role: UserRole): NavSection[] {
  const sections: NavSection[] = [];
  if (role === 'admin') sections.push({ id: 'admin', label: 'Administration', items: ADMIN_NAV });
  sections.push({ id: 'me', label: 'Me', items: ME_NAV });
  return sections;
}

/** A link is active on its own path and on any sub-path (`/servers/abc`). */
export function isActivePath(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}
