import { createTestToolContext } from '@zorma/connector-sdk/testing';
import type { ToolContext, ToolResult } from '@zorma/connector-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PatchMonClient } from './client.ts';
import { patchmonConnector } from './index.ts';
import { RESULT_BUDGET } from './shape.ts';
import { createFakeClient, GROUP_IDS, HOST_IDS, startFakePatchMon } from './testing.ts';
import type { FakePatchMon, FakePatchMonOptions } from './testing.ts';

let fake: FakePatchMon;
let client: PatchMonClient;

async function start(options: FakePatchMonOptions = {}) {
  await client?.close();
  await fake?.close();
  fake = await startFakePatchMon(options);
  client = createFakeClient(fake);
}
beforeEach(() => start({ scopes: { host: ['get', 'delete'] } }));
afterEach(async () => {
  await client.close();
  await fake.close();
});

type Data = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Call {
  result: ToolResult;
  data: Data;
  isError: boolean;
}

async function call(
  name: string,
  args: Record<string, unknown> = {},
  overrides: Partial<Omit<ToolContext<PatchMonClient>, 'client'>> = {},
): Promise<Call> {
  const tool = patchmonConnector.tools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const parsed = tool.input.parse(args); // as the gateway does before calling the handler
  const result = await tool.handler(parsed, createTestToolContext(client, overrides));
  const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
  expect(text.length, `${name} result size`).toBeLessThanOrEqual(RESULT_BUDGET + 2_000);
  return { result, data: JSON.parse(text) as Data, isError: result.isError === true };
}
async function ok(name: string, args: Record<string, unknown> = {}): Promise<Data> {
  const r = await call(name, args);
  expect(r.isError, JSON.stringify(r.data)).toBe(false);
  return r.data;
}
async function fails(name: string, args: Record<string, unknown> = {}): Promise<Data> {
  const r = await call(name, args);
  expect(r.isError, JSON.stringify(r.data)).toBe(true);
  expect(r.result.structuredContent).toEqual(r.data);
  expect(Object.keys(r.data)).toEqual(expect.arrayContaining(['code', 'message', 'retryable']));
  return r.data;
}
const names = (d: Data) => d.items.map((i: Data) => i.name);

describe('patchmon_host_list', () => {
  it('lists all hosts by name with their patch state', async () => {
    const d = await ok('patchmon_host_list');
    expect(d).toMatchObject({ count: 4, total: 4, page: 1 });
    expect(names(d)).toEqual(['build-01', 'db-01', 'old-01', 'web-01']);
    expect(d.items[3]).toMatchObject({
      id: HOST_IDS.web,
      name: 'web-01',
      hostname: 'web01.example.com',
      ip: '192.168.1.10',
      groups: ['Production'],
      os: 'Ubuntu 24.04 LTS',
      status: 'active',
      reporting_state: 'reporting',
      update_state: 'security_required',
      updates: 5,
      security_updates: 3,
      needs_reboot: true,
    });
    expect(fake.requests.at(-1)!.query).toEqual({ include: 'stats' });
  });

  it('filters and sorts', async () => {
    expect(names(await ok('patchmon_host_list', { update_state: 'security_required' }))).toEqual([
      'old-01',
      'web-01',
    ]);
    expect(names(await ok('patchmon_host_list', { needs_reboot: true }))).toEqual(['web-01']);
    expect(names(await ok('patchmon_host_list', { status: 'inactive' }))).toEqual(['old-01']);
    expect(names(await ok('patchmon_host_list', { reporting_state: 'overdue' }))).toEqual([
      'build-01',
    ]);
    expect(names(await ok('patchmon_host_list', { os: 'ubuntu' }))).toEqual(['old-01', 'web-01']);
    expect(names(await ok('patchmon_host_list', { search: '10.0.0' }))).toEqual([
      'build-01',
      'old-01',
    ]);
    expect(names(await ok('patchmon_host_list', { sort: 'security_updates' }))).toEqual([
      'web-01',
      'old-01',
      'build-01',
      'db-01',
    ]);
    expect(names(await ok('patchmon_host_list', { sort: 'last_report' }))[0]).toBe('old-01');
  });

  it('filters by host group name or id upstream', async () => {
    const d = await ok('patchmon_host_list', { host_groups: ['Databases', GROUP_IDS.development] });
    expect(names(d)).toEqual(['build-01', 'db-01']);
    expect(fake.requests.at(-1)!.query.hostgroup).toBe(`Databases,${GROUP_IDS.development}`);
    expect((await ok('patchmon_host_list', { host_groups: ['Nope'] })).total).toBe(0);
    expect(() => patchmonConnector.tools[0]!.input.parse({ host_groups: ['a,b'] })).toThrow();
  });

  it('pages', async () => {
    const p1 = await ok('patchmon_host_list', { page_size: 3 });
    expect(p1).toMatchObject({ count: 3, total: 4, next_page: 2 });
    const p2 = await ok('patchmon_host_list', { page_size: 3, page: 2 });
    expect(names(p2)).toEqual(['web-01']);
    expect(p2).not.toHaveProperty('next_page');
  });

  it('derives the patch position on PatchMon before 2.0.3', async () => {
    await start({ legacy: true });
    const d = await ok('patchmon_host_list', { update_state: 'updates_pending' });
    expect(names(d)).toEqual(['build-01']);
    expect(d.items[0].status).toBe('active');
  });
});

describe('patchmon_fleet_summary', () => {
  it('summarises all hosts', async () => {
    const d = await ok('patchmon_fleet_summary');
    expect(d).toMatchObject({
      hosts_total: 4,
      by_status: { active: 3, inactive: 1 },
      by_reporting_state: { reporting: 2, overdue: 1, stale: 1 },
      by_update_state: { security_required: 2, updates_pending: 1, up_to_date: 1 },
      needs_reboot: 1,
      updates_total: 9,
      security_updates_total: 4,
    });
    expect(d.by_os[0]).toEqual({ os: 'Debian 12', hosts: 1 });
    expect(d.by_group).toContainEqual({
      group: 'Production',
      hosts: 2,
      needing_updates: 1,
      security_required: 1,
    });
    expect(d.by_group).toContainEqual(expect.objectContaining({ group: '(no group)', hosts: 1 }));
    expect(d.most_security_updates.map((h: Data) => h.name)).toEqual(['web-01', 'old-01']);
    expect(d.not_reporting.map((h: Data) => h.name)).toEqual(['old-01', 'build-01']);
  });

  it('limits to host groups', async () => {
    const d = await ok('patchmon_fleet_summary', { host_groups: ['Production'], top: 1 });
    expect(d.hosts_total).toBe(2);
    expect(d.most_security_updates).toHaveLength(1);
  });
});

describe('patchmon_host_get', () => {
  it('combines info, stats, system, notes and Docker', async () => {
    const d = await ok('patchmon_host_get', { host: HOST_IDS.web });
    expect(d).toMatchObject({
      id: HOST_IDS.web,
      name: 'web-01',
      hostname: 'web01.example.com',
      os: 'Ubuntu 24.04 LTS',
      agent_version: '2.1.4',
      groups: [{ id: GROUP_IDS.production, name: 'Production' }],
      packages: { installed: 306, outdated: 5, security_updates: 3, repositories: 4 },
      needs_reboot: true,
      reboot_reason: 'Kernel update pending',
      docker: { enabled: true, containers: 12 },
      notes: 'Public web server. Patch window: Sunday 02:00.',
    });
    expect(d.system).toMatchObject({
      kernel_version: '6.8.0-45-generic',
      installed_kernel_version: '6.8.0-50-generic',
    });
    expect(d.system).not.toHaveProperty('selinux_status');
    expect(d).not.toHaveProperty('network');
  });

  it('resolves a host by name, hostname or IP and adds the network on request', async () => {
    for (const host of ['WEB-01', 'web01.example.com', '192.168.1.10']) {
      expect((await ok('patchmon_host_get', { host })).id, host).toBe(HOST_IDS.web);
    }
    const d = await ok('patchmon_host_get', { host: 'db-01', include_network: true });
    expect(d.network).toMatchObject({ gateway_ip: '192.168.1.1', interfaces: [{ name: 'eth0' }] });
  });

  it('leaves out what a host that never reported does not know yet', async () => {
    fake.addHost({
      id: '550e8400-e29b-41d4-a716-446655440008',
      friendly_name: 'new-01',
      status: 'pending',
      os_type: 'unknown',
      os_version: 'unknown',
    });
    const d = await ok('patchmon_host_get', { host: 'new-01' });
    expect(d).not.toHaveProperty('os');
    expect(d.system).not.toHaveProperty('cpu_cores');
    expect(d.system).not.toHaveProperty('ram_installed');
    expect(d.system.swap_size).toBe(0);
    const list = await ok('patchmon_host_list', { status: 'pending' });
    expect(list.items).toEqual([expect.not.objectContaining({ os: expect.anything() })]);
  });

  it('explains unknown and ambiguous names', async () => {
    expect((await fails('patchmon_host_get', { host: 'nope' })).code).toBe('not_found');
    fake.addHost({ id: '550e8400-e29b-41d4-a716-446655440009', friendly_name: 'web-01' });
    const amb = await fails('patchmon_host_get', { host: 'web-01' });
    expect(amb.code).toBe('invalid_argument');
    expect(amb.details.candidates).toHaveLength(2);
    expect(
      (await fails('patchmon_host_get', { host: '00000000-0000-4000-8000-000000000000' })).code,
    ).toBe('not_found');
  });
});

describe('patchmon_host_packages', () => {
  it('lists outstanding updates, security first', async () => {
    const d = await ok('patchmon_host_packages', { host: 'web-01' });
    expect(d).toMatchObject({
      host: { id: HOST_IDS.web, name: 'web-01' },
      filter: 'updates',
      total: 5,
      security_updates: 3,
    });
    expect(d.items.map((p: Data) => p.name)).toEqual([
      'libssl3',
      'openssl',
      'sudo',
      'curl',
      'nginx',
    ]);
    expect(d.items[1]).toMatchObject({
      name: 'openssl',
      installed: '3.0.2-0ubuntu1.14',
      available: '3.0.2-0ubuntu1.18',
      security: true,
    });
    expect(fake.requests.at(-1)!.query).toEqual({ updates_only: 'true' });
  });

  it('narrows to security updates or one package, and pages all packages', async () => {
    expect(
      (await ok('patchmon_host_packages', { host: HOST_IDS.web, filter: 'security' })).total,
    ).toBe(3);
    const one = await ok('patchmon_host_packages', {
      host: HOST_IDS.web,
      filter: 'all',
      name_contains: 'BASH',
    });
    expect(one.items).toEqual([
      expect.objectContaining({ name: 'bash', installed: '5.2.21-2ubuntu4' }),
    ]);
    expect(one.items[0]).not.toHaveProperty('available');
    const all = await ok('patchmon_host_packages', { host: HOST_IDS.web, filter: 'all' });
    expect(all).toMatchObject({ total: 306, count: 100, next_page: 2 });
    const big = await ok('patchmon_host_packages', {
      host: HOST_IDS.web,
      filter: 'all',
      page_size: 200,
    });
    expect(big.count).toBeLessThanOrEqual(200);
  });
});

describe('patchmon_host_report_list and patchmon_host_job_list', () => {
  it('lists reports with errors', async () => {
    const d = await ok('patchmon_host_report_list', { host: 'web-01', limit: 5 });
    expect(d.count).toBe(3);
    expect(d.items[2]).toMatchObject({ status: 'error', error: 'apt-get update failed' });
    expect(fake.requests.at(-1)!.query).toEqual({ limit: '5' });
  });

  it('lists jobs with shortened output', async () => {
    const d = await ok('patchmon_host_job_list', { host: HOST_IDS.web });
    expect(d.queue).toEqual({ waiting: 0, active: 1, delayed: 0, failed: 1 });
    expect(d.items[0].output.length).toBeLessThanOrEqual(2_001);
    expect(d.items[1]).toMatchObject({
      job: 'update_agent',
      status: 'failed',
      error: 'agent offline',
    });
  });
});

describe('patchmon_host_delete', () => {
  it('previews, then deletes with the token', async () => {
    const preview = await ok('patchmon_host_delete', { host_id: HOST_IDS.old });
    expect(preview).toMatchObject({
      confirmation_required: true,
      preview: { host: { id: HOST_IDS.old, name: 'old-01', outstanding_updates: 2 } },
    });
    expect(fake.writes).toEqual([]);
    const done = await ok('patchmon_host_delete', {
      host_id: HOST_IDS.old,
      confirmation_token: preview.confirmation_token,
    });
    expect(done).toEqual({ deleted: true, host: { id: HOST_IDS.old, name: 'old-01' } });
    expect(fake.hosts.has(HOST_IDS.old)).toBe(false);
    const again = await fails('patchmon_host_delete', {
      host_id: HOST_IDS.old,
      confirmation_token: preview.confirmation_token,
    });
    expect(again.code).toBe('not_found');
  });

  it('refuses a token for another host or a host that changed', async () => {
    const preview = await ok('patchmon_host_delete', { host_id: HOST_IDS.old });
    const other = await fails('patchmon_host_delete', {
      host_id: HOST_IDS.build,
      confirmation_token: preview.confirmation_token,
    });
    expect(other.code).toBe('confirmation_invalid');
    const p2 = await ok('patchmon_host_delete', { host_id: HOST_IDS.old });
    fake.hosts.get(HOST_IDS.old)!.hostname = 'reused.example.com';
    const changed = await fails('patchmon_host_delete', {
      host_id: HOST_IDS.old,
      confirmation_token: p2.confirmation_token,
    });
    expect(changed.code).toBe('confirmation_invalid');
    expect(fake.hosts.has(HOST_IDS.old)).toBe(true);
    expect(fake.writes).toEqual([]);
  });

  it('accepts ids only and reports a missing scope', async () => {
    expect(() => patchmonConnector.tools.at(-1)!.input.parse({ host_id: 'old-01' })).toThrow();
    await start({ scopes: { host: ['get'] } });
    const preview = await ok('patchmon_host_delete', { host_id: HOST_IDS.old.toUpperCase() });
    const denied = await fails('patchmon_host_delete', {
      host_id: HOST_IDS.old,
      confirmation_token: preview.confirmation_token,
    });
    expect(denied.code).toBe('permission_denied');
    expect(fake.hosts.has(HOST_IDS.old)).toBe(true);
  });
});
