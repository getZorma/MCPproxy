import { z } from 'zod';
import { PveError } from '../errors.ts';
import { nodeSchema, storageSchema, vmidSchema } from '../ids.ts';
import { pveTool } from '../kit.ts';
import type { ClusterResource } from '../kit.ts';
import { bool, compact, iso, pageArgs, paginate, tags, verboseArg } from '../shape.ts';

const CONTENT_TYPES = [
  'images',
  'rootdir',
  'vztmpl',
  'iso',
  'backup',
  'snippets',
  'import',
] as const;

interface NodeStorage {
  storage: string;
  type?: string;
  content?: string;
  shared?: number;
  enabled?: number;
  active?: number;
  used?: number;
  total?: number;
  avail?: number;
  used_fraction?: number;
  [key: string]: unknown;
}

export const storageList = pveTool({
  name: 'pve_storage_list',
  title: 'List storages',
  description:
    "Lists storages with type, allowed content (images, rootdir, iso, backup …), whether shared, active state and usage (used/total bytes, percent). With `node`, shows that node's view (including avail bytes); without, lists every storage per node from the cluster view. Use it to find where a backup, clone or disk can go.",
  risk: 'read',
  input: z.object({
    node: nodeSchema.optional().describe('Show the storages as seen from this node.'),
    content: z
      .enum(CONTENT_TYPES)
      .optional()
      .describe('Only storages that allow this content type.'),
    enabled_only: z
      .boolean()
      .optional()
      .describe('With node: only storages enabled in the config.'),
    verbose: verboseArg,
    ...pageArgs,
  }),
  async run(args, ctx) {
    if (args.node) {
      const list = await ctx.client.call<NodeStorage[]>('nodeStorage', {
        path: { node: args.node },
        params: { content: args.content, enabled: args.enabled_only },
        signal: ctx.signal,
      });
      list.sort((a, b) => a.storage.localeCompare(b.storage));
      const items = args.verbose
        ? list
        : list.map((s) =>
            compact({
              storage: s.storage,
              node: args.node,
              plugin: s.type,
              content: s.content,
              shared: bool(s.shared),
              enabled: bool(s.enabled),
              active: bool(s.active),
              used_bytes: s.used,
              total_bytes: s.total,
              avail_bytes: s.avail,
              used_pct: s.total ? Math.round(((s.used ?? 0) / s.total) * 1000) / 10 : undefined,
            }),
          );
      return paginate(items, args);
    }
    const all = await ctx.client.call<ClusterResource[]>('clusterResources', {
      params: { type: 'storage' },
      signal: ctx.signal,
    });
    const list = all
      .filter((r) => r.type === 'storage')
      .filter(
        (r) =>
          !args.content ||
          String(r.content ?? '')
            .split(',')
            .includes(args.content),
      )
      .sort((a, b) => a.id.localeCompare(b.id));
    const items = args.verbose
      ? list
      : list.map((r) => {
          const used = r.disk as number | undefined;
          const total = r.maxdisk as number | undefined;
          return compact({
            storage: r.storage as string | undefined,
            node: r.node,
            plugin: r.plugintype as string | undefined,
            content: r.content as string | undefined,
            shared: bool(r.shared),
            status: r.status,
            used_bytes: used,
            total_bytes: total,
            used_pct: total ? Math.round(((used ?? 0) / total) * 1000) / 10 : undefined,
          });
        });
    return paginate(items, args);
  },
});

interface Volume {
  volid: string;
  content?: string;
  format?: string;
  size?: number;
  'approximate-size'?: number;
  used?: number;
  vmid?: number;
  ctime?: number;
  notes?: string;
  protected?: number | boolean;
  parent?: string;
  encrypted?: string;
  verification?: { state?: string; upid?: string };
  subtype?: string;
  [key: string]: unknown;
}

function projectVolume(v: Volume, storage: string, node: string) {
  return compact({
    volid: v.volid,
    storage,
    node,
    content: v.content,
    format: v.format,
    size_bytes: v.size ?? v['approximate-size'],
    vmid: v.vmid,
    created_at: iso(v.ctime),
    notes: v.notes,
    protected: bool(v.protected) || undefined,
    encrypted: v.encrypted ? true : undefined,
    verification: v.verification?.state,
    parent: v.parent,
  });
}

export const storageContent = pveTool({
  name: 'pve_storage_content',
  title: 'List storage content',
  description:
    'Lists the volumes on one storage as seen from one node: disk images, container volumes, ISO images, templates, backups and snippets, with volid, size in bytes, owning vmid, creation time and notes. Filter by content type or vmid. Newest first. For backups specifically, pve_backup_list searches all backup storages at once.',
  risk: 'read',
  input: z.object({
    node: nodeSchema.describe('Node to query the storage from.'),
    storage: storageSchema.describe('Storage id, e.g. local or local-lvm.'),
    content: z.enum(CONTENT_TYPES).optional().describe('Only this content type.'),
    vmid: vmidSchema.optional().describe('Only volumes owned by this guest.'),
    verbose: verboseArg,
    ...pageArgs,
  }),
  async run(args, ctx) {
    const list = await ctx.client.call<Volume[]>('storageContent', {
      path: { node: args.node, storage: args.storage },
      params: { content: args.content, vmid: args.vmid },
      signal: ctx.signal,
    });
    list.sort((a, b) => (b.ctime ?? 0) - (a.ctime ?? 0) || a.volid.localeCompare(b.volid));
    const items = args.verbose ? list : list.map((v) => projectVolume(v, args.storage, args.node));
    return paginate(items, args, { node: args.node, storage: args.storage });
  },
});

const MAX_BACKUP_STORAGES = 20;

export const backupList = pveTool({
  name: 'pve_backup_list',
  title: 'List backups',
  description:
    'Finds vzdump backups (including Proxmox Backup Server storages), newest first, with volid, storage, vmid, creation time, size, notes, protection and verification state. Without `storage` it searches every active storage that holds backups (shared storages once). Filter by vmid to answer "when was guest X last backed up?".',
  risk: 'read',
  input: z.object({
    vmid: vmidSchema.optional().describe('Only backups of this guest.'),
    storage: storageSchema
      .optional()
      .describe('Only this storage (requires node, or it is looked up).'),
    node: nodeSchema.optional().describe('Node to query from.'),
    verbose: verboseArg,
    ...pageArgs,
  }),
  async run(args, ctx) {
    let targets: { node: string; storage: string }[];
    if (args.storage && args.node) {
      targets = [{ node: args.node, storage: args.storage }];
    } else {
      const resources = await ctx.client.call<ClusterResource[]>('clusterResources', {
        params: { type: 'storage' },
        signal: ctx.signal,
      });
      const seen = new Set<string>();
      targets = [];
      for (const r of resources) {
        const storage = r.storage as string | undefined;
        if (r.type !== 'storage' || !storage || !r.node) continue;
        if (
          !String(r.content ?? '')
            .split(',')
            .includes('backup')
        )
          continue;
        if (r.status && r.status !== 'available') continue;
        if (args.storage && storage !== args.storage) continue;
        if (args.node && r.node !== args.node) continue;
        const key = bool(r.shared) ? storage : `${r.node}/${storage}`;
        if (seen.has(key)) continue;
        seen.add(key);
        targets.push({ node: r.node, storage });
      }
      if (args.storage && targets.length === 0) {
        throw new PveError(
          'not_found',
          `No active backup storage named ${args.storage} was found.`,
        );
      }
    }
    const skipped: { storage: string; node: string; error: string }[] = [];
    const lists = await Promise.all(
      targets.slice(0, MAX_BACKUP_STORAGES).map(async (t) => {
        try {
          const vols = await ctx.client.call<Volume[]>('storageContent', {
            path: t,
            params: { content: 'backup', vmid: args.vmid },
            signal: ctx.signal,
          });
          return vols.map((v) => ({ v, ...t }));
        } catch (err) {
          if (targets.length === 1) throw err;
          skipped.push({ ...t, error: err instanceof Error ? err.message : 'failed' });
          return [];
        }
      }),
    );
    const all = lists
      .flat()
      .sort((a, b) => (b.v.ctime ?? 0) - (a.v.ctime ?? 0) || a.v.volid.localeCompare(b.v.volid));
    const items = args.verbose
      ? all.map((x) => ({ storage: x.storage, node: x.node, ...x.v }))
      : all.map((x) => projectVolume(x.v, x.storage, x.node));
    return paginate(
      items,
      args,
      compact({
        storages_searched: targets.length,
        storages_skipped: skipped.length ? skipped : undefined,
        storages_not_searched:
          targets.length > MAX_BACKUP_STORAGES ? targets.length - MAX_BACKUP_STORAGES : undefined,
      }),
    );
  },
});

interface BackupJob {
  id: string;
  enabled?: number | boolean;
  schedule?: string;
  storage?: string;
  vmid?: string;
  all?: number | boolean;
  pool?: string;
  exclude?: string;
  mode?: string;
  compress?: string;
  comment?: string;
  'next-run'?: number;
  node?: string;
  'prune-backups'?: unknown;
  [key: string]: unknown;
}

export const backupJobList = pveTool({
  name: 'pve_backup_job_list',
  title: 'List backup jobs',
  description:
    'Lists the scheduled vzdump backup jobs of the datacenter: id, enabled, schedule (systemd calendar format), target storage, selection (vmids, all, pool, excludes), mode, compression, node restriction and comment. Use it to check whether a guest is covered by a scheduled backup. Needs Sys.Audit on /.',
  risk: 'read',
  input: z.object({ verbose: verboseArg, ...pageArgs }),
  async run(args, ctx) {
    const jobs = await ctx.client.call<BackupJob[]>('backupJobs', { signal: ctx.signal });
    jobs.sort((a, b) => a.id.localeCompare(b.id));
    const items = args.verbose
      ? jobs
      : jobs.map((j) =>
          compact({
            id: j.id,
            enabled: bool(j.enabled) ?? true,
            schedule: j.schedule,
            storage: j.storage,
            vmids: j.vmid?.split(',').map(Number),
            all: bool(j.all) || undefined,
            pool: j.pool,
            exclude: j.exclude?.split(',').map(Number),
            node: j.node,
            mode: j.mode,
            compress: j.compress,
            next_run: iso(j['next-run']),
            comment: j.comment,
            tags: tags(j.tags),
          }),
        );
    return paginate(items, args);
  },
});
