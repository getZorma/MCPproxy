import { createTestToolContext } from '@zorma/connector-sdk/testing';
import type { ToolContext, ToolResult } from '@zorma/connector-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProxmoxClient } from './client.ts';
import { proxmoxConnector } from './index.ts';
import { RESULT_BUDGET } from './shape.ts';
import { createFakeClient, FAKE_TOKEN_ID, startFakePve } from './testing.ts';
import type { FakePve } from './testing.ts';

let fake: FakePve;
let client: ProxmoxClient;

beforeEach(async () => {
  fake = await startFakePve();
  client = createFakeClient(fake);
});
afterEach(async () => {
  await client.close();
  await fake.close();
});

type Data = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Call {
  result: ToolResult;
  data: Data;
  isError: boolean;
  ctx: ReturnType<typeof createTestToolContext<ProxmoxClient>>;
}

async function call(
  name: string,
  args: Record<string, unknown> = {},
  overrides: Partial<Omit<ToolContext<ProxmoxClient>, 'client'>> = {},
): Promise<Call> {
  const tool = proxmoxConnector.tools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const parsed = tool.input.parse(args); // as the gateway does before calling the handler
  const ctx = createTestToolContext(client, overrides);
  const result = await tool.handler(parsed, ctx);
  const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
  expect(text.length, `${name} result size`).toBeLessThanOrEqual(RESULT_BUDGET + 2_000);
  return { result, data: JSON.parse(text) as Data, isError: result.isError === true, ctx };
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
  expect(Object.keys(r.data).sort()).toEqual(
    expect.arrayContaining(['code', 'message', 'retryable']),
  );
  return r.data;
}

/** Runs a destructive tool through preview + confirmation. */
async function confirmed(
  name: string,
  args: Record<string, unknown>,
): Promise<{ preview: Data; result: Data }> {
  const preview = await ok(name, args);
  expect(preview.confirmation_required).toBe(true);
  const result = await call(name, { ...args, confirmation_token: preview.confirmation_token });
  return { preview, result: result.data };
}

describe('read tools', () => {
  it('pve_cluster_status', async () => {
    const d = await ok('pve_cluster_status');
    expect(d.cluster).toEqual({ name: 'lab', quorate: true, nodes: 2, config_version: 3 });
    expect(d.nodes_online).toBe(2);
    expect(d.nodes[0]).toMatchObject({ node: 'pve1', online: true, local: true });
  });

  it('pve_node_list and pve_node_status', async () => {
    const list = await ok('pve_node_list');
    expect(list.items.map((n: Data) => n.node)).toEqual(['pve1', 'pve2']);
    expect(list.items[0]).toMatchObject({ status: 'online', cpu_pct: 10, cpus: 16 });
    const status = await ok('pve_node_status', { node: 'pve2' });
    expect(status).toMatchObject({
      node: 'pve2',
      kernel: '6.14.8-2-pve',
      cpus: 16,
      boot_mode: 'efi',
    });
    expect((await fails('pve_node_status', { node: 'nope' })).code).toBe('not_found');
  });

  it('pve_resource_list filters by type, node and status', async () => {
    const all = await ok('pve_resource_list');
    expect(new Set(all.items.map((r: Data) => r.type))).toEqual(
      new Set(['qemu', 'lxc', 'node', 'storage']),
    );
    const vms = await ok('pve_resource_list', { type: 'vm', node: 'pve2', status: 'running' });
    expect(vms.items).toEqual([
      expect.objectContaining({ id: 'lxc/200', vmid: 200, node: 'pve2', type: 'lxc' }),
    ]);
  });

  it('pve_guest_list filters and excludes templates by default', async () => {
    const all = await ok('pve_guest_list');
    expect(all.items.map((g: Data) => g.vmid)).toEqual([100, 101, 200, 201]);
    for (const g of all.items)
      expect(g).toEqual(
        expect.objectContaining({
          vmid: expect.any(Number),
          node: expect.any(String),
          type: expect.any(String),
        }),
      );
    expect((await ok('pve_guest_list', { include_templates: true })).total).toBe(5);
    expect((await ok('pve_guest_list', { type: 'lxc' })).items.map((g: Data) => g.vmid)).toEqual([
      200, 201,
    ]);
    expect((await ok('pve_guest_list', { tag: 'web' })).items.map((g: Data) => g.name)).toEqual([
      'web01',
    ]);
    expect(
      (await ok('pve_guest_list', { name_contains: 'DB' })).items.map((g: Data) => g.vmid),
    ).toEqual([101]);
    expect(
      (await ok('pve_guest_list', { status: 'running' })).items.map((g: Data) => g.vmid),
    ).toEqual([100, 200]);
    const verbose = await ok('pve_guest_list', { verbose: true, limit: 1 });
    expect(verbose.items[0]).toHaveProperty('maxmem');
  });

  it('pve_guest_status resolves node and type from the vmid', async () => {
    const d = await ok('pve_guest_status', { vmid: 200 });
    expect(d).toMatchObject({
      vmid: 200,
      node: 'pve2',
      type: 'lxc',
      name: 'cache01',
      status: 'running',
    });
    expect((await fails('pve_guest_status', { vmid: 999 })).code).toBe('not_found');
    // node + type override skips the lookup.
    const before = fake.requests.length;
    await ok('pve_guest_status', { vmid: 100, node: 'pve1', type: 'qemu' });
    expect(fake.requests.slice(before).map((r) => r.path)).toEqual([
      '/nodes/pve1/qemu/100/status/current',
    ]);
    expect((await fails('pve_guest_status', { vmid: 100, type: 'lxc' })).code).toBe(
      'invalid_argument',
    );
  });

  it('pve_guest_config redacts secrets and returns the digest', async () => {
    const d = await ok('pve_guest_config', { vmid: 100 });
    expect(d).toMatchObject({ vmid: 100, node: 'pve1', type: 'qemu', digest: fake.digest(100) });
    expect(d.config.cipassword).toBe('[redacted]');
    expect(d.redacted_keys).toEqual(['cipassword']);
    expect(JSON.stringify(d)).not.toContain('fakehash');
    expect(d.config).not.toHaveProperty('digest');
    expect(d.config.cores).toBe(2);
    const snap = await ok('pve_guest_config', { vmid: 100, snapshot: 'before_upgrade' });
    expect(snap.snapshot).toBe('before_upgrade');
  });

  it('pve_guest_agent_info returns OS and interfaces only for QEMU', async () => {
    const d = await ok('pve_guest_agent_info', { vmid: 100 });
    expect(d.os).toMatchObject({
      name: 'Debian GNU/Linux 13 (trixie)',
      kernel_release: '6.12.0-1-amd64',
    });
    expect(d.interfaces).toEqual([
      { name: 'ens18', mac: 'bc:24:11:00:64:01', addresses: ['192.0.2.100/24'] },
    ]);
    expect((await fails('pve_guest_agent_info', { vmid: 200 })).code).toBe('invalid_argument');
    expect((await fails('pve_guest_agent_info', { vmid: 101 })).code).toBe('failed_precondition');
  });

  it('pve_snapshot_list', async () => {
    const d = await ok('pve_snapshot_list', { vmid: 100 });
    expect(d).toMatchObject({
      vmid: 100,
      node: 'pve1',
      type: 'qemu',
      current_parent: 'before_upgrade',
      total: 1,
    });
    expect(d.items[0]).toMatchObject({
      name: 'before_upgrade',
      description: 'pre upgrade',
      created_at: expect.any(String),
    });
  });

  it('pve_storage_list (cluster view and node view)', async () => {
    const all = await ok('pve_storage_list');
    expect(all.total).toBe(6);
    const backup = await ok('pve_storage_list', { content: 'backup' });
    expect(new Set(backup.items.map((s: Data) => s.storage))).toEqual(
      new Set(['local', 'backup-nfs']),
    );
    const node = await ok('pve_storage_list', { node: 'pve1' });
    expect(node.items.find((s: Data) => s.storage === 'local-lvm')).toMatchObject({
      plugin: 'lvmthin',
      used_pct: 24,
      active: true,
    });
  });

  it('pve_storage_content', async () => {
    const d = await ok('pve_storage_content', { node: 'pve1', storage: 'backup-nfs', vmid: 100 });
    expect(d.items).toHaveLength(1);
    expect(d.items[0]).toMatchObject({
      vmid: 100,
      content: 'backup',
      storage: 'backup-nfs',
      size_bytes: 5 * 2 ** 30,
    });
    expect((await fails('pve_storage_content', { node: 'pve1', storage: 'nope' })).code).toBe(
      'not_found',
    );
  });

  it('pve_backup_list searches shared backup storages once, newest first', async () => {
    const d = await ok('pve_backup_list');
    expect(d.items.map((b: Data) => b.vmid)).toEqual([200, 100]);
    expect(d.storages_searched).toBe(3); // backup-nfs once + local on each node
    expect((await ok('pve_backup_list', { vmid: 200 })).items).toHaveLength(1);
  });

  it('pve_backup_job_list', async () => {
    const d = await ok('pve_backup_job_list');
    expect(d.items[0]).toMatchObject({
      id: 'backup-daily',
      enabled: true,
      vmids: [100, 200],
      storage: 'backup-nfs',
    });
  });

  it('pve_network_list and pve_firewall_rules', async () => {
    const net = await ok('pve_network_list', { node: 'pve1' });
    expect(net.items.map((i: Data) => i.iface)).toEqual(['eno1', 'vmbr0']);
    expect(net.items[1]).toMatchObject({ type: 'bridge', vlan_aware: true, bridge_ports: 'eno1' });
    expect((await ok('pve_network_list', { node: 'pve1', type: 'bridge' })).total).toBe(1);
    expect((await ok('pve_firewall_rules', { scope: 'cluster' })).items[0]).toMatchObject({
      direction: 'in',
      action: 'ACCEPT',
      dport: '22',
      enabled: true,
    });
    expect((await ok('pve_firewall_rules', { scope: 'node', node: 'pve1' })).items).toHaveLength(1);
    expect(await ok('pve_firewall_rules', { scope: 'guest', vmid: 200 })).toMatchObject({
      vmid: 200,
      node: 'pve2',
      type: 'lxc',
    });
    expect((await fails('pve_firewall_rules', { scope: 'guest' })).code).toBe('invalid_argument');
    expect((await fails('pve_firewall_rules', { scope: 'node' })).details.fields).toEqual({
      node: 'required',
    });
  });

  it('pve_guest_migrate_check normalises QEMU and LXC shapes', async () => {
    const vm = await ok('pve_guest_migrate_check', { vmid: 100, target: 'pve2' });
    expect(vm).toMatchObject({
      vmid: 100,
      node: 'pve1',
      running: true,
      allowed_nodes: ['pve2'],
      target_allowed: true,
    });
    expect(vm.local_disks[0]).toMatchObject({ volid: 'local-lvm:vm-100-disk-0' });
    const ct = await ok('pve_guest_migrate_check', { vmid: 200 });
    expect(ct).toMatchObject({ vmid: 200, node: 'pve2', type: 'lxc', allowed_nodes: ['pve1'] });
  });
});

describe('tasks', () => {
  it('pve_task_list, pve_task_status and pve_task_log', async () => {
    const started = await ok('pve_guest_start', { vmid: 201 });
    expect(started).toMatchObject({
      vmid: 201,
      status: 'stopped',
      ok: true,
      exitstatus: 'OK',
      task_type: 'vzstart',
    });
    const upid = started.upid as string;
    expect(upid).toMatch(/^UPID:pve2:/);
    expect(typeof started.duration_seconds).toBe('number');

    const cluster = await ok('pve_task_list', { vmid: 201 });
    expect(cluster.items[0]).toMatchObject({
      upid,
      node: 'pve2',
      task_type: 'vzstart',
      state: 'stopped',
      exitstatus: 'OK',
      user: FAKE_TOKEN_ID,
    });
    const node = await ok('pve_task_list', { node: 'pve2', task_type: 'vzstart' });
    expect(node).toMatchObject({ node: 'pve2', count: 1, total: 1 });
    expect((await fails('pve_task_list', { source: 'all' })).code).toBe('invalid_argument');

    const status = await ok('pve_task_status', { upid });
    expect(status).toMatchObject({
      status: 'stopped',
      ok: true,
      exitstatus: 'OK',
      upid,
      node: 'pve2',
    });
    const log = await ok('pve_task_log', { upid });
    expect(log.lines.at(-1)).toBe('TASK OK');
    expect(log.total_lines).toBe(log.lines.length);
    const window = await ok('pve_task_log', { upid, start: 0, limit: 1 });
    expect(window).toMatchObject({ first_line: 1, lines: [expect.stringContaining('starting')] });
  });

  it('pages a node task archive with an opaque cursor', async () => {
    for (let i = 0; i < 3; i++) await ok('pve_guest_reboot', { vmid: 200 });
    const first = await ok('pve_task_list', { node: 'pve2', limit: 2 });
    expect(first).toMatchObject({ count: 2, total: 3, next_cursor: expect.any(String) });
    const second = await ok('pve_task_list', { node: 'pve2', limit: 2, cursor: first.next_cursor });
    expect(second).toMatchObject({ count: 1, total: 3 });
    expect(second).not.toHaveProperty('next_cursor');
    expect(
      (await fails('pve_task_list', { node: 'pve1', limit: 2, cursor: first.next_cursor })).code,
    ).toBe('invalid_argument');
  });

  it('returns a running result with a next hint when the task outlasts wait_seconds', async () => {
    fake.taskDurationMs = 60_000;
    const r = await call('pve_snapshot_create', {
      vmid: 100,
      snapname: 'slow_one',
      wait_seconds: 1,
    });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({
      vmid: 100,
      status: 'running',
      node: 'pve1',
      upid: expect.stringMatching(/^UPID:pve1:/),
    });
    expect(r.data.next).toContain('pve_task_status');
    expect(r.ctx.progressEvents.length).toBeGreaterThan(0);
    const values = r.ctx.progressEvents.map((p) => p.progress);
    expect([...values].sort((a, b) => a - b)).toEqual(values);
    expect(r.ctx.progressEvents[0]).toMatchObject({ total: 1 });

    // While the snapshot task runs, the guest is locked.
    const locked = await fails('pve_guest_config_update', { vmid: 100, changes: { cores: 4 } });
    expect(locked).toMatchObject({ code: 'conflict', retryable: true });

    // pve_task_status long-polls until it is done.
    fake.tasks.get(r.data.upid)!.endsAt = Date.now() + 150;
    const done = await ok('pve_task_status', { upid: r.data.upid, wait_seconds: 5 });
    expect(done).toMatchObject({
      status: 'stopped',
      ok: true,
      duration_seconds: expect.any(Number),
    });
  });

  it('wait_seconds: 0 returns immediately', async () => {
    fake.taskDurationMs = 60_000;
    const d = await ok('pve_guest_reboot', { vmid: 200, wait_seconds: 0 });
    expect(d.status).toBe('running');
  });

  it('reports failed tasks with the log tail', async () => {
    fake.failTask({ type: 'vzdump', exitstatus: 'job errors' });
    const d = await fails('pve_backup_create', { vmid: 200, storage: 'backup-nfs' });
    expect(d).toMatchObject({ code: 'task_failed', retryable: false });
    expect(d.details).toMatchObject({
      vmid: 200,
      status: 'stopped',
      ok: false,
      exitstatus: 'job errors',
    });
    expect(d.details.log_tail.at(-1)).toBe('TASK ERROR: job errors');
  });

  it('honours the abort signal while waiting', async () => {
    fake.taskDurationMs = 60_000;
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const r = await call(
      'pve_guest_reboot',
      { vmid: 200, wait_seconds: 30 },
      { signal: ac.signal },
    );
    expect(r.isError).toBe(true);
    expect(r.data.code).toBe('cancelled');
  });
});

describe('write tools', () => {
  it('start / shutdown / reboot', async () => {
    expect(await ok('pve_guest_start', { vmid: 100 })).toMatchObject({ changed: false });
    const down = await ok('pve_guest_shutdown', { vmid: 200, timeout_seconds: 30 });
    expect(down).toMatchObject({ status: 'stopped', ok: true, task_type: 'vzshutdown' });
    expect(fake.requests.find((r) => r.path.endsWith('/status/shutdown'))?.params).toEqual({
      timeout: '30',
    });
    expect(fake.guest(200)!.status).toBe('stopped');
    expect(await ok('pve_guest_shutdown', { vmid: 200 })).toMatchObject({ changed: false });
    expect(await ok('pve_guest_start', { vmid: 200 })).toMatchObject({ ok: true });
    expect(fake.guest(200)!.status).toBe('running');
    expect(await ok('pve_guest_reboot', { vmid: 100 })).toMatchObject({
      ok: true,
      task_type: 'qmreboot',
    });
  });

  it('maps an upstream lock to conflict', async () => {
    fake.injectError({
      method: 'POST',
      path: /status\/start$/,
      status: 500,
      message: 'VM 201 is locked (backup)',
    });
    expect(await fails('pve_guest_start', { vmid: 201 })).toMatchObject({
      code: 'conflict',
      retryable: true,
    });
  });

  it('maps 403 to permission_denied with the missing privilege', async () => {
    fake.tokens[FAKE_TOKEN_ID]!.permissions = { '/vms': { 'VM.Audit': 1 } };
    const d = await fails('pve_guest_start', { vmid: 201 });
    expect(d).toMatchObject({
      code: 'permission_denied',
      details: { path: '/vms/201', privilege: 'VM.PowerMgmt' },
    });
  });

  it('maps 401 to unauthenticated', async () => {
    fake.tokens[FAKE_TOKEN_ID]!.secret = 'rotated';
    const d = await fails('pve_guest_list');
    expect(d).toMatchObject({ code: 'unauthenticated', retryable: false });
  });

  it('maps 596 to unavailable', async () => {
    fake.injectError({ path: /status\/current$/, status: 596, message: 'Broken pipe' });
    expect(await fails('pve_guest_status', { vmid: 200 })).toMatchObject({
      code: 'unavailable',
      retryable: true,
    });
  });

  it('tells the gateway which failures came from the upstream, with its HTTP status', async () => {
    fake.injectError({ path: /status\/current$/, status: 596, message: 'Broken pipe' });
    const unavailable = await call('pve_guest_status', { vmid: 200 });
    expect(unavailable.result.failure).toEqual({ code: 'unavailable', upstreamStatus: 596 });
    // The status is for the audit log, not part of what the model reads.
    expect(unavailable.data).not.toHaveProperty('upstreamStatus');

    fake.tokens[FAKE_TOKEN_ID]!.permissions = { '/vms': { 'VM.Audit': 1 } };
    const denied = await call('pve_guest_start', { vmid: 201 });
    expect(denied.result.failure).toEqual({ code: 'permission_denied', upstreamStatus: 403 });
  });

  it('reports TLS and connection failures as such, without an HTTP status', async () => {
    const untrusted = createFakeClient(fake, { tls: fake.tls('system') });
    try {
      const tool = proxmoxConnector.tools.find((t) => t.name === 'pve_node_list')!;
      const result = await tool.handler({}, createTestToolContext(untrusted));
      expect(result.failure).toEqual({ code: 'tls_error' });
    } finally {
      await untrusted.close();
    }

    const closed = await startFakePve();
    const url = closed.url;
    await closed.close();
    const unreachable = createFakeClient(fake, { baseUrl: url });
    try {
      const tool = proxmoxConnector.tools.find((t) => t.name === 'pve_node_list')!;
      const result = await tool.handler({}, createTestToolContext(unreachable));
      expect(result.failure).toEqual({ code: 'unavailable' });
    } finally {
      await unreachable.close();
    }
  });

  it('pve_snapshot_create (vmstate only for QEMU)', async () => {
    const d = await ok('pve_snapshot_create', {
      vmid: 100,
      snapname: 'pre_change',
      description: 'x',
      vmstate: true,
    });
    expect(d).toMatchObject({ snapname: 'pre_change', ok: true });
    expect(fake.guest(100)!.snapshots.map((s) => s.name)).toEqual(['before_upgrade', 'pre_change']);
    expect(
      (await fails('pve_snapshot_create', { vmid: 200, snapname: 'x1', vmstate: true })).code,
    ).toBe('invalid_argument');
    expect((await fails('pve_snapshot_create', { vmid: 100, snapname: 'pre_change' })).code).toBe(
      'conflict',
    );
    expect(() =>
      proxmoxConnector.tools
        .find((t) => t.name === 'pve_snapshot_create')!
        .input.parse({ vmid: 100, snapname: '../x' }),
    ).toThrow();
  });

  it('pve_backup_create backs up exactly one guest', async () => {
    const d = await ok('pve_backup_create', {
      vmid: 100,
      storage: 'backup-nfs',
      mode: 'snapshot',
      compress: 'zstd',
      notes_template: '{{guestname}}',
      protected: true,
    });
    expect(d).toMatchObject({
      vmid: 100,
      node: 'pve1',
      storage: 'backup-nfs',
      ok: true,
      task_type: 'vzdump',
    });
    const req = fake.requests.find((r) => r.path === '/nodes/pve1/vzdump')!;
    expect(req.params).toEqual({
      vmid: '100',
      storage: 'backup-nfs',
      mode: 'snapshot',
      compress: 'zstd',
      'notes-template': '{{guestname}}',
      protected: '1',
    });
    expect((await ok('pve_backup_list', { vmid: 100 })).total).toBe(2);
    const input = proxmoxConnector.tools.find((t) => t.name === 'pve_backup_create')!.input;
    expect(input.safeParse({ vmid: 100, all: true }).data).not.toHaveProperty('all');
  });

  it('pve_guest_clone takes the next free id, supports dry_run and checks a given id', async () => {
    const dry = await ok('pve_guest_clone', { vmid: 102, name: 'web02', dry_run: true });
    expect(dry).toMatchObject({
      dry_run: true,
      vmid: 102,
      newid: 103,
      name: 'web02',
      target_node: 'pve2',
    });
    expect(fake.guests.has(103)).toBe(false);
    const d = await ok('pve_guest_clone', { vmid: 102, name: 'web02', full: true });
    expect(d).toMatchObject({ newid: 103, ok: true, task_type: 'qmclone' });
    expect(fake.guest(103)).toMatchObject({
      node: 'pve2',
      status: 'stopped',
      config: expect.objectContaining({ name: 'web02' }),
    });
    const ct = await ok('pve_guest_clone', { vmid: 200, newid: 300, name: 'cache02' });
    expect(ct.newid).toBe(300);
    expect(fake.guest(300)!.config.hostname).toBe('cache02');
    expect(await fails('pve_guest_clone', { vmid: 200, newid: 100 })).toMatchObject({
      code: 'conflict',
      details: { fields: { newid: 'already in use' } },
    });
  });

  it('pve_guest_clone needs Datastore.AllocateSpace on the storage and SDN.Use on the bridge', async () => {
    const vmPrivs = { 'VM.Audit': 1, 'VM.Clone': 1, 'VM.Allocate': 1 };
    fake.tokens[FAKE_TOKEN_ID]!.permissions = { '/vms': vmPrivs };
    expect(await fails('pve_guest_clone', { vmid: 102, name: 'web02' })).toMatchObject({
      code: 'permission_denied',
    });
    fake.tokens[FAKE_TOKEN_ID]!.permissions = {
      '/vms': vmPrivs,
      '/storage': { 'Datastore.AllocateSpace': 1 },
    };
    expect(await fails('pve_guest_clone', { vmid: 102, name: 'web02' })).toMatchObject({
      code: 'permission_denied',
    });
    fake.tokens[FAKE_TOKEN_ID]!.permissions = {
      '/vms': vmPrivs,
      '/storage': { 'Datastore.AllocateSpace': 1 },
      '/sdn/zones/localnetwork/vmbr0': { 'SDN.Use': 0 },
    };
    expect(await ok('pve_guest_clone', { vmid: 102, name: 'web02' })).toMatchObject({ ok: true });
  });

  it('pve_guest_create creates a VM (KVM) with disk, network and installation image', async () => {
    const args = {
      type: 'qemu',
      node: 'pve1',
      name: 'build01',
      storage: 'local-lvm',
      disk_gb: 40,
      cores: 4,
      memory_mb: 8192,
      vlan: 20,
      iso: 'local:iso/debian-13.iso',
      tags: ['ci', 'linux'],
    };
    const dry = await ok('pve_guest_create', { ...args, dry_run: true });
    expect(dry).toMatchObject({
      dry_run: true,
      vmid: 103,
      vmid_source: 'next free id',
      type: 'qemu',
      node: 'pve1',
      disk_gb: 40,
      bridge: 'vmbr0',
      firmware: 'seabios',
      start: false,
    });
    expect(fake.guests.has(103)).toBe(false);

    const d = await ok('pve_guest_create', args);
    expect(d).toMatchObject({ vmid: 103, type: 'qemu', ok: true, task_type: 'qmcreate' });
    expect(fake.guest(103)).toMatchObject({
      type: 'qemu',
      node: 'pve1',
      status: 'stopped',
      config: {
        name: 'build01',
        cores: 4,
        memory: 8192,
        ostype: 'l26',
        cpu: 'x86-64-v2-AES',
        scsihw: 'virtio-scsi-single',
        scsi0: 'local-lvm:vm-103-disk-0,iothread=1,size=40G',
        ide2: 'local:iso/debian-13.iso,media=cdrom',
        net0: 'virtio,bridge=vmbr0,tag=20',
        boot: 'order=scsi0;ide2;net0',
        tags: 'ci;linux',
      },
    });
    // The new guest is a normal guest for every other tool.
    expect(await ok('pve_guest_status', { vmid: 103 })).toMatchObject({ type: 'qemu' });
    expect(await ok('pve_guest_start', { vmid: 103 })).toMatchObject({ ok: true });
  });

  it('pve_guest_create: UEFI VM with a given id, started after creation', async () => {
    const d = await ok('pve_guest_create', {
      type: 'qemu',
      node: 'pve2',
      vmid: 500,
      name: 'uefi01',
      storage: 'local-lvm',
      bios: 'ovmf',
      cpu_type: 'host',
      guest_agent: true,
      start: true,
    });
    expect(d).toMatchObject({ vmid: 500, vmid_source: 'given (verified free)', ok: true });
    expect(d.hints[0]).toMatch(/No iso given/);
    expect(fake.guest(500)).toMatchObject({
      node: 'pve2',
      status: 'running',
      config: {
        bios: 'ovmf',
        efidisk0: 'local-lvm:vm-500-disk-1,efitype=4m,pre-enrolled-keys=1,size=4M',
        scsi0: 'local-lvm:vm-500-disk-0,iothread=1,size=32G',
        cpu: 'host',
        agent: '1',
        boot: 'order=scsi0;net0',
      },
    });
  });

  it('pve_guest_create creates an unprivileged container (LXC) from a template', async () => {
    const key =
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGJhZGtleWJhZGtleWJhZGtleWJhZGtleWJhZGtleWJh ops@example';
    const d = await ok('pve_guest_create', {
      type: 'lxc',
      node: 'pve1',
      name: 'cache02',
      storage: 'local-lvm',
      template: 'local:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst',
      ip: '10.0.20.15/24',
      gateway: '10.0.20.1',
      nesting: true,
      ssh_public_keys: [key],
    });
    expect(d).toMatchObject({
      vmid: 103,
      type: 'lxc',
      unprivileged: true,
      ssh_public_keys: 1,
      ok: true,
      task_type: 'vzcreate',
    });
    expect(d.hints).toBeUndefined();
    expect(fake.guest(103)).toMatchObject({
      type: 'lxc',
      status: 'stopped',
      config: {
        hostname: 'cache02',
        cores: 1,
        memory: 512,
        swap: 512,
        rootfs: 'local-lvm:subvol-103-disk-0,size=8G',
        net0: 'name=eth0,bridge=vmbr0,ip=10.0.20.15/24,gw=10.0.20.1',
        unprivileged: 1,
        features: 'nesting=1',
        ostype: 'debian',
      },
    });
    const sent = fake.requests.find((r) => r.method === 'POST' && r.path === '/nodes/pve1/lxc');
    expect(sent?.params).toMatchObject({ unprivileged: '1', 'ssh-public-keys': key });
    expect(sent?.params).not.toHaveProperty('password');
    expect(await ok('pve_guest_config', { vmid: 103 })).toMatchObject({ type: 'lxc' });
  });

  it('pve_guest_create refuses arguments of the other guest type and unsafe values', async () => {
    const vm = { type: 'qemu', node: 'pve1', name: 'x1', storage: 'local-lvm' };
    const ct = { type: 'lxc', node: 'pve1', name: 'x1', storage: 'local-lvm' };
    const template = 'local:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst';
    expect(await fails('pve_guest_create', { ...vm, template })).toMatchObject({
      code: 'invalid_argument',
      details: { fields: { template: expect.stringContaining('containers') } },
    });
    expect(
      await fails('pve_guest_create', { ...ct, template, iso: 'local:iso/debian-13.iso' }),
    ).toMatchObject({ code: 'invalid_argument' });
    expect(await fails('pve_guest_create', ct)).toMatchObject({
      code: 'invalid_argument',
      details: { fields: { template: 'required for type lxc' } },
    });
    expect(await fails('pve_guest_create', { ...ct, template, gateway: '10.0.0.1' })).toMatchObject(
      { code: 'invalid_argument' },
    );
    expect(await fails('pve_guest_create', { ...vm, vmid: 100 })).toMatchObject({
      code: 'conflict',
      details: { fields: { vmid: 'already in use' } },
    });
    expect(fake.requests.some((r) => r.method === 'POST')).toBe(false);

    // Nothing that could smuggle an extra option into a Proxmox option string is accepted.
    const input = proxmoxConnector.tools.find((t) => t.name === 'pve_guest_create')!.input;
    const bad: Record<string, unknown>[] = [
      { ...vm, iso: 'local:iso/a.iso,media=disk' },
      { ...vm, iso: '/etc/shadow' },
      { ...vm, bridge: 'vmbr0,firewall=0' },
      { ...vm, storage: 'local-lvm:1,backup=0' },
      { ...vm, cpu_type: 'host,flags=+aes' },
      { ...ct, template: 'local:vztmpl/../../etc/passwd.tar.gz' },
      { ...ct, template, ip: 'dhcp,gw=10.0.0.1' },
      { ...ct, template, ssh_public_keys: ['ssh-ed25519 AAAA\nmp0: /etc,mp=/host'] },
      { ...ct, template, name: 'bad name' },
    ];
    for (const args of bad) expect(input.safeParse(args).success, JSON.stringify(args)).toBe(false);
    // Unknown keys (raw Proxmox options) are dropped, never passed on.
    const parsed = input.parse({ ...ct, template, unprivileged: false, mp0: '/etc,mp=/host' });
    expect(parsed).not.toHaveProperty('unprivileged');
    expect(parsed).not.toHaveProperty('mp0');
  });

  it('pve_guest_create reports missing media, unsuitable storage and missing privileges', async () => {
    const vm = { type: 'qemu', node: 'pve1', name: 'x1', storage: 'local-lvm' };
    expect(
      (await fails('pve_guest_create', { ...vm, iso: 'local:iso/missing.iso' })).message,
    ).toMatch(/does not exist/);
    expect((await fails('pve_guest_create', { ...vm, storage: 'backup-nfs' })).message).toMatch(
      /does not support/,
    );
    expect(fake.guests.has(103)).toBe(false);

    const vmPrivs = {
      'VM.Allocate': 1,
      'VM.Config.Disk': 1,
      'VM.Config.CPU': 1,
      'VM.Config.Memory': 1,
      'VM.Config.Network': 1,
      'VM.Config.Options': 1,
      'VM.Config.HWType': 1,
    };
    const rest = {
      '/storage': { 'Datastore.AllocateSpace': 1 },
      '/sdn/zones/localnetwork/vmbr0': { 'SDN.Use': 0 },
    };
    fake.tokens[FAKE_TOKEN_ID]!.permissions = { '/vms': vmPrivs };
    expect(await fails('pve_guest_create', vm)).toMatchObject({ code: 'permission_denied' });
    fake.tokens[FAKE_TOKEN_ID]!.permissions = { '/vms': { 'VM.Allocate': 1 }, ...rest };
    expect(await fails('pve_guest_create', vm)).toMatchObject({ code: 'permission_denied' });
    fake.tokens[FAKE_TOKEN_ID]!.permissions = { '/vms': vmPrivs, ...rest };
    expect(
      await fails('pve_guest_create', { ...vm, iso: 'local:iso/debian-13.iso' }),
    ).toMatchObject({ code: 'permission_denied' });
    expect(await ok('pve_guest_create', vm)).toMatchObject({ ok: true, vmid: 103 });
  });

  it('pve_guest_migrate with dry_run and real move', async () => {
    const dry = await ok('pve_guest_migrate', { vmid: 100, target: 'pve2', dry_run: true });
    expect(dry).toMatchObject({ dry_run: true, target_allowed: true, running: true });
    expect(fake.guest(100)!.node).toBe('pve1');
    expect((await fails('pve_guest_migrate', { vmid: 100, target: 'pve1' })).code).toBe(
      'invalid_argument',
    );
    expect(
      (await fails('pve_guest_migrate', { vmid: 100, target: 'pve2', restart: true })).code,
    ).toBe('invalid_argument');
    expect((await fails('pve_guest_migrate', { vmid: 100, target: 'pve2' })).code).toBe(
      'upstream_error',
    );
    const d = await ok('pve_guest_migrate', {
      vmid: 100,
      target: 'pve2',
      online: true,
      with_local_disks: true,
    });
    expect(d).toMatchObject({
      vmid: 100,
      node: 'pve1',
      target: 'pve2',
      ok: true,
      task_type: 'qmigrate',
    });
    expect(fake.guest(100)!.node).toBe('pve2');
    const ct = await ok('pve_guest_migrate', { vmid: 200, target: 'pve1', restart: true });
    expect(ct).toMatchObject({ ok: true, task_type: 'vzmigrate' });
    expect(
      fake.requests.find((r) => r.method === 'POST' && r.path === '/nodes/pve2/lxc/200/migrate')
        ?.params,
    ).toEqual({ target: 'pve1', restart: '1' });
  });

  it('pve_guest_config_update: allow-list, diff, dry_run and digest', async () => {
    const before = fake.digest(100);
    const dry = await ok('pve_guest_config_update', {
      vmid: 100,
      changes: { cores: 4, memory: 8192, tags: ['prod', 'web', 'eu'] },
      dry_run: true,
    });
    expect(dry.diff).toEqual({
      cores: { from: 2, to: 4 },
      memory: { from: 4096, to: 8192 },
      tags: { from: 'prod;web', to: 'prod;web;eu' },
    });
    expect(fake.digest(100)).toBe(before);

    const d = await ok('pve_guest_config_update', {
      vmid: 100,
      changes: { cores: 4, onboot: true },
      delete: ['description'],
      digest: before,
    });
    expect(d).toMatchObject({
      changed: true,
      digest_before: before,
      diff: { cores: { from: 2, to: 4 }, description: { from: 'Public web server', to: null } },
    });
    expect(d.diff).not.toHaveProperty('onboot'); // already 1
    expect(d.digest_after).not.toBe(before);
    const put = fake.requests.find((r) => r.method === 'PUT')!;
    expect(put.params).toEqual({ cores: '4', delete: 'description', digest: before });

    // Stale digest → conflict before anything is sent.
    expect(
      await fails('pve_guest_config_update', { vmid: 100, changes: { cores: 8 }, digest: before }),
    ).toMatchObject({ code: 'conflict' });
    // LXC: name maps to hostname, balloon is refused.
    await ok('pve_guest_config_update', { vmid: 200, changes: { name: 'cache-renamed' } });
    expect(fake.guest(200)!.config.hostname).toBe('cache-renamed');
    expect(
      (await fails('pve_guest_config_update', { vmid: 200, changes: { balloon: 512 } })).code,
    ).toBe('invalid_argument');
    // Nothing to change.
    expect(await ok('pve_guest_config_update', { vmid: 100, changes: { cores: 4 } })).toMatchObject(
      { changed: false },
    );

    const input = proxmoxConnector.tools.find((t) => t.name === 'pve_guest_config_update')!.input;
    for (const bad of [
      { args: '-x' },
      { hookscript: 'local:snippets/x' },
      { hostpci0: '01:00' },
      { 'lxc.mount': 'x' },
      { cipassword: 'x' },
      { protection: 0 },
    ]) {
      expect(input.safeParse({ vmid: 100, changes: bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('destructive tools: two-step confirmation', () => {
  it('pve_guest_stop previews, then stops with a valid token', async () => {
    const { preview, result } = await confirmed('pve_guest_stop', { vmid: 200 });
    expect(preview.preview).toMatchObject({
      vmid: 200,
      node: 'pve2',
      type: 'lxc',
      name: 'cache01',
      status: 'running',
    });
    expect(preview.expires_at).toEqual(expect.any(String));
    expect(fake.requests.some((r) => r.path.endsWith('/status/stop'))).toBe(true);
    expect(result).toMatchObject({ vmid: 200, ok: true, task_type: 'vzstop' });
    expect(fake.guest(200)!.status).toBe('stopped');
  });

  it('the preview changes nothing', async () => {
    const before = fake.requests.length;
    await ok('pve_guest_stop', { vmid: 100 });
    expect(fake.requests.slice(before).every((r) => r.method === 'GET')).toBe(true);
    expect(fake.guest(100)!.status).toBe('running');
  });

  it('rejects tokens for other arguments, principals or instances, reused and invalid tokens', async () => {
    const preview = await ok('pve_guest_stop', { vmid: 100 });
    const token = preview.confirmation_token as string;
    expect(
      (await call('pve_guest_stop', { vmid: 200, confirmation_token: token })).data,
    ).toMatchObject({ code: 'confirmation_invalid', details: { reason: 'mismatch' } });
    expect(
      (
        await call(
          'pve_guest_stop',
          { vmid: 100, confirmation_token: token },
          { principal: { id: 'someone-else', label: 'x' } },
        )
      ).data.code,
    ).toBe('confirmation_invalid');
    expect(
      (
        await call(
          'pve_guest_stop',
          { vmid: 100, confirmation_token: token },
          { instance: { id: 'other', slug: 'other' } },
        )
      ).data.code,
    ).toBe('confirmation_invalid');
    expect(
      (await call('pve_guest_stop', { vmid: 100, confirmation_token: 'garbage' })).data.details
        .reason,
    ).toBe('malformed');
    expect(fake.guest(100)!.status).toBe('running');
    // wait_seconds is not bound; the token works once.
    expect(
      (await call('pve_guest_stop', { vmid: 100, confirmation_token: token, wait_seconds: 5 }))
        .data,
    ).toMatchObject({ ok: true });
    await ok('pve_guest_start', { vmid: 100 });
    expect(
      (await call('pve_guest_stop', { vmid: 100, confirmation_token: token })).data.details.reason,
    ).toBe('used');
  });

  it('invalidates the token when the guest config changes after the preview', async () => {
    const preview = await ok('pve_guest_stop', { vmid: 100 });
    await ok('pve_guest_config_update', { vmid: 100, changes: { cores: 6 } });
    const r = await call('pve_guest_stop', {
      vmid: 100,
      confirmation_token: preview.confirmation_token,
    });
    expect(r.data).toMatchObject({
      code: 'confirmation_invalid',
      retryable: true,
      details: { reason: 'mismatch' },
    });
    expect(fake.guest(100)!.status).toBe('running');
  });

  it('refuses protected guests', async () => {
    await ok('pve_guest_start', { vmid: 101 });
    const d = await fails('pve_guest_stop', { vmid: 101 });
    expect(d).toMatchObject({ code: 'failed_precondition' });
    expect(d.message).toMatch(/protection/);
    expect((await fails('pve_guest_delete', { vmid: 101, expected_name: 'db01' })).code).toBe(
      'failed_precondition',
    );
  });

  it('pve_snapshot_rollback', async () => {
    await ok('pve_snapshot_create', { vmid: 200, snapname: 'one' });
    await ok('pve_snapshot_create', { vmid: 200, snapname: 'two' });
    expect((await fails('pve_snapshot_rollback', { vmid: 200, snapname: 'nope' })).code).toBe(
      'not_found',
    );
    const { preview, result } = await confirmed('pve_snapshot_rollback', {
      vmid: 200,
      snapname: 'one',
      start_after: true,
    });
    expect(preview.preview).toMatchObject({ snapshot: { name: 'one' }, start_after: true });
    expect(result).toMatchObject({ snapname: 'one', ok: true, task_type: 'vzrollback' });
    expect(fake.requests.find((r) => r.path.endsWith('/rollback'))!.params).toEqual({ start: '1' });
    expect(fake.guest(200)!.parent).toBe('one');
  });

  it('pve_snapshot_delete', async () => {
    const { preview, result } = await confirmed('pve_snapshot_delete', {
      vmid: 100,
      snapname: 'before_upgrade',
    });
    expect(preview.preview.snapshot.name).toBe('before_upgrade');
    expect(result).toMatchObject({ ok: true, task_type: 'qmdelsnapshot' });
    expect(fake.guest(100)!.snapshots).toEqual([]);
    expect(fake.requests.find((r) => r.method === 'DELETE')!.params).toEqual({});
  });

  it('pve_guest_delete requires the expected name and a stopped guest', async () => {
    expect((await fails('pve_guest_delete', { vmid: 201, expected_name: 'wrong' })).code).toBe(
      'invalid_argument',
    );
    expect((await fails('pve_guest_delete', { vmid: 200, expected_name: 'cache01' })).code).toBe(
      'failed_precondition',
    );
    const { preview, result } = await confirmed('pve_guest_delete', {
      vmid: 201,
      expected_name: 'scratch',
      purge: true,
    });
    expect(preview.preview).toMatchObject({
      vmid: 201,
      name: 'scratch',
      status: 'stopped',
      volumes_destroyed: [{ key: 'rootfs', volume: 'local-lvm:subvol-201-disk-0', size: '8G' }],
    });
    expect(result).toMatchObject({ ok: true, task_type: 'vzdestroy' });
    expect(fake.guest(201)).toBeUndefined();
    expect(fake.requests.find((r) => r.method === 'DELETE')!.params).toEqual({ purge: '1' });
  });

  it('never sends skiplock or force', () => {
    expect(fake.requests.every((r) => !('skiplock' in r.params) && !('force' in r.params))).toBe(
      true,
    );
  });
});

describe('output shaping', () => {
  it('paginates with limit and an opaque cursor', async () => {
    const first = await ok('pve_guest_list', { limit: 3 });
    expect(first).toMatchObject({ count: 3, total: 4, next_cursor: expect.any(String) });
    const second = await ok('pve_guest_list', { limit: 3, cursor: first.next_cursor });
    expect(second.items.map((g: Data) => g.vmid)).toEqual([201]);
    // Cursor bound to the filters.
    expect(
      (await fails('pve_guest_list', { limit: 3, cursor: first.next_cursor, type: 'qemu' })).code,
    ).toBe('invalid_argument');
    expect((await fails('pve_guest_list', { cursor: 'bm9wZQ' })).code).toBe('invalid_argument');
    const input = proxmoxConnector.tools.find((t) => t.name === 'pve_guest_list')!.input;
    expect(input.safeParse({ limit: 201 }).success).toBe(false);
  });

  it('keeps large results within the budget and marks them truncated', async () => {
    for (let vmid = 1000; vmid < 1400; vmid++) {
      fake.guests.set(vmid, {
        vmid,
        type: 'qemu',
        node: 'pve1',
        status: 'stopped',
        snapshots: [],
        config: { name: `bulk-${vmid}-${'x'.repeat(40)}`, cores: 1, memory: 512, tags: 'a;b;c;d' },
      });
    }
    const d = await ok('pve_guest_list', { limit: 200, verbose: true });
    expect(d.truncated).toBe(true);
    expect(d.count).toBeLessThan(200);
    expect(d.next_cursor).toEqual(expect.any(String));
    const next = await ok('pve_guest_list', { limit: 200, verbose: true, cursor: d.next_cursor });
    expect(next.items[0].vmid).toBe(d.items.at(-1).vmid + 1);
  });

  it('shortens long descriptions unless verbose', async () => {
    fake.guest(100)!.config.description = 'y'.repeat(5_000);
    expect((await ok('pve_guest_config', { vmid: 100 })).config.description.length).toBeLessThan(
      1_100,
    );
    expect(
      (await ok('pve_guest_config', { vmid: 100, verbose: true })).config.description.length,
    ).toBe(5_000);
  });
});
