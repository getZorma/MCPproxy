import { z } from 'zod';
import { PveError } from '../errors.ts';
import { nodeSchema, vmidSchema } from '../ids.ts';
import { guestTypeSchema, pveTool, resolveGuest } from '../kit.ts';
import type { ClusterResource } from '../kit.ts';
import { bool, compact, pageArgs, paginate, pct, tags, verboseArg } from '../shape.ts';

interface ClusterStatusEntry {
  type: 'cluster' | 'node';
  name: string;
  id?: string;
  nodes?: number;
  quorate?: number | boolean;
  version?: number;
  online?: number | boolean;
  local?: number | boolean;
  ip?: string;
  nodeid?: number;
  level?: string;
}

export const clusterStatus = pveTool({
  name: 'pve_cluster_status',
  title: 'Cluster status',
  description:
    'Shows the Proxmox VE cluster health: cluster name, whether it is quorate, the corosync config version and every node with online state and IP. Use it first when asked whether the cluster or a node is healthy. A standalone node reports cluster: null. Needs Sys.Audit on /.',
  risk: 'read',
  input: z.object({}),
  async run(_args, ctx) {
    const entries = await ctx.client.call<ClusterStatusEntry[]>('clusterStatus', {
      signal: ctx.signal,
    });
    const cluster = entries.find((e) => e.type === 'cluster');
    const nodes = entries
      .filter((e) => e.type === 'node')
      .map((n) =>
        compact({
          node: n.name,
          online: bool(n.online),
          local: bool(n.local),
          ip: n.ip,
          nodeid: n.nodeid,
          subscription: n.level || undefined,
        }),
      )
      .sort((a, b) => a.node.localeCompare(b.node));
    return {
      cluster: cluster
        ? compact({
            name: cluster.name,
            quorate: bool(cluster.quorate),
            nodes: cluster.nodes,
            config_version: cluster.version,
          })
        : null,
      nodes_online: nodes.filter((n) => n.online).length,
      nodes,
    };
  },
});

interface NodeEntry {
  node: string;
  status?: string;
  cpu?: number;
  maxcpu?: number;
  mem?: number;
  maxmem?: number;
  uptime?: number;
  level?: string;
  ssl_fingerprint?: string;
}

export const nodeList = pveTool({
  name: 'pve_node_list',
  title: 'List nodes',
  description:
    'Lists the cluster nodes with status (online/offline), CPU usage in percent, memory used/total in bytes and uptime in seconds. Use it to pick a node or to compare node load. Returns {items:[{node,status,cpu_pct,cpus,mem_bytes,maxmem_bytes,uptime_s}]}.',
  risk: 'read',
  input: z.object({ verbose: verboseArg, ...pageArgs }),
  async run(args, ctx) {
    const nodes = await ctx.client.call<NodeEntry[]>('nodes', { signal: ctx.signal });
    nodes.sort((a, b) => a.node.localeCompare(b.node));
    const items = args.verbose
      ? nodes
      : nodes.map((n) =>
          compact({
            node: n.node,
            status: n.status,
            cpu_pct: pct(n.cpu),
            cpus: n.maxcpu,
            mem_bytes: n.mem,
            maxmem_bytes: n.maxmem,
            uptime_s: n.uptime,
          }),
        );
    return paginate(items, args);
  },
});

interface NodeStatus {
  cpu?: number;
  cpuinfo?: { model?: string; cpus?: number; sockets?: number; cores?: number };
  loadavg?: string[];
  memory?: { total?: number; used?: number; free?: number; available?: number };
  rootfs?: { total?: number; used?: number; avail?: number };
  swap?: { total?: number; used?: number };
  uptime?: number;
  pveversion?: string;
  kversion?: string;
  'current-kernel'?: { release?: string };
  'boot-info'?: { mode?: string; secureboot?: number | boolean };
  [key: string]: unknown;
}

export const nodeStatus = pveTool({
  name: 'pve_node_status',
  title: 'Node status',
  description:
    'Shows one node in detail: PVE and kernel version, CPU model and usage, load average, memory, swap and root filesystem usage (bytes), uptime and boot mode. Use it when a node seems slow or full. Needs Sys.Audit on /nodes/{node}.',
  risk: 'read',
  input: z.object({
    node: nodeSchema.describe('Node name, e.g. from pve_node_list.'),
    verbose: verboseArg,
  }),
  async run(args, ctx) {
    const s = await ctx.client.call<NodeStatus>('nodeStatus', {
      path: { node: args.node },
      signal: ctx.signal,
    });
    if (args.verbose) return { node: args.node, ...s };
    return compact({
      node: args.node,
      pve_version: s.pveversion,
      kernel: s['current-kernel']?.release ?? s.kversion,
      cpu_pct: pct(s.cpu),
      cpu_model: s.cpuinfo?.model,
      cpus: s.cpuinfo?.cpus,
      sockets: s.cpuinfo?.sockets,
      loadavg: s.loadavg,
      memory: s.memory,
      swap: s.swap,
      rootfs: s.rootfs,
      uptime_s: s.uptime,
      boot_mode: s['boot-info']?.mode,
    });
  },
});

function projectResource(r: ClusterResource): Record<string, unknown> {
  const common = { id: r.id, type: r.type, node: r.node, status: r.status };
  switch (r.type) {
    case 'qemu':
    case 'lxc':
      return compact({
        ...common,
        vmid: r.vmid,
        name: r.name,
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
    case 'storage':
      return compact({
        ...common,
        storage: r.storage as string | undefined,
        plugin: r.plugintype as string | undefined,
        content: r.content as string | undefined,
        shared: bool(r.shared),
        used_bytes: r.disk as number | undefined,
        total_bytes: r.maxdisk as number | undefined,
      });
    case 'node':
      return compact({
        ...common,
        cpu_pct: pct(r.cpu),
        cpus: r.maxcpu as number | undefined,
        mem_bytes: r.mem as number | undefined,
        maxmem_bytes: r.maxmem as number | undefined,
        uptime_s: r.uptime as number | undefined,
      });
    default:
      return compact({ ...common, name: r.name });
  }
}

export const resourceList = pveTool({
  name: 'pve_resource_list',
  title: 'List cluster resources',
  description:
    'Lists cluster-wide resources (VMs, containers, storages, nodes, SDN zones, pools) with status and usage, as Proxmox reports them in /cluster/resources. Filter by type, node or status. Use it for an overview across everything; for guests only, pve_guest_list has better filters. Only objects the token may audit are returned.',
  risk: 'read',
  input: z.object({
    type: z
      .enum(['vm', 'storage', 'node', 'sdn'])
      .optional()
      .describe('Resource class: vm (VMs and containers), storage, node or sdn. Default: all.'),
    node: nodeSchema.optional().describe('Only resources on this node.'),
    status: z
      .string()
      .max(40)
      .optional()
      .describe('Only resources with this status, e.g. running.'),
    verbose: verboseArg,
    ...pageArgs,
  }),
  async run(args, ctx) {
    const all = await ctx.client.call<ClusterResource[]>('clusterResources', {
      params: { type: args.type },
      signal: ctx.signal,
    });
    const filtered = all
      .filter((r) => !args.node || r.node === args.node)
      .filter((r) => !args.status || r.status === args.status)
      .sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
    return paginate(args.verbose ? filtered : filtered.map(projectResource), args);
  },
});

interface NetworkIface {
  iface: string;
  type: string;
  active?: number;
  autostart?: number;
  method?: string;
  method6?: string;
  cidr?: string;
  cidr6?: string;
  address?: string;
  gateway?: string;
  gateway6?: string;
  bridge_ports?: string;
  bridge_vlan_aware?: number;
  slaves?: string;
  bond_mode?: string;
  'vlan-id'?: number;
  'vlan-raw-device'?: string;
  mtu?: number;
  comments?: string;
  [key: string]: unknown;
}

export const networkList = pveTool({
  name: 'pve_network_list',
  title: 'List node network interfaces',
  description:
    'Lists the network configuration of one node: bridges, bonds, physical NICs and VLANs with addresses, gateways, bridge ports, VLAN awareness and whether they are active. Read-only; use it to find which bridge a guest can attach to or to check a node uplink.',
  risk: 'read',
  input: z.object({
    node: nodeSchema.describe('Node name.'),
    type: z
      .enum([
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
      ])
      .optional()
      .describe('Only interfaces of this type.'),
    verbose: verboseArg,
    ...pageArgs,
  }),
  async run(args, ctx) {
    const list = await ctx.client.call<NetworkIface[]>('nodeNetwork', {
      path: { node: args.node },
      params: { type: args.type },
      signal: ctx.signal,
    });
    list.sort((a, b) => a.iface.localeCompare(b.iface, undefined, { numeric: true }));
    const items = args.verbose
      ? list
      : list.map((n) =>
          compact({
            iface: n.iface,
            type: n.type,
            active: bool(n.active),
            autostart: bool(n.autostart),
            method: n.method,
            cidr: n.cidr,
            cidr6: n.cidr6,
            gateway: n.gateway,
            gateway6: n.gateway6,
            bridge_ports: n.bridge_ports,
            vlan_aware: bool(n.bridge_vlan_aware),
            bond_slaves: n.slaves,
            bond_mode: n.bond_mode,
            vlan_id: n['vlan-id'],
            vlan_raw_device: n['vlan-raw-device'],
            mtu: n.mtu,
            comments: n.comments,
          }),
        );
    return paginate(items, args, { node: args.node });
  },
});

interface FirewallRule {
  pos: number;
  type: string;
  action: string;
  enable?: number;
  [key: string]: unknown;
}

export const firewallRules = pveTool({
  name: 'pve_firewall_rules',
  title: 'List firewall rules',
  description:
    'Lists Proxmox firewall rules at one level: scope "cluster" (datacenter rules, needs Sys.Audit on /), "node" (needs node) or "guest" (needs vmid; node/type are looked up). Returns rules in evaluation order with direction, action, macro, source, destination, protocol, ports, interface and whether they are enabled. Read-only.',
  risk: 'read',
  input: z.object({
    scope: z.enum(['cluster', 'node', 'guest']).describe('Which rule set to read.'),
    node: nodeSchema
      .optional()
      .describe('Node name; required for scope "node", optional override for "guest".'),
    vmid: vmidSchema.optional().describe('Guest id; required for scope "guest".'),
    type: guestTypeSchema.optional().describe('Guest type override for scope "guest".'),
    verbose: verboseArg,
    ...pageArgs,
  }),
  async run(args, ctx) {
    let rules: FirewallRule[];
    let where: Record<string, unknown>;
    if (args.scope === 'cluster') {
      rules = await ctx.client.call<FirewallRule[]>('clusterFirewallRules', { signal: ctx.signal });
      where = { scope: 'cluster' };
    } else if (args.scope === 'node') {
      if (!args.node) {
        throw new PveError('invalid_argument', 'node is required for scope "node"', {
          details: { fields: { node: 'required' } },
        });
      }
      rules = await ctx.client.call<FirewallRule[]>('nodeFirewallRules', {
        path: { node: args.node },
        signal: ctx.signal,
      });
      where = { scope: 'node', node: args.node };
    } else {
      if (args.vmid === undefined) {
        throw new PveError('invalid_argument', 'vmid is required for scope "guest"', {
          details: { fields: { vmid: 'required' } },
        });
      }
      const g = await resolveGuest(
        ctx.client,
        { vmid: args.vmid, node: args.node, type: args.type },
        ctx.signal,
      );
      rules = await ctx.client.call<FirewallRule[]>('guestFirewallRules', {
        type: g.type,
        path: { node: g.node, vmid: g.vmid },
        signal: ctx.signal,
      });
      where = { scope: 'guest', vmid: g.vmid, node: g.node, type: g.type };
    }
    rules.sort((a, b) => a.pos - b.pos);
    const items = args.verbose
      ? rules
      : rules.map((r) =>
          compact({
            pos: r.pos,
            direction: r.type,
            action: r.action,
            enabled: bool(r.enable) ?? false,
            macro: r.macro as string | undefined,
            source: r.source as string | undefined,
            dest: r.dest as string | undefined,
            proto: r.proto as string | undefined,
            dport: r.dport as string | undefined,
            sport: r.sport as string | undefined,
            iface: r.iface as string | undefined,
            log: r.log as string | undefined,
            comment: r.comment as string | undefined,
          }),
        );
    return paginate(items, args, where);
  },
});
