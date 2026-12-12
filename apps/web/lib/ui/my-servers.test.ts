import { describe, expect, it } from 'vitest';
import { endpointUrl, toMyServers, type ExplainedInstance } from './my-servers.ts';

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

describe('endpointUrl', () => {
  it('joins without doubling the slash', () => {
    expect(endpointUrl('https://mcp.example.test/', 'x')).toBe('https://mcp.example.test/mcp/x');
  });
});
