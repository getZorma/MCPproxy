import { describe, expect, it } from 'vitest';
import { mergeTokenServers } from './token-servers.ts';

const BASE = 'https://gateway.example.com/';

const granted = [
  {
    instanceId: 'g1',
    slug: 'proxmox-lab',
    name: 'Lab',
    endpoint: 'https://gateway.example.com/mcp/proxmox-lab',
  },
];

describe('mergeTokenServers', () => {
  it('lists own servers first, then granted ones, with endpoints', () => {
    const result = mergeTokenServers(
      granted,
      [{ id: 'o1', slug: 'home-ab12cd34', displayName: 'Home', enabled: true }],
      BASE,
    );
    expect(result).toEqual([
      {
        id: 'o1',
        slug: 'home-ab12cd34',
        name: 'Home',
        endpoint: 'https://gateway.example.com/mcp/home-ab12cd34',
        owned: true,
        enabled: true,
      },
      {
        id: 'g1',
        slug: 'proxmox-lab',
        name: 'Lab',
        endpoint: 'https://gateway.example.com/mcp/proxmox-lab',
        owned: false,
        enabled: true,
      },
    ]);
  });

  it('leaves out deleted own servers and keeps switched-off ones marked', () => {
    const result = mergeTokenServers(
      [],
      [
        { id: 'o1', slug: 'a-1', displayName: 'A', enabled: false },
        { id: 'o2', slug: 'b-2', displayName: 'B', enabled: true, deletedAt: new Date() },
      ],
      BASE,
    );
    expect(result.map((s) => [s.id, s.enabled])).toEqual([['o1', false]]);
  });

  it('counts a server in both lists once, as owned', () => {
    const result = mergeTokenServers(
      granted,
      [{ id: 'g1', slug: 'proxmox-lab', displayName: 'Lab', enabled: true }],
      BASE,
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.owned).toBe(true);
  });
});
