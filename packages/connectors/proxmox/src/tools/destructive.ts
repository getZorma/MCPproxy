import { z } from 'zod';
import { PveError } from '../errors.ts';
import { backupVolidSchema, BACKUP_VOLID_RE, nodeSchema, snapnameSchema } from '../ids.ts';
import {
  confirmationArg,
  confirmStep,
  configName,
  finishTask,
  guestArgs,
  guestLabel,
  pveTool,
  raw,
  readConfig,
  refuseProtected,
  resolveGuest,
} from '../kit.ts';
import type { ClusterResource, Ctx, GuestConfig, GuestRef } from '../kit.ts';
import { bool, compact, iso } from '../shape.ts';
import { waitArg } from '../tasks.ts';

const at = (g: GuestRef, ctx: Ctx) => ({
  type: g.type,
  path: { node: g.node, vmid: g.vmid },
  signal: ctx.signal,
  log: ctx.log,
});

const ident = (g: GuestRef) => ({ vmid: g.vmid, node: g.node, type: g.type });

/** Resolves the guest, reads its config and refuses protected guests. */
async function prepare(
  ctx: Ctx,
  args: { vmid: number; node?: string | undefined; type?: 'qemu' | 'lxc' | undefined },
) {
  const g = await resolveGuest(ctx.client, args, ctx.signal);
  const config = await readConfig(ctx.client, g, ctx.signal);
  refuseProtected(g, config);
  return { g, config };
}

interface Snapshot {
  name: string;
  description?: string;
  snaptime?: number;
  parent?: string;
  vmstate?: number;
}

async function snapshots(ctx: Ctx, g: GuestRef): Promise<Snapshot[]> {
  return ctx.client.call<Snapshot[]>('snapshotList', at(g, ctx));
}

function findSnapshot(list: Snapshot[], g: GuestRef, name: string): Snapshot {
  const snap = list.find((s) => s.name === name && name !== 'current');
  if (!snap) {
    throw new PveError('not_found', `Guest ${g.vmid} has no snapshot named "${name}".`, {
      details: { available: list.filter((s) => s.name !== 'current').map((s) => s.name) },
    });
  }
  return snap;
}

const describeSnapshot = (s: Snapshot) =>
  compact({
    name: s.name,
    description: s.description?.trim() || undefined,
    created_at: iso(s.snaptime),
    parent: s.parent,
    includes_ram: bool(s.vmstate),
  });

interface LiveStatus {
  status?: string;
  uptime?: number;
  ha?: { managed?: number; state?: string };
}

export const guestStop = pveTool({
  name: 'pve_guest_stop',
  title: 'Stop guest (hard power-off)',
  description:
    'Immediately powers off a VM or kills a container, like pulling the power plug; unsaved data inside the guest can be lost. Prefer pve_guest_shutdown. Two-step: the first call (without confirmation_token) changes nothing and returns a preview plus a confirmation_token; after the user agrees, call again with the same arguments and the token. Refused for guests with protection enabled.',
  risk: 'destructive',
  input: z.object({ ...guestArgs, confirmation_token: confirmationArg, wait_seconds: waitArg }),
  async run(args, ctx) {
    const { g, config } = await prepare(ctx, args);
    const live = await ctx.client.call<LiveStatus>('guestStatus', at(g, ctx));
    if (live.status === 'stopped') {
      return { ...ident(g), changed: false, message: `The ${guestLabel(g)} is already stopped.` };
    }
    const step = confirmStep(
      ctx,
      'pve_guest_stop',
      args,
      config.digest,
      compact({
        action: `Hard stop of ${guestLabel(g)} ${g.vmid}`,
        ...ident(g),
        name: configName(g, config),
        status: live.status,
        uptime_s: live.uptime,
        ha_managed: live.ha?.managed ? true : undefined,
        effect:
          'The guest is powered off immediately without a clean shutdown. Unsaved data inside the guest may be lost.',
      }),
    );
    if (!step.proceed) return raw(step.result);
    const upid = await ctx.client.call<string>('guestStop', at(g, ctx));
    return finishTask(ctx, upid, args.wait_seconds, { ...ident(g), action: 'stop' });
  },
});

export const snapshotRollback = pveTool({
  name: 'pve_snapshot_rollback',
  title: 'Roll back to snapshot',
  description:
    'Resets a VM or container to a snapshot: all changes to disks (and RAM, if the snapshot has it) since then are lost; the guest is stopped during the rollback. Two-step: the first call returns a preview (snapshot details, newer snapshots) and a confirmation_token; call again with the same arguments and the token after the user agrees. Refused for protected guests.',
  risk: 'destructive',
  input: z.object({
    ...guestArgs,
    snapname: snapnameSchema.describe('Snapshot to roll back to (see pve_snapshot_list).'),
    start_after: z.boolean().optional().describe('Start the guest after a successful rollback.'),
    confirmation_token: confirmationArg,
    wait_seconds: waitArg,
  }),
  async run(args, ctx) {
    const { g, config } = await prepare(ctx, args);
    const list = await snapshots(ctx, g);
    const snap = findSnapshot(list, g, args.snapname);
    const newer = list
      .filter((s) => s.name !== 'current' && (s.snaptime ?? 0) > (snap.snaptime ?? 0))
      .map((s) => s.name);
    const step = confirmStep(
      ctx,
      'pve_snapshot_rollback',
      args,
      config.digest,
      compact({
        action: `Roll back ${guestLabel(g)} ${g.vmid} to snapshot ${snap.name}`,
        ...ident(g),
        name: configName(g, config),
        status: g.status,
        snapshot: describeSnapshot(snap),
        newer_snapshots: newer.length ? newer : undefined,
        start_after: args.start_after ?? false,
        effect: `Everything written since ${iso(snap.snaptime) ?? 'the snapshot'} is discarded. The guest is stopped for the rollback.`,
      }),
    );
    if (!step.proceed) return raw(step.result);
    const upid = await ctx.client.call<string>('snapshotRollback', {
      ...at(g, ctx),
      path: { node: g.node, vmid: g.vmid, snapname: snap.name },
      params: { start: args.start_after },
    });
    return finishTask(ctx, upid, args.wait_seconds, { ...ident(g), snapname: snap.name });
  },
});

export const snapshotDelete = pveTool({
  name: 'pve_snapshot_delete',
  title: 'Delete snapshot',
  description:
    'Permanently deletes one snapshot of a VM or container (its disk snapshot data is removed; the running state is not affected). Two-step: the first call returns a preview and a confirmation_token; call again with the same arguments and the token after the user agrees. Refused for protected guests.',
  risk: 'destructive',
  input: z.object({
    ...guestArgs,
    snapname: snapnameSchema.describe('Snapshot to delete (see pve_snapshot_list).'),
    confirmation_token: confirmationArg,
    wait_seconds: waitArg,
  }),
  async run(args, ctx) {
    const { g, config } = await prepare(ctx, args);
    const list = await snapshots(ctx, g);
    const snap = findSnapshot(list, g, args.snapname);
    const children = list
      .filter((s) => s.parent === snap.name && s.name !== 'current')
      .map((s) => s.name);
    const step = confirmStep(
      ctx,
      'pve_snapshot_delete',
      args,
      config.digest,
      compact({
        action: `Delete snapshot ${snap.name} of ${guestLabel(g)} ${g.vmid}`,
        ...ident(g),
        name: configName(g, config),
        snapshot: describeSnapshot(snap),
        child_snapshots: children.length ? children : undefined,
        effect: 'The snapshot can no longer be rolled back to. This cannot be undone.',
      }),
    );
    if (!step.proceed) return raw(step.result);
    const upid = await ctx.client.call<string>('snapshotDelete', {
      ...at(g, ctx),
      path: { node: g.node, vmid: g.vmid, snapname: snap.name },
    });
    return finishTask(ctx, upid, args.wait_seconds, { ...ident(g), snapname: snap.name });
  },
});

const DISK_KEY = /^(ide|sata|scsi|virtio|efidisk|tpmstate|unused|mp)\d+$|^rootfs$/;

function volumes(config: GuestConfig): { key: string; volume: string; size?: string }[] {
  const out: { key: string; volume: string; size?: string }[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (!DISK_KEY.test(key) || typeof value !== 'string') continue;
    if (/(^|,)media=cdrom(,|$)/.test(value)) continue;
    const [first = ''] = value.split(',');
    const volume = first.includes('=')
      ? (/(?:^|,)(?:file|volume)=([^,]+)/.exec(value)?.[1] ?? first)
      : first;
    if (volume === 'none') continue;
    out.push(compact({ key, volume, size: /(?:^|,)size=([^,]+)/.exec(value)?.[1] }));
  }
  return out;
}

export const guestDelete = pveTool({
  name: 'pve_guest_delete',
  title: 'Delete guest',
  description:
    "Permanently destroys a stopped VM or container together with all its disks and snapshots. Requires expected_name to equal the guest's current name (VM name / container hostname) as a safety check. Two-step: the first call returns a preview (disks that will be destroyed, snapshots) and a confirmation_token; call again with the same arguments and the token after the user agrees. Refused for running or protected guests. Backups are not deleted.",
  risk: 'destructive',
  input: z.object({
    ...guestArgs,
    expected_name: z
      .string()
      .min(1)
      .max(253)
      .describe('Current name of the guest; must match exactly.'),
    purge: z
      .boolean()
      .optional()
      .describe('Also remove the vmid from backup jobs, replication and HA configuration.'),
    confirmation_token: confirmationArg,
    wait_seconds: waitArg,
  }),
  async run(args, ctx) {
    const { g, config } = await prepare(ctx, args);
    const name = configName(g, config);
    if (name !== args.expected_name) {
      throw new PveError(
        'invalid_argument',
        `expected_name does not match: guest ${g.vmid} is named "${name ?? ''}".`,
        { details: { fields: { expected_name: 'does not match the guest name' } } },
      );
    }
    const live = await ctx.client.call<LiveStatus>('guestStatus', at(g, ctx));
    if (live.status !== 'stopped') {
      throw new PveError(
        'failed_precondition',
        `The ${guestLabel(g)} is ${live.status ?? 'not stopped'}; shut it down before deleting it.`,
        { details: { ...ident(g), status: live.status } },
      );
    }
    const snaps = (await snapshots(ctx, g)).filter((s) => s.name !== 'current').map((s) => s.name);
    const step = confirmStep(
      ctx,
      'pve_guest_delete',
      args,
      config.digest,
      compact({
        action: `Delete ${guestLabel(g)} ${g.vmid} (${name ?? 'unnamed'}) permanently`,
        ...ident(g),
        name,
        status: live.status,
        template: bool(config.template) || undefined,
        volumes_destroyed: volumes(config),
        snapshots_lost: snaps.length ? snaps : undefined,
        purge: args.purge ?? false,
        effect:
          'The guest configuration, all its disks and snapshots are destroyed. This cannot be undone. Existing backups are kept.',
      }),
    );
    if (!step.proceed) return raw(step.result);
    const upid = await ctx.client.call<string>('guestDelete', {
      ...at(g, ctx),
      params: { purge: args.purge },
    });
    return finishTask(ctx, upid, args.wait_seconds, { ...ident(g), name, action: 'delete' });
  },
});

interface BackupVolume {
  volid: string;
  content?: string;
  format?: string;
  size?: number;
  vmid?: number;
  ctime?: number;
  notes?: string;
  protected?: number | boolean;
  verification?: { state?: string };
}

/**
 * Node to read a storage from: the given one, or the only node that has it (a shared storage is
 * read from its first available node). A storage that exists per node needs the node named.
 */
async function backupNode(ctx: Ctx, storage: string, wanted: string | undefined): Promise<string> {
  if (wanted) return wanted;
  const resources = await ctx.client.call<ClusterResource[]>('clusterResources', {
    params: { type: 'storage' },
    signal: ctx.signal,
  });
  const hits = resources.filter(
    (r) => r.type === 'storage' && r.storage === storage && r.node && r.status === 'available',
  );
  const nodes = [...new Set(hits.map((r) => r.node!))];
  const shared = hits.some((r) => bool(r.shared));
  if (nodes.length === 0) {
    throw new PveError('not_found', `No active storage named ${storage} was found.`);
  }
  if (nodes.length > 1 && !shared) {
    throw new PveError(
      'invalid_argument',
      `Storage ${storage} exists on several nodes (${nodes.join(', ')}) and is not shared; set node to the one that holds the backup.`,
      { details: { fields: { node: 'required: the storage is local to several nodes' }, nodes } },
    );
  }
  return nodes[0]!;
}

export const backupDelete = pveTool({
  name: 'pve_backup_delete',
  title: 'Delete backup',
  description:
    'Permanently deletes one backup (a vzdump archive, or a Proxmox Backup Server snapshot) by its volume id. Only backup volumes are accepted: never ISO images, templates or disks. The guest and its other backups are not touched. Find the volid with pve_backup_list. Two-step: the first call returns a preview (guest id, size, creation time, notes, how many other backups of that guest exist on the storage) and a confirmation_token; call again with the same arguments and the token after the user agrees. Refused for protected backups (remove the protection in Proxmox VE first). Needs Datastore.Allocate on the storage, or Datastore.AllocateSpace plus VM.Backup on the guest.',
  risk: 'destructive',
  input: z.object({
    volid: backupVolidSchema.describe(
      'Volume id of the backup, as shown by pve_backup_list, e.g. backup-nfs:backup/vzdump-qemu-100-2026_12_10-02_00_00.vma.zst.',
    ),
    node: nodeSchema
      .optional()
      .describe(
        'Node to read the storage from. Normally omitted: it is looked up. Required for a non-shared storage that exists on several nodes.',
      ),
    confirmation_token: confirmationArg,
    wait_seconds: waitArg,
  }),
  async run(args, ctx) {
    const storage = BACKUP_VOLID_RE.exec(args.volid)![1]!;
    const node = await backupNode(ctx, storage, args.node);
    const volumes = await ctx.client.call<BackupVolume[]>('storageContent', {
      path: { node, storage },
      params: { content: 'backup' },
      signal: ctx.signal,
    });
    const volume = volumes.find((v) => v.volid === args.volid);
    if (!volume) {
      throw new PveError('not_found', `No backup ${args.volid} exists on storage ${storage}.`, {
        details: { volid: args.volid, storage, node },
      });
    }
    if (bool(volume.protected)) {
      throw new PveError(
        'failed_precondition',
        `Backup ${args.volid} is protected in Proxmox VE; deleting it through this gateway is refused. Remove the protection in Proxmox VE first if this is intended.`,
        { details: { volid: args.volid, storage, node } },
      );
    }
    const others =
      volume.vmid === undefined
        ? undefined
        : volumes.filter((v) => v.vmid === volume.vmid && v.volid !== volume.volid).length;
    const step = confirmStep(
      ctx,
      'pve_backup_delete',
      args,
      `${volume.volid}|${volume.ctime ?? ''}|${volume.size ?? ''}`,
      compact({
        action: `Delete backup ${args.volid} permanently`,
        volid: args.volid,
        storage,
        node,
        vmid: volume.vmid,
        format: volume.format,
        size_bytes: volume.size,
        created_at: iso(volume.ctime),
        notes: volume.notes,
        verification: volume.verification?.state,
        other_backups_of_guest_on_storage: others,
        effect:
          others === 0
            ? 'This is the only backup of this guest on the storage. It is removed and cannot be restored afterwards.'
            : 'The backup is removed and cannot be restored afterwards. The guest and its other backups are kept.',
      }),
    );
    if (!step.proceed) return raw(step.result);
    const upid = await ctx.client.call<string>('backupDelete', {
      path: { node, storage, volume: args.volid },
      signal: ctx.signal,
      log: ctx.log,
    });
    return finishTask(
      ctx,
      upid,
      args.wait_seconds,
      compact({ volid: args.volid, storage, node, vmid: volume.vmid, action: 'delete_backup' }),
    );
  },
});
