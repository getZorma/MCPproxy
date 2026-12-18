import { createHash } from 'node:crypto';
import { z } from 'zod';
import { hostIdSchema, hostRefSchema } from '../ids.ts';
import {
  confirmationArg,
  confirmStep,
  hostGroupsArg,
  listHosts,
  nameOf,
  osOf,
  patchmonTool,
  projectHost,
  raw,
  resolveHost,
  statusOf,
  updateStateOf,
} from '../kit.ts';
import type { Ctx, HostGroupRef, HostRecord } from '../kit.ts';
import { compact, pageArgs, slicePage } from '../shape.ts';

const UPDATE_STATES = ['up_to_date', 'updates_pending', 'security_required'] as const;
const STATUSES = ['pending', 'active', 'inactive'] as const;
const REPORTING_STATES = ['reporting', 'overdue', 'stale'] as const;

const STATE_HELP =
  '`status` is what the PatchMon web interface shows (pending = never reported, active, inactive = silent for more than two report intervals), `reporting_state` how fresh the data is (reporting, overdue = one interval missed, stale), `update_state` the patch position (up_to_date, updates_pending, security_required).';

const count = <T>(items: readonly T[], key: (i: T) => string | undefined) => {
  const out: Record<string, number> = {};
  for (const i of items) {
    const k = key(i) ?? 'unknown';
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};

// --- list ------------------------------------------------------------------------------------

export const hostList = patchmonTool({
  name: 'patchmon_host_list',
  title: 'List hosts',
  description: `Lists the hosts PatchMon monitors with their patch state: name, IP, host groups, operating system, outstanding updates and security updates, installed package count, whether a reboot is pending and when the agent last reported. ${STATE_HELP} Filters combine with AND. Use it to answer "which servers need security updates / a reboot / stopped reporting", then patchmon_host_get or patchmon_host_packages with the \`id\` for details.`,
  risk: 'read',
  input: z.object({
    host_groups: hostGroupsArg('hosts'),
    search: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .optional()
      .describe(
        'Only hosts whose friendly name, hostname or IP address contains this text (case-insensitive).',
      ),
    os: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe(
        'Only hosts whose operating system name or version contains this text, e.g. "Ubuntu" or "12".',
      ),
    update_state: z.enum(UPDATE_STATES).optional().describe('Only hosts in this patch position.'),
    status: z.enum(STATUSES).optional().describe('Only hosts with this status.'),
    reporting_state: z
      .enum(REPORTING_STATES)
      .optional()
      .describe('Only hosts whose data is this fresh.'),
    needs_reboot: z
      .boolean()
      .optional()
      .describe('true: only hosts waiting for a reboot; false: only hosts that are not.'),
    sort: z
      .enum(['name', 'security_updates', 'updates', 'last_report'])
      .optional()
      .describe(
        'Order: name (default, A-Z), security_updates or updates (most first), last_report (longest silent first).',
      ),
    ...pageArgs(50, 100),
  }),
  async run(args, ctx) {
    const hosts = await listHosts(ctx, { groups: args.host_groups });
    const search = args.search?.toLowerCase();
    const os = args.os?.toLowerCase();
    const filtered = hosts.filter(
      (h) =>
        (!search ||
          [h.friendly_name, h.hostname, h.ip].some((v) => v?.toLowerCase().includes(search))) &&
        (!os || (osOf(h) ?? '').toLowerCase().includes(os)) &&
        (!args.update_state || updateStateOf(h) === args.update_state) &&
        (!args.status || statusOf(h) === args.status) &&
        (!args.reporting_state || h.reporting_state === args.reporting_state) &&
        (args.needs_reboot === undefined || (h.needs_reboot === true) === args.needs_reboot),
    );
    const byName = (a: HostRecord, b: HostRecord) =>
      nameOf(a).localeCompare(nameOf(b), 'en', { sensitivity: 'base' });
    const sorters: Record<string, (a: HostRecord, b: HostRecord) => number> = {
      name: byName,
      security_updates: (a, b) =>
        (b.security_updates_count ?? 0) - (a.security_updates_count ?? 0) ||
        (b.updates_count ?? 0) - (a.updates_count ?? 0) ||
        byName(a, b),
      updates: (a, b) => (b.updates_count ?? 0) - (a.updates_count ?? 0) || byName(a, b),
      last_report: (a, b) =>
        String(a.last_update ?? '').localeCompare(String(b.last_update ?? '')) || byName(a, b),
    };
    const sorted = [...filtered].sort(sorters[args.sort ?? 'name']);
    return slicePage(sorted, args, 50, projectHost);
  },
});

// --- fleet summary ---------------------------------------------------------------------------

export const fleetSummary = patchmonTool({
  name: 'patchmon_fleet_summary',
  title: 'Patch overview of all hosts',
  description: `Summarises the patch state of all hosts (or of some host groups) in one result: host counts by status, reporting state and patch position, hosts waiting for a reboot, the total of outstanding and security updates, hosts per operating system and per host group, the hosts with the most security updates and the hosts that stopped reporting. ${STATE_HELP} Start here for questions about the whole estate ("how are we doing on patching?").`,
  risk: 'read',
  input: z.object({
    host_groups: hostGroupsArg('hosts'),
    top: z
      .number()
      .int()
      .min(1)
      .max(25)
      .optional()
      .describe(
        'How many hosts to name in the "most security updates" and "not reporting" lists (default 10).',
      ),
  }),
  async run(args, ctx) {
    const hosts = await listHosts(ctx, { groups: args.host_groups });
    const top = args.top ?? 10;
    const brief = (h: HostRecord) =>
      compact({
        id: h.id,
        name: nameOf(h),
        security_updates: h.security_updates_count,
        updates: h.updates_count,
        needs_reboot: h.needs_reboot,
        last_report: h.last_update,
        reporting_state: h.reporting_state,
      });
    const groups = new Map<
      string,
      { group: string; hosts: number; needing_updates: number; security_required: number }
    >();
    for (const h of hosts) {
      const list: HostGroupRef[] = h.host_groups?.length
        ? h.host_groups
        : [{ id: '', name: '(no group)' }];
      for (const g of list) {
        const e = groups.get(g.name) ?? {
          group: g.name,
          hosts: 0,
          needing_updates: 0,
          security_required: 0,
        };
        e.hosts++;
        const state = updateStateOf(h);
        if (state === 'updates_pending' || state === 'security_required') e.needing_updates++;
        if (state === 'security_required') e.security_required++;
        groups.set(g.name, e);
      }
    }
    const byOs = Object.entries(count(hosts, osOf))
      .map(([os, n]) => ({ os, hosts: n }))
      .sort((a, b) => b.hosts - a.hosts || a.os.localeCompare(b.os));
    const silent = hosts
      .filter((h) =>
        h.reporting_state ? h.reporting_state !== 'reporting' : statusOf(h) === 'inactive',
      )
      .sort((a, b) => String(a.last_update ?? '').localeCompare(String(b.last_update ?? '')));
    const security = hosts
      .filter((h) => (h.security_updates_count ?? 0) > 0)
      .sort(
        (a, b) =>
          (b.security_updates_count ?? 0) - (a.security_updates_count ?? 0) ||
          (b.updates_count ?? 0) - (a.updates_count ?? 0),
      );
    const sum = (f: (h: HostRecord) => number | undefined) =>
      hosts.reduce((s, h) => s + (f(h) ?? 0), 0);
    return compact({
      host_groups: args.host_groups,
      hosts_total: hosts.length,
      by_status: count(hosts, statusOf),
      by_reporting_state: hosts.some((h) => h.reporting_state)
        ? count(hosts, (h) => h.reporting_state)
        : undefined,
      by_update_state: count(hosts, updateStateOf),
      needs_reboot: hosts.filter((h) => h.needs_reboot === true).length,
      updates_total: sum((h) => h.updates_count),
      security_updates_total: sum((h) => h.security_updates_count),
      by_os: byOs.slice(0, 20),
      by_group: [...groups.values()]
        .sort((a, b) => b.hosts - a.hosts || a.group.localeCompare(b.group))
        .slice(0, 30),
      most_security_updates: security.slice(0, top).map(brief),
      not_reporting: silent.slice(0, top).map(brief),
      ...(silent.length > top ? { not_reporting_total: silent.length } : {}),
    });
  },
});

// --- one host --------------------------------------------------------------------------------

interface HostInfo {
  id: string;
  machine_id?: string;
  friendly_name?: string;
  hostname?: string;
  ip?: string;
  os_type?: string;
  os_version?: string;
  agent_version?: string;
  config_version?: string;
  host_groups?: HostGroupRef[];
}

interface HostStats {
  total_installed_packages?: number;
  outdated_packages?: number;
  security_updates?: number;
  total_repos?: number;
}

type HostSystem = Record<string, unknown> & { needs_reboot?: boolean; reboot_reason?: string };

interface HostIntegrations {
  integrations?: Record<string, Record<string, unknown>>;
}

async function getInfo(ctx: Ctx, id: string): Promise<HostInfo> {
  return ctx.client.get<HostInfo>(
    { hostId: id, sub: 'info' },
    { signal: ctx.signal, log: ctx.log },
  );
}

/** Drops empty strings and empty containers PatchMon sends for unknown values. */
function present(value: unknown): unknown {
  if (value === '' || value === null || value === undefined) return undefined;
  if (Array.isArray(value)) return value.length > 0 ? value : undefined;
  if (typeof value === 'object') return Object.keys(value).length > 0 ? value : undefined;
  return value;
}

export const hostGet = patchmonTool({
  name: 'patchmon_host_get',
  title: 'Host details',
  description:
    'Shows one host in detail: names, IP, machine id, operating system, agent version, host groups, package counts (installed, outdated, security updates, repositories), system facts (architecture, running and installed kernel, uptime, CPU, RAM, swap, load, disks, SELinux), whether a reboot is pending and why, the Docker integration and the notes administrators wrote about the host. With include_network also the gateway, DNS servers and network interfaces. The host can be given by id or by its exact name or IP.',
  risk: 'read',
  input: z.object({
    host: hostRefSchema,
    include_network: z
      .boolean()
      .optional()
      .describe('Also return gateway, DNS servers and network interfaces (default false).'),
  }),
  async run(args, ctx) {
    const id = await resolveHost(ctx, args.host);
    const opt = { signal: ctx.signal, log: ctx.log };
    const [info, stats, system, notes, integrations, network] = await Promise.all([
      getInfo(ctx, id),
      ctx.client.get<HostStats>({ hostId: id, sub: 'stats' }, opt),
      ctx.client.get<HostSystem>({ hostId: id, sub: 'system' }, opt),
      ctx.client.get<{ notes?: string }>({ hostId: id, sub: 'notes' }, opt),
      ctx.client.get<HostIntegrations>({ hostId: id, sub: 'integrations' }, opt),
      args.include_network
        ? ctx.client.get<Record<string, unknown>>({ hostId: id, sub: 'network' }, opt)
        : Promise.resolve(undefined),
    ]);
    const docker = integrations.integrations?.docker;
    return compact({
      id: info.id,
      name: nameOf(info),
      friendly_name: present(info.friendly_name),
      hostname: present(info.hostname),
      ip: present(info.ip),
      machine_id: present(info.machine_id),
      os: osOf(info),
      agent_version: present(info.agent_version),
      groups: (info.host_groups ?? []).map((g) => ({ id: g.id, name: g.name })),
      packages: compact({
        installed: stats.total_installed_packages,
        outdated: stats.outdated_packages,
        security_updates: stats.security_updates,
        repositories: stats.total_repos,
      }),
      needs_reboot: system.needs_reboot,
      reboot_reason: present(system.reboot_reason),
      system: compact(
        Object.fromEntries(
          [
            'architecture',
            'kernel_version',
            'installed_kernel_version',
            'system_uptime',
            'boot_time',
            'cpu_model',
            'cpu_cores',
            'ram_installed',
            'swap_size',
            'load_average',
            'disk_details',
            'selinux_status',
          ]
            // PatchMon sends 0 for CPU and RAM until the agent reports
            .map((k) => [
              k,
              system[k] === 0 && (k === 'cpu_cores' || k === 'ram_installed')
                ? undefined
                : present(system[k]),
            ]),
        ),
      ),
      docker: docker
        ? compact({
            enabled: docker.enabled,
            containers: docker.containers_count,
            volumes: docker.volumes_count,
            networks: docker.networks_count,
          })
        : undefined,
      notes: present(notes.notes),
      network: network
        ? compact({
            gateway_ip: present(network.gateway_ip),
            dns_servers: present(network.dns_servers),
            interfaces: present(network.network_interfaces),
          })
        : undefined,
    });
  },
});

// --- packages --------------------------------------------------------------------------------

interface PackageRecord {
  name?: string;
  description?: string;
  category?: string;
  current_version?: string;
  available_version?: string | null;
  needs_update?: boolean;
  is_security_update?: boolean;
  last_checked?: string;
}

export const hostPackages = patchmonTool({
  name: 'patchmon_host_packages',
  title: 'Packages of a host',
  description:
    'Lists the packages of one host as its agent last reported them, with installed and available version and whether the update is a security update; security updates come first. By default only packages with an update (`filter: "updates"`); "security" narrows to security updates, "all" lists every installed package. Use name_contains to check one package (for example "openssl") on a host. The host can be given by id or by its exact name or IP.',
  risk: 'read',
  input: z.object({
    host: hostRefSchema,
    filter: z
      .enum(['updates', 'security', 'all'])
      .optional()
      .describe(
        'updates (default): packages with an available update; security: only security updates; all: every installed package.',
      ),
    name_contains: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe('Only packages whose name contains this text (case-insensitive).'),
    ...pageArgs(100, 200),
  }),
  async run(args, ctx) {
    const id = await resolveHost(ctx, args.host);
    const filter = args.filter ?? 'updates';
    const body = await ctx.client.get<{
      host?: { id?: string; hostname?: string; friendly_name?: string };
      packages?: PackageRecord[];
    }>(
      { hostId: id, sub: 'packages' },
      {
        query: { updates_only: filter === 'all' ? undefined : true },
        signal: ctx.signal,
        log: ctx.log,
      },
    );
    const needle = args.name_contains?.toLowerCase();
    const all = (body.packages ?? []).filter(
      (p) =>
        (filter !== 'security' || p.is_security_update === true) &&
        (!needle || (p.name ?? '').toLowerCase().includes(needle)),
    );
    const security = all.filter((p) => p.is_security_update === true).length;
    return slicePage(
      all,
      args,
      100,
      (p) =>
        compact({
          name: p.name,
          installed: p.current_version || undefined,
          available: p.needs_update ? p.available_version || undefined : undefined,
          security: p.is_security_update === true ? true : undefined,
          category: p.category || undefined,
          description: p.description ? p.description.slice(0, 120) : undefined,
        }),
      {
        host: compact({
          id,
          name: body.host ? nameOf({ id, ...body.host }) : undefined,
        }),
        filter,
        security_updates: filter === 'all' ? undefined : security,
        last_checked: all
          .map((p) => p.last_checked)
          .filter(Boolean)
          .sort()
          .at(-1),
      },
    );
  },
});

// --- reports and jobs ------------------------------------------------------------------------

const limitArg = z
  .number()
  .int()
  .min(1)
  .max(100)
  .optional()
  .describe('How many entries to return, newest first (default 10, max 100).');

export const hostReportList = patchmonTool({
  name: 'patchmon_host_report_list',
  title: 'Report history of a host',
  description:
    'Lists the most recent package reports the agent of one host sent, newest first: when, whether it succeeded, how many packages were installed, outdated and security-relevant at that time, and any error. Use it to see how the patch state of a host developed, or why a host stopped delivering data. The host can be given by id or by its exact name or IP.',
  risk: 'read',
  input: z.object({ host: hostRefSchema, limit: limitArg }),
  async run(args, ctx) {
    const id = await resolveHost(ctx, args.host);
    const body = await ctx.client.get<{ reports?: Record<string, unknown>[] }>(
      { hostId: id, sub: 'package_reports' },
      { query: { limit: args.limit ?? 10 }, signal: ctx.signal, log: ctx.log },
    );
    const reports = (body.reports ?? []).map((r) =>
      compact({
        date: present(r.date),
        status: present(r.status),
        packages_total: r.total_packages,
        outdated: r.outdated_packages,
        security_updates: r.security_updates,
        duration_seconds: r.execution_time_seconds,
        error: present(r.error_message),
      }),
    );
    return { host_id: id, items: reports, count: reports.length };
  },
});

const OUTPUT_MAX = 2_000;

export const hostJobList = patchmonTool({
  name: 'patchmon_host_job_list',
  title: 'Agent jobs of a host',
  description:
    "Shows the job queue of one host's agent (waiting, active, delayed and failed jobs) and the most recent jobs PatchMon sent to it, newest first, with name, status, attempt, times, error and a shortened output. Use it to check whether a requested report, update or other agent job ran and how it ended. The host can be given by id or by its exact name or IP.",
  risk: 'read',
  input: z.object({ host: hostRefSchema, limit: limitArg }),
  async run(args, ctx) {
    const id = await resolveHost(ctx, args.host);
    const body = await ctx.client.get<{
      queue_status?: Record<string, number>;
      job_history?: Record<string, unknown>[];
    }>(
      { hostId: id, sub: 'agent_queue' },
      { query: { limit: args.limit ?? 10 }, signal: ctx.signal, log: ctx.log },
    );
    const jobs = (body.job_history ?? []).map((j) => {
      let output: unknown = present(j.output);
      if (output !== undefined) {
        const text = typeof output === 'string' ? output : JSON.stringify(output);
        if (text.length > OUTPUT_MAX) output = `${text.slice(0, OUTPUT_MAX)}…`;
      }
      return compact({
        job: present(j.job_name),
        status: present(j.status),
        attempt: j.attempt,
        created_at: present(j.created_at),
        completed_at: present(j.completed_at),
        error: present(j.error_message),
        output,
      });
    });
    return { host_id: id, queue: body.queue_status, items: jobs, count: jobs.length };
  },
});

// --- delete ----------------------------------------------------------------------------------

export const hostDelete = patchmonTool({
  name: 'patchmon_host_delete',
  title: 'Delete a host from PatchMon',
  description:
    "Removes one host from PatchMon together with everything PatchMon stored about it: package list, repositories, report history, Docker data, job history and group memberships. This cannot be undone. The machine itself is not touched, but its agent's credentials stop working, so it reports again only after it is enrolled anew. Use it for decommissioned machines. Two steps: call without confirmation_token to get a preview and a confirmation_token, show the preview to the user, then call again with the same host_id plus the token.",
  risk: 'destructive',
  input: z.object({
    host_id: hostIdSchema.describe(
      'Id (UUID) of the host to delete, from patchmon_host_list. Names are not accepted here.',
    ),
    confirmation_token: confirmationArg,
  }),
  async run(args, ctx) {
    const opt = { signal: ctx.signal, log: ctx.log };
    const [info, stats] = await Promise.all([
      getInfo(ctx, args.host_id),
      ctx.client.get<HostStats>({ hostId: args.host_id, sub: 'stats' }, opt),
    ]);
    const digest = createHash('sha256')
      .update(
        JSON.stringify([info.id, info.machine_id, info.hostname, info.friendly_name, info.ip]),
      )
      .digest('hex');
    const step = confirmStep(ctx, 'patchmon_host_delete', args, digest, {
      action: 'Delete this host and all its data from PatchMon (cannot be undone).',
      host: compact({
        id: info.id,
        name: nameOf(info),
        hostname: present(info.hostname),
        ip: present(info.ip),
        os: osOf(info),
        groups: (info.host_groups ?? []).map((g) => g.name),
        packages_installed: stats.total_installed_packages,
        outstanding_updates: stats.outdated_packages,
      }),
    });
    if (!step.proceed) return raw(step.result);
    await ctx.client.call('DELETE', { hostId: args.host_id }, opt);
    return { deleted: true, host: compact({ id: info.id, name: nameOf(info) }) };
  },
});
