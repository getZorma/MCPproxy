import { z } from 'zod';
import { PveError } from '../errors.ts';
import { nodeSchema, snapnameSchema } from '../ids.ts';
import { guestArgs, guestTypeSchema, pveTool, resolveGuest } from '../kit.ts';
import type { ClusterResource } from '../kit.ts';
import {
  bool,
  compact,
  iso,
  pageArgs,
  paginate,
  pct,
  redactConfig,
  tags,
  verboseArg,
} from '../shape.ts';

function projectGuest(r: ClusterResource): Record<string, unknown> {
  return compact({
    vmid: r.vmid,
    name: r.name,
    node: r.node,
    type: r.type,
    status: r.status,
    template: bool(r.template) || undefined,
    cpu_pct: pct(r.cpu),
    cpus: r.maxcpu as number | undefined,
    mem_bytes: r.mem as number | undefined,
    maxmem_bytes: r.maxmem as number | undefined,
    uptime_s: r.uptime as number | undefined,
    tags: tags(r.tags),
    lock: r.lock || undefined,
    hastate: r.hastate as string | undefined,
    pool: r.pool as string | undefined,
  });
}

export const guestList = pveTool({
  name: 'pve_guest_list',
  title: 'List VMs and containers',
  description:
    "Lists QEMU VMs and LXC containers across the cluster with vmid, name, node, type, status, CPU/memory usage, tags, lock and HA state, sorted by vmid. Filter by node, type, status, tag or name substring; templates are excluded unless include_templates is true. Use it to find a guest's vmid before calling other pve_guest_* tools. Only guests the token can audit (VM.Audit) are visible.",
  risk: 'read',
  input: z.object({
    node: nodeSchema.optional().describe('Only guests on this node.'),
    type: guestTypeSchema.optional().describe('qemu (VMs) or lxc (containers).'),
    status: z
      .enum(['running', 'stopped', 'paused'])
      .optional()
      .describe('Only guests in this state.'),
    tag: z.string().max(64).optional().describe('Only guests carrying this tag.'),
    name_contains: z
      .string()
      .max(64)
      .optional()
      .describe('Case-insensitive substring of the guest name.'),
    include_templates: z.boolean().optional().describe('Include templates (default false).'),
    verbose: verboseArg,
    ...pageArgs,
  }),
  async run(args, ctx) {
    const all = await ctx.client.call<ClusterResource[]>('clusterResources', {
      params: { type: 'vm' },
      signal: ctx.signal,
    });
    const needle = args.name_contains?.toLowerCase();
    const guests = all
      .filter((r) => r.type === 'qemu' || r.type === 'lxc')
      .filter((r) => !args.node || r.node === args.node)
      .filter((r) => !args.type || r.type === args.type)
      .filter((r) => !args.status || r.status === args.status)
      .filter((r) => !args.tag || (tags(r.tags) ?? []).includes(args.tag))
      .filter((r) => !needle || (r.name ?? '').toLowerCase().includes(needle))
      .filter((r) => args.include_templates || !bool(r.template))
      .sort((a, b) => (a.vmid ?? 0) - (b.vmid ?? 0));
    return paginate(args.verbose ? guests : guests.map(projectGuest), args);
  },
});

interface GuestStatus {
  status?: string;
  qmpstatus?: string;
  name?: string;
  cpu?: number;
  cpus?: number;
  mem?: number;
  maxmem?: number;
  disk?: number;
  maxdisk?: number;
  netin?: number;
  netout?: number;
  diskread?: number;
  diskwrite?: number;
  uptime?: number;
  pid?: number;
  ha?: { managed?: number; state?: string };
  lock?: string;
  tags?: string;
  agent?: number;
  'running-qemu'?: string;
  'running-machine'?: string;
  template?: number;
  [key: string]: unknown;
}

export const guestStatus = pveTool({
  name: 'pve_guest_status',
  title: 'Guest status',
  description:
    'Shows the live state of one VM or container: running/stopped (and the QEMU state such as paused), uptime, CPU usage in percent, memory and disk use in bytes, network and disk I/O counters, HA state and lock. Use it before and after power actions to check the result.',
  risk: 'read',
  input: z.object({ ...guestArgs, verbose: verboseArg }),
  async run(args, ctx) {
    const g = await resolveGuest(ctx.client, args, ctx.signal);
    const s = await ctx.client.call<GuestStatus>('guestStatus', {
      type: g.type,
      path: { node: g.node, vmid: g.vmid },
      signal: ctx.signal,
    });
    const id = { vmid: g.vmid, node: g.node, type: g.type };
    if (args.verbose) return { ...id, ...s };
    return compact({
      ...id,
      name: s.name ?? g.name,
      status: s.status,
      qmp_status: s.qmpstatus && s.qmpstatus !== s.status ? s.qmpstatus : undefined,
      uptime_s: s.uptime,
      cpu_pct: pct(s.cpu),
      cpus: s.cpus,
      mem_bytes: s.mem,
      maxmem_bytes: s.maxmem,
      disk_bytes: s.disk || undefined,
      maxdisk_bytes: s.maxdisk,
      netin_bytes: s.netin,
      netout_bytes: s.netout,
      diskread_bytes: s.diskread,
      diskwrite_bytes: s.diskwrite,
      ha_state: s.ha?.managed ? s.ha.state : undefined,
      lock: s.lock || undefined,
      tags: tags(s.tags),
      template: bool(s.template) || undefined,
      agent_enabled: s.agent === undefined ? undefined : bool(s.agent),
      qemu_version: s['running-qemu'],
    });
  },
});

const DESCRIPTION_LIMIT = 1000;

export const guestConfig = pveTool({
  name: 'pve_guest_config',
  title: 'Guest configuration',
  description:
    "Returns the configuration of one VM or container (cores, memory, disks, NICs, boot order, options …) with pending changes applied, plus its `digest`. Passwords and secret-looking keys (cipassword, …) are redacted. Pass `snapshot` to read a snapshot's config or `current: true` to ignore pending changes. Use the digest with pve_guest_config_update.",
  risk: 'read',
  input: z.object({
    ...guestArgs,
    current: z.boolean().optional().describe('Return the active values instead of pending ones.'),
    snapshot: snapnameSchema.optional().describe('Read the configuration stored in this snapshot.'),
    verbose: verboseArg,
  }),
  async run(args, ctx) {
    const g = await resolveGuest(ctx.client, args, ctx.signal);
    const config = await ctx.client.call<Record<string, unknown>>('guestConfig', {
      type: g.type,
      path: { node: g.node, vmid: g.vmid },
      params: { current: args.current, snapshot: args.snapshot },
      signal: ctx.signal,
    });
    const { digest, ...rest } = config;
    const { config: safe, redacted } = redactConfig(rest);
    if (
      !args.verbose &&
      typeof safe.description === 'string' &&
      safe.description.length > DESCRIPTION_LIMIT
    ) {
      safe.description = `${safe.description.slice(0, DESCRIPTION_LIMIT)}… (shortened; verbose: true for all)`;
    }
    const sorted = Object.fromEntries(
      Object.entries(safe).sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true })),
    );
    return compact({
      vmid: g.vmid,
      node: g.node,
      type: g.type,
      snapshot: args.snapshot,
      digest: typeof digest === 'string' ? digest : undefined,
      redacted_keys: redacted.length ? redacted : undefined,
      config: sorted,
    });
  },
});

interface AgentInterface {
  name?: string;
  'hardware-address'?: string;
  'ip-addresses'?: { 'ip-address'?: string; prefix?: number; 'ip-address-type'?: string }[];
}

export const guestAgentInfo = pveTool({
  name: 'pve_guest_agent_info',
  title: 'Guest agent: OS and network',
  description:
    "Asks the QEMU guest agent inside a running VM for its operating system (name, version, kernel) and network interfaces with MAC and IP addresses. Use it to find a VM's IP address. Only for QEMU VMs with the guest agent installed and enabled; nothing else from the agent is exposed. Needs VM.GuestAgent.Audit (PVE 9) or VM.Monitor (PVE 8).",
  risk: 'read',
  input: z.object({ vmid: guestArgs.vmid, node: guestArgs.node }),
  async run(args, ctx) {
    const g = await resolveGuest(ctx.client, args, ctx.signal);
    if (g.type !== 'qemu') {
      throw new PveError(
        'invalid_argument',
        'The guest agent exists only for QEMU VMs; this is an LXC container.',
      );
    }
    const at = { type: g.type, path: { node: g.node, vmid: g.vmid }, signal: ctx.signal };
    const [os, net] = await Promise.all([
      ctx.client.call<{ result?: Record<string, unknown> }>('agentOsInfo', at),
      ctx.client.call<{ result?: AgentInterface[] }>('agentNetwork', at),
    ]);
    const info = os.result ?? {};
    return {
      vmid: g.vmid,
      node: g.node,
      type: g.type,
      os: compact({
        name: (info['pretty-name'] ?? info.name) as string | undefined,
        id: info.id as string | undefined,
        version: info.version as string | undefined,
        kernel_release: info['kernel-release'] as string | undefined,
        machine: info.machine as string | undefined,
      }),
      interfaces: (net.result ?? [])
        .filter((i) => i.name !== 'lo')
        .map((i) =>
          compact({
            name: i.name,
            mac: i['hardware-address'],
            addresses: (i['ip-addresses'] ?? []).map((a) => `${a['ip-address']}/${a.prefix}`),
          }),
        ),
    };
  },
});

interface Snapshot {
  name: string;
  description?: string;
  snaptime?: number;
  parent?: string;
  vmstate?: number;
}

export const snapshotList = pveTool({
  name: 'pve_snapshot_list',
  title: 'List snapshots',
  description:
    'Lists the snapshots of one VM or container, oldest first, with name, description, creation time, parent and whether RAM state was saved. `current_parent` is the snapshot the guest currently runs on top of. Use it before pve_snapshot_rollback or pve_snapshot_delete.',
  risk: 'read',
  input: z.object({ ...guestArgs, ...pageArgs }),
  async run(args, ctx) {
    const g = await resolveGuest(ctx.client, args, ctx.signal);
    const list = await ctx.client.call<Snapshot[]>('snapshotList', {
      type: g.type,
      path: { node: g.node, vmid: g.vmid },
      signal: ctx.signal,
    });
    const current = list.find((s) => s.name === 'current');
    const items = list
      .filter((s) => s.name !== 'current')
      .sort((a, b) => (a.snaptime ?? 0) - (b.snaptime ?? 0))
      .map((s) =>
        compact({
          name: s.name,
          description: s.description?.trim() || undefined,
          created_at: iso(s.snaptime),
          parent: s.parent,
          vmstate: bool(s.vmstate),
        }),
      );
    return paginate(items, args, {
      vmid: g.vmid,
      node: g.node,
      type: g.type,
      current_parent: current?.parent ?? null,
    });
  },
});

interface MigratePreconditions {
  running?: number | boolean;
  allowed_nodes?: string[];
  'allowed-nodes'?: string[];
  not_allowed_nodes?: Record<string, unknown>;
  'not-allowed-nodes'?: Record<string, unknown>;
  local_disks?: { volid: string; size?: number; cdrom?: number; is_unused?: number }[];
  local_resources?: string[];
  'mapped-resources'?: string[];
  'dependent-ha-resources'?: string[];
  [key: string]: unknown;
}

/** Normalises the QEMU (`allowed_nodes`) and LXC (`allowed-nodes`) precondition shapes. */
export function normalizePreconditions(p: MigratePreconditions) {
  return compact({
    running: bool(p.running),
    allowed_nodes: p.allowed_nodes ?? p['allowed-nodes'],
    not_allowed_nodes: p.not_allowed_nodes ?? p['not-allowed-nodes'],
    local_disks: p.local_disks?.map((d) =>
      compact({
        volid: d.volid,
        size_bytes: d.size,
        cdrom: bool(d.cdrom) || undefined,
        unused: bool(d.is_unused) || undefined,
      }),
    ),
    local_resources: p.local_resources?.length ? p.local_resources : undefined,
    mapped_resources: p['mapped-resources']?.length ? p['mapped-resources'] : undefined,
    dependent_ha_resources: p['dependent-ha-resources']?.length
      ? p['dependent-ha-resources']
      : undefined,
  });
}

/** true/false when Proxmox says so, undefined when the answer does not tell. */
export function targetAllowed(
  n: ReturnType<typeof normalizePreconditions>,
  source: string,
  target: string,
): boolean | undefined {
  if (target === source) return false;
  if (n.not_allowed_nodes && target in n.not_allowed_nodes) return false;
  if (n.allowed_nodes) return n.allowed_nodes.includes(target);
  return undefined;
}

export const guestMigrateCheck = pveTool({
  name: 'pve_guest_migrate_check',
  title: 'Check migration preconditions',
  description:
    'Asks Proxmox whether a VM or container can be migrated and to which nodes: returns whether it is running, allowed and not-allowed target nodes (with reasons), local disks and local/mapped resources that block or complicate migration. Read-only; use it before pve_guest_migrate. Needs VM.Migrate.',
  risk: 'read',
  input: z.object({
    ...guestArgs,
    target: nodeSchema.optional().describe('Target node to check specifically.'),
  }),
  async run(args, ctx) {
    const g = await resolveGuest(ctx.client, args, ctx.signal);
    const pre = await ctx.client.call<MigratePreconditions>('migrateCheck', {
      type: g.type,
      path: { node: g.node, vmid: g.vmid },
      params: { target: args.target },
      signal: ctx.signal,
    });
    const n = normalizePreconditions(pre);
    return compact({
      vmid: g.vmid,
      node: g.node,
      type: g.type,
      target: args.target,
      target_allowed: args.target ? targetAllowed(n, g.node, args.target) : undefined,
      ...n,
    });
  },
});
