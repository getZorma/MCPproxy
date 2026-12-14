import { describe, expect, it } from 'vitest';
import {
  endpointUrl,
  toBlockedServers,
  toMyServers,
  type ExplainedInstance,
} from './my-servers.ts';

const base: ExplainedInstance = {
  instanceId: 'i1',
  slug: 'pve-lab',
  displayName: 'Lab cluster',
  enabled: true,
  grants: [
    { id: 'g1', via: { kind: 'direct' } },
    { id: 'g2', via: { kind: 'group', groupName: 'ops' } },
  ],
  tools: [
    { name: 'b_start', title: 'Start', risk: 'write', allowed: true, grantIds: ['g2'] },
    { name: 'a_list', title: 'List', risk: 'read', allowed: true, grantIds: ['g1', 'g2'] },
    { name: 'c_delete', title: 'Delete', risk: 'destructive', allowed: false, grantIds: [] },
  ],
};

describe('toMyServers', () => {
  it('lists permitted tools by risk, with their sources and the highest level', () => {
    const [server] = toMyServers([base], 'https://mcp.example.test');
    expect(server).toMatchObject({
      slug: 'pve-lab',
      name: 'Lab cluster',
      endpoint: 'https://mcp.example.test/mcp/pve-lab',
      access: { read: 1, write: 1, destructive: 0 },
      sources: ['Direct grant', 'Group ops'],
    });
    expect(server?.tools.map((t) => [t.name, t.from])).toEqual([
      ['a_list', ['Direct grant', 'Group ops']],
      ['b_start', ['Group ops']],
    ]);
  });

  it('leaves out servers that are off or have no permitted tool', () => {
    const off = { ...base, enabled: false };
    const capped = { ...base, tools: base.tools.map((t) => ({ ...t, allowed: false })) };
    expect(toMyServers([off, capped], 'https://mcp.example.test')).toEqual([]);
  });
});

const REMOTE = new Set(['remote-mcp']);

const remote = (overrides: Partial<ExplainedInstance> = {}): ExplainedInstance => ({
  instanceId: 'r1',
  slug: 'notes',
  displayName: 'Notes server',
  enabled: true,
  connectorType: 'remote-mcp',
  fullAccess: { allowed: true, grantIds: ['g1'] },
  grants: [{ id: 'g1', via: { kind: 'direct' } }],
  tools: [],
  ...overrides,
});

describe('toMyServers with a passed-through server', () => {
  it('lists it with full access even though it has no tools', () => {
    const [server] = toMyServers([remote()], 'https://mcp.example.test', REMOTE);
    expect(server).toMatchObject({
      slug: 'notes',
      endpoint: 'https://mcp.example.test/mcp/notes',
      passthrough: true,
      tools: [],
      access: { read: 0, write: 0, destructive: 0 },
      sources: ['Direct grant'],
    });
  });

  it('names only the grants that decided full access', () => {
    const server = remote({
      fullAccess: { allowed: true, grantIds: ['g2'] },
      grants: [
        { id: 'g1', via: { kind: 'direct' } },
        { id: 'g2', via: { kind: 'group', groupName: 'ops' } },
      ],
    });
    expect(toMyServers([server], 'https://mcp.example.test', REMOTE)[0]?.sources).toEqual([
      'Group ops',
    ]);
  });

  it('leaves out one that full access is refused for, or that is switched off', () => {
    const refused = remote({ fullAccess: { allowed: false, denyReason: 'no_grant' } });
    const off = remote({ enabled: false });
    expect(toMyServers([refused, off], 'https://mcp.example.test', REMOTE)).toEqual([]);
  });

  it('treats the same connector type as an ordinary server without the passthrough set', () => {
    expect(toMyServers([remote()], 'https://mcp.example.test')).toEqual([]);
  });
});

describe('toBlockedServers', () => {
  it('explains a grant that is too narrow', () => {
    const [blocked] = toBlockedServers(
      [remote({ fullAccess: { allowed: false, denyReason: 'no_grant', grantIds: [] } })],
      'https://mcp.example.test',
      REMOTE,
    );
    expect(blocked).toMatchObject({ slug: 'notes', sources: ['Direct grant'] });
    expect(blocked?.reason).toContain('whole-server grant');
  });

  it('skips usable servers, switched-off ones and ordinary servers', () => {
    expect(
      toBlockedServers(
        [
          remote(),
          remote({ enabled: false, fullAccess: { allowed: false, denyReason: 'no_grant' } }),
          { ...base, tools: base.tools.map((t) => ({ ...t, allowed: false })) },
        ],
        'https://mcp.example.test',
        REMOTE,
      ),
    ).toEqual([]);
  });
});

describe('endpointUrl', () => {
  it('joins without doubling the slash', () => {
    expect(endpointUrl('https://mcp.example.test/', 'x')).toBe('https://mcp.example.test/mcp/x');
  });
});
