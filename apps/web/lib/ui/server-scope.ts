/**
 * The two places MCP servers are managed from. The admin area (`/servers`) manages the shared
 * servers that admins hand out with grants; the user's own area (`/me/servers`) manages servers a
 * user created for themselves, which nobody else can see or use. The shared server components
 * (wizard, settings, tools, tabs) take a scope and read their links and wording from here.
 */
export type ServerScope = 'admin' | 'own';

export interface ServerScopeView {
  /** The list of servers. */
  listPath: string;
  listLabel: string;
  /** The create wizard. */
  newPath: string;
  /** Page shown after the wizard created a server. */
  donePath: (slug: string) => string;
  /** Root of one server's pages; tabs are `<serverPath>/<tab>`. */
  serverPath: (slug: string) => string;
  /** Tabs of a server, in order. Own servers have no grants and therefore no Access tab. */
  tabs: readonly { segment: ServerTab; label: string }[];
  copy: {
    enableReauth: string;
    enabledHint: string;
    disabledHint: string;
    deleteBullets: readonly string[];
    toolsDescription: (enabled: number, total: number) => string;
    riskCap: string;
    riskCapHint: string;
    disableDestructive: (count: number) => string;
  };
}

export type ServerTab = 'overview' | 'tools' | 'access' | 'activity' | 'settings';

const ADMIN: ServerScopeView = {
  listPath: '/servers',
  listLabel: 'MCP servers',
  newPath: '/servers/new',
  donePath: (slug) => `/servers/new/done?slug=${encodeURIComponent(slug)}`,
  serverPath: (slug) => `/servers/${slug}`,
  tabs: [
    { segment: 'overview', label: 'Overview' },
    { segment: 'tools', label: 'Tools' },
    { segment: 'access', label: 'Access' },
    { segment: 'activity', label: 'Activity' },
    { segment: 'settings', label: 'Settings' },
  ],
  copy: {
    enableReauth: 'Enabling the server again needs a fresh confirmation.',
    enabledHint:
      'Disabling it makes the endpoint answer 404 to everyone, including holders of valid grants.',
    disabledHint: 'The endpoint answers 404 to everyone. Grants and tokens are kept.',
    deleteBullets: [
      'The stored credentials are wiped and the endpoint stops answering.',
      'The audit history is kept.',
    ],
    toolsDescription: (enabled, total) =>
      `${enabled} of ${total} tools are switched on. A switched-off tool is hidden from everyone and cannot be called, whatever the grants say.`,
    riskCap: 'The highest risk level that can run on this server. It wins over every grant.',
    riskCapHint: 'Even a grant for a single named tool cannot exceed the cap.',
    disableDestructive: (count) =>
      `${count} destructive ${count === 1 ? 'tool is' : 'tools are'} switched off for everyone on this server. Access granted to them stops working. You can switch them back on at any time.`,
  },
};

const OWN: ServerScopeView = {
  listPath: '/me/servers',
  listLabel: 'My servers',
  newPath: '/me/servers/new',
  donePath: (slug) => `/me/servers/new/done?slug=${encodeURIComponent(slug)}`,
  serverPath: (slug) => `/me/servers/${slug}`,
  tabs: [
    { segment: 'overview', label: 'Overview' },
    { segment: 'tools', label: 'Tools' },
    { segment: 'activity', label: 'Activity' },
    { segment: 'settings', label: 'Settings' },
  ],
  copy: {
    enableReauth: 'Enabling your server again needs a fresh confirmation.',
    enabledHint: 'Disabling it makes the endpoint answer 404, also to your own tokens.',
    disabledHint: 'The endpoint answers 404. Your settings and tokens are kept.',
    deleteBullets: [
      'The stored credentials are wiped and the endpoint stops answering.',
      'Your call history is kept.',
    ],
    toolsDescription: (enabled, total) =>
      `${enabled} of ${total} tools are switched on. A switched-off tool is hidden from your MCP clients and cannot be called.`,
    riskCap:
      'The highest risk level that can run on this server. Tools above it are blocked even when switched on.',
    riskCapHint: 'Use it as a safety net, for example to keep an AI client read-only.',
    disableDestructive: (count) =>
      `${count} destructive ${count === 1 ? 'tool is' : 'tools are'} switched off on this server. You can switch them back on at any time.`,
  },
};

export function scopeView(scope: ServerScope): ServerScopeView {
  return scope === 'own' ? OWN : ADMIN;
}

/** Which tab a pathname belongs to, for the tab bar's `aria-current`. */
export function isTabActive(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}
