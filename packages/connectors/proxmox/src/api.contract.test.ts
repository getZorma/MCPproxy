import { describe, expect, it } from 'vitest';
import { API, endpointParams, schemaParamName } from './api.ts';
import type { Endpoint } from './api.ts';
import schemaFixture from './fixtures/pve-api-schema.json' with { type: 'json' };
import { toolRequirements } from './permissions.ts';

/**
 * Contract test: every endpoint, method and parameter the connector may send exists in the pinned
 * copy of the official PVE API schema (refresh with scripts/update-api-schema.ts), and the
 * privileges the capability matrix assumes match the schema's permission checks.
 */

interface SchemaMethod {
  permissions?: { check?: unknown[]; user?: string; description?: string };
  allowtoken?: number;
  parameters: Record<string, { type?: string; optional?: number; enum?: string[] }>;
}
const SCHEMA = (schemaFixture as { endpoints: Record<string, Record<string, SchemaMethod>> })
  .endpoints;

const cases = (Object.entries(API) as [string, Endpoint][]).flatMap(([id, ep]) =>
  (ep.types ?? [undefined]).map((type) => ({
    id,
    ep,
    type,
    path: type ? ep.path.replace('{type}', type) : ep.path,
  })),
);

describe('PVE API contract', () => {
  it('pins a schema that covers exactly the endpoints in use', () => {
    const used = new Set(cases.map((c) => `${c.ep.method} ${c.path}`));
    const pinned = new Set(
      Object.entries(SCHEMA).flatMap(([path, methods]) =>
        Object.keys(methods).map((m) => `${m} ${path}`),
      ),
    );
    expect([...pinned].sort()).toEqual([...used].sort());
  });

  it.each(cases.map((c) => [`${c.ep.method} ${c.path}`, c] as const))('%s', (_label, c) => {
    const method = SCHEMA[c.path]?.[c.ep.method];
    expect(method, 'endpoint/method missing from the schema').toBeDefined();
    expect(method!.allowtoken, 'API tokens must be allowed').not.toBe(0);
    for (const placeholder of c.path.match(/\{(\w+)\}/g) ?? []) {
      expect(method!.parameters, `path parameter ${placeholder}`).toHaveProperty(
        placeholder.slice(1, -1),
      );
    }
    for (const param of endpointParams(c.ep, c.type)) {
      expect(Object.keys(method!.parameters), `parameter ${param}`).toContain(
        schemaParamName(param),
      );
    }
  });

  it('only sends enum values the schema allows', () => {
    const enumOf = (path: string, method: string, param: string) =>
      SCHEMA[path]?.[method]?.parameters[param]?.enum ?? [];
    expect(enumOf('/cluster/resources', 'GET', 'type')).toEqual(
      expect.arrayContaining(['vm', 'storage', 'node', 'sdn']),
    );
    expect(enumOf('/nodes/{node}/vzdump', 'POST', 'mode')).toEqual(
      expect.arrayContaining(['snapshot', 'suspend', 'stop']),
    );
    expect(enumOf('/nodes/{node}/vzdump', 'POST', 'compress')).toEqual(
      expect.arrayContaining(['0', 'gzip', 'lzo', 'zstd']),
    );
    expect(enumOf('/nodes/{node}/tasks', 'GET', 'source')).toEqual(
      expect.arrayContaining(['archive', 'active', 'all']),
    );
    expect(enumOf('/nodes/{node}/network', 'GET', 'type')).toEqual(
      expect.arrayContaining([
        'bridge',
        'bond',
        'eth',
        'alias',
        'vlan',
        'OVSBridge',
        'OVSBond',
        'OVSPort',
        'OVSIntPort',
        'any_bridge',
      ]),
    );
  });

  it('assumes the privileges the schema checks for guest operations', () => {
    const reqs = toolRequirements(9);
    const checks: [string, string, string][] = [
      ['pve_guest_start', '/nodes/{node}/qemu/{vmid}/status/start', 'POST'],
      ['pve_guest_stop', '/nodes/{node}/lxc/{vmid}/status/stop', 'POST'],
      ['pve_guest_status', '/nodes/{node}/qemu/{vmid}/status/current', 'GET'],
      ['pve_snapshot_create', '/nodes/{node}/qemu/{vmid}/snapshot', 'POST'],
      ['pve_snapshot_rollback', '/nodes/{node}/qemu/{vmid}/snapshot/{snapname}/rollback', 'POST'],
      ['pve_guest_migrate', '/nodes/{node}/qemu/{vmid}/migrate', 'POST'],
      ['pve_guest_migrate_check', '/nodes/{node}/lxc/{vmid}/migrate', 'GET'],
      ['pve_guest_delete', '/nodes/{node}/qemu/{vmid}', 'DELETE'],
      ['pve_guest_agent_info', '/nodes/{node}/qemu/{vmid}/agent/get-osinfo', 'GET'],
      ['pve_node_status', '/nodes/{node}/status', 'GET'],
      ['pve_cluster_status', '/cluster/status', 'GET'],
      ['pve_backup_job_list', '/cluster/backup', 'GET'],
    ];
    for (const [tool, path, method] of checks) {
      const check = SCHEMA[path]![method]!.permissions!.check as [string, string, string[]];
      expect(check[0], `${tool}: simple perm check`).toBe('perm');
      const assumed = reqs[tool]!.flatMap((n) => n.anyOf);
      for (const priv of check[2]) expect(assumed, `${tool} needs ${priv}`).toContain(priv);
    }
  });
});
