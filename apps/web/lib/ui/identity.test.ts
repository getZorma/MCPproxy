import { describe, expect, it } from 'vitest';
import {
  accessRows,
  countAllowedTools,
  countFullAccessServers,
  isPassthroughInstance,
  filterUsers,
  friendlyFailure,
  friendlyResult,
  formatTimestamp,
  formatToolCounts,
  grantSource,
  highestRisk,
  parseUserFilter,
  summarizeMembership,
  type ExplainInstance,
  type GrantImpact,
} from './identity.ts';

const users = [
  {
    username: 'alice',
    email: 'alice@example.test',
    role: 'admin',
    status: 'active',
    kind: 'human',
  },
  { username: 'bob', email: null, role: 'user', status: 'disabled', kind: 'human' },
  { username: 'ci-bot', email: null, role: 'user', status: 'active', kind: 'service' },
] as const;

describe('users filter', () => {
  it('ignores unknown values and trims the search', () => {
    expect(
      parseUserFilter({ q: '  bo ', role: 'root', status: 'active', kind: ['service'] }),
    ).toEqual({
      q: 'bo',
      status: 'active',
      kind: 'service',
    });
  });

  it('searches username and email, case-insensitively', () => {
    expect(filterUsers(users, { q: 'ALICE' }).map((u) => u.username)).toEqual(['alice']);
    expect(filterUsers(users, { q: 'example.test' }).map((u) => u.username)).toEqual(['alice']);
    expect(filterUsers(users, { q: 'nobody' })).toEqual([]);
  });

  it('combines the exact filters', () => {
    expect(filterUsers(users, { role: 'user', status: 'active' }).map((u) => u.username)).toEqual([
      'ci-bot',
    ]);
    expect(filterUsers(users, {}).length).toBe(3);
  });
});

const instance = (overrides: Partial<ExplainInstance> = {}): ExplainInstance => ({
  slug: 'pve-1',
  displayName: 'Cluster',
  enabled: true,
  maxRisk: 'destructive',
  grants: [
    {
      id: 'g1',
      via: { kind: 'group', groupId: 'a', groupName: 'Ops' },
      scope: { kind: 'risk', maxRisk: 'read' },
      expiresAt: null,
    },
    {
      id: 'g2',
      via: { kind: 'direct' },
      scope: { kind: 'tool', toolName: 'vm_delete' },
      expiresAt: null,
    },
  ],
  tools: [
    { name: 'vm_list', title: 'List VMs', risk: 'read', allowed: true, grantIds: ['g1'] },
    { name: 'vm_delete', title: 'Delete VM', risk: 'destructive', allowed: true, grantIds: ['g2'] },
    { name: 'vm_start', title: 'Start VM', risk: 'write', allowed: false, grantIds: [] },
  ],
  ...overrides,
});

describe('effective access', () => {
  it('words the source of a grant', () => {
    const [g1, g2] = instance().grants;
    expect(grantSource(g1!)).toBe('via group Ops (read)');
    expect(grantSource(g2!)).toBe('direct (tool)');
    expect(grantSource({ via: { kind: 'direct' }, scope: { kind: 'instance' } })).toBe(
      'direct (whole server)',
    );
  });

  it('lists only allowed tools with their sources', () => {
    expect(accessRows(instance()).map((r) => [r.name, r.sources])).toEqual([
      ['vm_list', ['via group Ops (read)']],
      ['vm_delete', ['direct (tool)']],
    ]);
  });

  it('can narrow to destructive tools', () => {
    expect(accessRows(instance(), { destructiveOnly: true }).map((r) => r.name)).toEqual([
      'vm_delete',
    ]);
  });

  it('gives no access on a disabled server', () => {
    expect(accessRows(instance({ enabled: false }))).toEqual([]);
    expect(countAllowedTools([instance({ enabled: false })])).toBe(0);
    expect(countAllowedTools([])).toBe(0);
    expect(countAllowedTools([instance()])).toBe(2);
  });

  it('lists a source once when two grants of one group cover a tool', () => {
    const both = instance({
      tools: [
        { name: 'vm_list', title: 'List', risk: 'read', allowed: true, grantIds: ['g1', 'g1'] },
      ],
    });
    expect(accessRows(both)[0]?.sources).toEqual(['via group Ops (read)']);
  });
});

const impact = (read: number, write: number, destructive: number): GrantImpact => ({
  grantId: 'x',
  instanceSlug: 'pve-1',
  instanceName: 'Cluster',
  scope: { kind: 'instance' },
  toolsByRisk: { read, write, destructive },
});

describe('membership access', () => {
  it('finds the highest risk', () => {
    expect(highestRisk({ read: 2, write: 0, destructive: 0 })).toBe('read');
    expect(highestRisk({ read: 2, write: 1, destructive: 0 })).toBe('write');
    expect(highestRisk({ read: 0, write: 0, destructive: 0 })).toBeNull();
  });

  it('asks for confirmation from write upwards only', () => {
    expect(summarizeMembership([])).toMatchObject({ maxRisk: null, needsReauth: false });
    expect(summarizeMembership([impact(3, 0, 0)])).toMatchObject({
      maxRisk: 'read',
      needsReauth: false,
    });
    expect(summarizeMembership([impact(3, 0, 0), impact(0, 1, 0)])).toMatchObject({
      maxRisk: 'write',
      needsReauth: true,
    });
    expect(summarizeMembership([impact(0, 0, 1)])).toMatchObject({
      maxRisk: 'destructive',
      needsReauth: true,
    });
  });

  it('formats counts', () => {
    expect(formatToolCounts({ read: 3, write: 0, destructive: 1 })).toBe('3 read, 1 destructive');
    expect(formatToolCounts({ read: 0, write: 0, destructive: 0 })).toBe('no tools');
  });
});

describe('formatTimestamp', () => {
  it('prints UTC without seconds', () => {
    expect(formatTimestamp(new Date('2026-12-11T14:03:59.000Z'))).toBe('2026-12-11 14:03 UTC');
    expect(formatTimestamp('2026-12-11T14:03:59.000Z')).toBe('2026-12-11 14:03 UTC');
  });

  it('falls back for missing or invalid dates', () => {
    expect(formatTimestamp(null)).toBe('Never');
    expect(formatTimestamp(undefined, '—')).toBe('—');
    expect(formatTimestamp('nonsense')).toBe('Never');
  });
});

describe('friendlyFailure', () => {
  it('explains the last-administrator guard', () => {
    expect(friendlyFailure('This is the last active administrator')).toBe(
      'This is the last active administrator. Create or promote another administrator first, then try again.',
    );
  });

  it('explains it for an administrator who cannot sign in either', () => {
    expect(
      friendlyFailure(
        'No other administrator can sign in, so this administrator cannot be removed',
      ),
    ).toBe(
      'No other administrator can sign in, so this administrator cannot be removed. Create or promote another administrator first, then try again.',
    );
  });

  it('applies to failed results only', () => {
    const failed = { ok: false, message: 'This is the last administrator who can sign in' };
    expect(friendlyResult(failed).message).toMatch(/Create or promote another administrator/);
    const ok = { ok: true, data: 1 };
    expect(friendlyResult(ok)).toBe(ok);
  });

  it('leaves other messages alone', () => {
    expect(friendlyFailure('Username is already taken')).toBe('Username is already taken');
  });
});

describe('passed-through servers in the effective access', () => {
  const remote = (overrides: Partial<ExplainInstance> = {}): ExplainInstance =>
    instance({
      slug: 'notes',
      connectorType: 'remote-mcp',
      fullAccess: { allowed: true },
      tools: [],
      ...overrides,
    });
  const types = new Set(['remote-mcp']);

  it('recognises them by connector type', () => {
    expect(isPassthroughInstance(remote(), types)).toBe(true);
    expect(isPassthroughInstance(instance(), types)).toBe(false);
    expect(isPassthroughInstance(remote(), new Set())).toBe(false);
  });

  it('counts full access on switched-on servers only', () => {
    expect(countFullAccessServers([remote(), instance()], types)).toBe(1);
    expect(countFullAccessServers([remote({ enabled: false })], types)).toBe(0);
    expect(
      countFullAccessServers(
        [remote({ fullAccess: { allowed: false, denyReason: 'no_grant' } })],
        types,
      ),
    ).toBe(0);
  });

  it('has no tool rows for them', () => {
    expect(accessRows(remote())).toEqual([]);
  });
});

describe('membership of a group with a grant on a passed-through server', () => {
  const remoteImpact = (scope: GrantImpact['scope'], passthrough = true): GrantImpact => ({
    grantId: 'g',
    instanceSlug: 'notes',
    instanceName: 'Notes',
    scope,
    toolsByRisk: { read: 0, write: 0, destructive: 0 },
    passthrough,
  });

  it('counts a whole-server grant as destructive access that needs a confirmation', () => {
    expect(summarizeMembership([remoteImpact({ kind: 'instance' })])).toMatchObject({
      maxRisk: 'destructive',
      needsReauth: true,
    });
  });

  it('counts a narrower grant as nothing', () => {
    expect(
      summarizeMembership([remoteImpact({ kind: 'risk', maxRisk: 'write' })]).maxRisk,
    ).toBeNull();
    expect(summarizeMembership([remoteImpact({ kind: 'tool', toolName: 'x' })]).maxRisk).toBeNull();
  });
});
