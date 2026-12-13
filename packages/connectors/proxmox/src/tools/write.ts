import { z } from 'zod';
import { PveError } from '../errors.ts';
import {
  dnsNameSchema,
  nodeSchema,
  poolSchema,
  snapnameSchema,
  storageSchema,
  tagSchema,
  vmidSchema,
} from '../ids.ts';
import {
  configName,
  guestArgs,
  guestLabel,
  finishTask,
  freeVmid,
  pveTool,
  readConfig,
  resolveGuest,
} from '../kit.ts';
import type { Ctx, GuestRef } from '../kit.ts';
import {
  CPU_TYPE_RE,
  lxcFeatureNotes,
  lxcFeaturesSchema,
  MACHINE_RE,
  mergeLxcFeatures,
  mergeQemuAgent,
  QEMU_HOTPLUG,
  QEMU_OSTYPES,
  qemuAgentEnabled,
  sameHotplug,
  serializeHotplug,
  startupSchema,
} from '../options.ts';
import type { LxcFeaturesInput, QemuHotplug } from '../options.ts';
import { bool, compact } from '../shape.ts';
import { waitArg } from '../tasks.ts';
import { normalizePreconditions, targetAllowed } from './guests.ts';

const at = (g: GuestRef, ctx: Ctx) => ({
  type: g.type,
  path: { node: g.node, vmid: g.vmid },
  signal: ctx.signal,
  log: ctx.log,
});

const ident = (g: GuestRef) => ({ vmid: g.vmid, node: g.node, type: g.type });

const dryRunArg = z
  .boolean()
  .optional()
  .describe('Only check and show what would happen; change nothing (default false).');

const dnsName = dnsNameSchema;

export const guestStart = pveTool({
  name: 'pve_guest_start',
  title: 'Start guest',
  description:
    'Starts a stopped VM or container and waits up to wait_seconds for the start task. Returns {vmid,node,type,status,exitstatus,upid,duration_seconds} when done, {status:"running",upid,next} if the task is still running, or changed:false if the guest already runs.',
  risk: 'write',
  input: z.object({ ...guestArgs, wait_seconds: waitArg }),
  async run(args, ctx) {
    const g = await resolveGuest(ctx.client, args, ctx.signal);
    if (g.status === 'running') {
      return { ...ident(g), changed: false, message: `The ${guestLabel(g)} is already running.` };
    }
    const upid = await ctx.client.call<string>('guestStart', at(g, ctx));
    return finishTask(ctx, upid, args.wait_seconds, { ...ident(g), action: 'start' });
  },
});

export const guestShutdown = pveTool({
  name: 'pve_guest_shutdown',
  title: 'Shut down guest (clean)',
  description:
    'Asks a VM (ACPI power button / guest agent) or container to shut down cleanly and waits for the task. The guest OS may ignore or delay it; the task then fails after timeout_seconds and the guest keeps running. For a hard power-off use pve_guest_stop (destructive). Returns the task outcome like pve_guest_start.',
  risk: 'write',
  input: z.object({
    ...guestArgs,
    timeout_seconds: z
      .number()
      .int()
      .min(1)
      .max(3600)
      .optional()
      .describe(
        'How long Proxmox waits for the guest to power off (Proxmox default: VMs unlimited/guest dependent, containers 60).',
      ),
    wait_seconds: waitArg,
  }),
  async run(args, ctx) {
    const g = await resolveGuest(ctx.client, args, ctx.signal);
    if (g.status === 'stopped') {
      return { ...ident(g), changed: false, message: `The ${guestLabel(g)} is already stopped.` };
    }
    const upid = await ctx.client.call<string>('guestShutdown', {
      ...at(g, ctx),
      params: { timeout: args.timeout_seconds },
    });
    return finishTask(ctx, upid, args.wait_seconds, { ...ident(g), action: 'shutdown' });
  },
});

export const guestReboot = pveTool({
  name: 'pve_guest_reboot',
  title: 'Reboot guest (clean)',
  description:
    'Cleanly reboots a running VM or container (shutdown, then start; applies pending config changes) and waits for the task. Returns the task outcome like pve_guest_start.',
  risk: 'write',
  input: z.object({
    ...guestArgs,
    timeout_seconds: z
      .number()
      .int()
      .min(1)
      .max(3600)
      .optional()
      .describe('Maximum seconds to wait for the shutdown part.'),
    wait_seconds: waitArg,
  }),
  async run(args, ctx) {
    const g = await resolveGuest(ctx.client, args, ctx.signal);
    const upid = await ctx.client.call<string>('guestReboot', {
      ...at(g, ctx),
      params: { timeout: args.timeout_seconds },
    });
    return finishTask(ctx, upid, args.wait_seconds, { ...ident(g), action: 'reboot' });
  },
});

export const snapshotCreate = pveTool({
  name: 'pve_snapshot_create',
  title: 'Create snapshot',
  description:
    'Takes a snapshot of a VM or container (disks and config; for running VMs optionally RAM with vmstate=true) and waits for the task. Use it before risky changes. The name must start with a letter (letters, digits, - and _, max 40) and be unique for the guest. Returns the task outcome.',
  risk: 'write',
  input: z.object({
    ...guestArgs,
    snapname: snapnameSchema.describe('Snapshot name, e.g. pre_upgrade_2026_12.'),
    description: z
      .string()
      .max(1024)
      .optional()
      .describe('Free-text note stored with the snapshot.'),
    vmstate: z.boolean().optional().describe('QEMU only: also save the RAM state of a running VM.'),
    wait_seconds: waitArg,
  }),
  async run(args, ctx) {
    const g = await resolveGuest(ctx.client, args, ctx.signal);
    if (args.vmstate !== undefined && g.type !== 'qemu') {
      throw new PveError('invalid_argument', 'vmstate is only supported for QEMU VMs.', {
        details: { fields: { vmstate: 'not supported for LXC' } },
      });
    }
    const upid = await ctx.client.call<string>('snapshotCreate', {
      ...at(g, ctx),
      params: { snapname: args.snapname, description: args.description, vmstate: args.vmstate },
    });
    return finishTask(ctx, upid, args.wait_seconds, { ...ident(g), snapname: args.snapname });
  },
});

export const backupCreate = pveTool({
  name: 'pve_backup_create',
  title: 'Back up one guest',
  description:
    'Starts a vzdump backup of exactly one VM or container on its node and waits for the task (backups often take longer; then use pve_task_status). Optional target storage (else the node default), mode (snapshot = no downtime, suspend, stop = short downtime), compression, notes template and protected flag. Find the result with pve_backup_list. Needs VM.Backup and Datastore.AllocateSpace on the storage.',
  risk: 'write',
  input: z.object({
    ...guestArgs,
    storage: storageSchema.optional().describe('Backup storage id (must allow content "backup").'),
    mode: z
      .enum(['snapshot', 'suspend', 'stop'])
      .optional()
      .describe('Backup mode (Proxmox default snapshot).'),
    compress: z
      .enum(['zstd', 'gzip', 'lzo', '0'])
      .optional()
      .describe('Compression (ignored for Proxmox Backup Server).'),
    notes_template: z
      .string()
      .max(1024)
      .optional()
      .describe('Notes for the backup; may use {{guestname}}, {{node}}, {{vmid}}, {{cluster}}.'),
    protected: z.boolean().optional().describe('Protect the backup from pruning and deletion.'),
    wait_seconds: waitArg,
  }),
  async run(args, ctx) {
    const g = await resolveGuest(ctx.client, args, ctx.signal);
    const upid = await ctx.client.call<string>('vzdump', {
      path: { node: g.node },
      params: {
        vmid: g.vmid,
        storage: args.storage,
        mode: args.mode,
        compress: args.compress,
        'notes-template': args.notes_template,
        protected: args.protected,
      },
      signal: ctx.signal,
      log: ctx.log,
    });
    return finishTask(
      ctx,
      upid,
      args.wait_seconds,
      compact({ ...ident(g), storage: args.storage }),
    );
  },
});

export const guestClone = pveTool({
  name: 'pve_guest_clone',
  title: 'Clone guest',
  description:
    'Clones a VM, container or template to a new guest. Without newid the next free id is taken from the cluster. Full clones copy all disks (optionally to another storage); linked clones are only possible from templates. Use dry_run:true to see the resolved new id and parameters without cloning. Returns the task outcome plus newid.',
  risk: 'write',
  input: z.object({
    ...guestArgs,
    newid: vmidSchema.optional().describe('vmid for the clone; default: next free id.'),
    name: dnsName.optional().describe('Name (VM) or hostname (container) of the clone.'),
    target_node: nodeSchema
      .optional()
      .describe('Create the clone on this node (source must be on shared storage).'),
    full: z
      .boolean()
      .optional()
      .describe('Full copy instead of a linked clone (always full for non-templates).'),
    storage: storageSchema.optional().describe('Target storage for a full clone.'),
    snapname: snapnameSchema
      .optional()
      .describe('Clone from this snapshot instead of the current state.'),
    pool: poolSchema.optional().describe('Add the clone to this resource pool.'),
    description: z.string().max(8192).optional().describe('Description of the clone.'),
    dry_run: dryRunArg,
    wait_seconds: waitArg,
  }),
  async run(args, ctx) {
    const g = await resolveGuest(ctx.client, args, ctx.signal);
    const newid = await freeVmid(ctx, args.newid, 'newid');
    const params = {
      newid,
      ...(g.type === 'qemu' ? { name: args.name } : { hostname: args.name }),
      target: args.target_node,
      full: args.full,
      storage: args.storage,
      snapname: args.snapname,
      pool: args.pool,
      description: args.description,
    };
    const plan = compact({
      ...ident(g),
      source_name: g.name,
      newid,
      newid_source: args.newid !== undefined ? 'given (verified free)' : 'next free id',
      name: args.name,
      target_node: args.target_node ?? g.node,
      full: args.full,
      storage: args.storage,
      snapname: args.snapname,
      pool: args.pool,
    });
    if (args.dry_run) {
      return {
        dry_run: true,
        ...plan,
        note: 'Nothing was changed. The id is only checked now and may be taken before the real clone.',
      };
    }
    const upid = await ctx.client.call<string>('guestClone', { ...at(g, ctx), params });
    return finishTask(ctx, upid, args.wait_seconds, plan);
  },
});

export const guestMigrate = pveTool({
  name: 'pve_guest_migrate',
  title: 'Migrate guest',
  description:
    'Migrates a VM or container to another cluster node. Running VMs need online:true (live migration); running containers need restart:true (restart migration). Use dry_run:true (or pve_guest_migrate_check) to see whether the target is allowed and which local disks/resources are involved. Returns the task outcome; migrations often outlast wait_seconds, then poll pve_task_status.',
  risk: 'write',
  input: z.object({
    ...guestArgs,
    target: nodeSchema.describe('Target node.'),
    online: z.boolean().optional().describe('Live-migrate a running guest.'),
    with_local_disks: z
      .boolean()
      .optional()
      .describe('QEMU only: also migrate local disks (live storage migration).'),
    restart: z
      .boolean()
      .optional()
      .describe('LXC only: stop, migrate and start a running container.'),
    target_storage: storageSchema
      .optional()
      .describe('Map all disks to this storage on the target.'),
    dry_run: dryRunArg,
    wait_seconds: waitArg,
  }),
  async run(args, ctx) {
    const g = await resolveGuest(ctx.client, args, ctx.signal);
    if (args.target === g.node) {
      throw new PveError('invalid_argument', `Guest ${g.vmid} is already on node ${g.node}.`, {
        details: { fields: { target: 'same as current node' } },
      });
    }
    if (g.type === 'qemu' && args.restart !== undefined) {
      throw new PveError('invalid_argument', 'restart is only supported for LXC containers.', {
        details: { fields: { restart: 'LXC only' } },
      });
    }
    if (g.type === 'lxc' && args.with_local_disks !== undefined) {
      throw new PveError('invalid_argument', 'with_local_disks is only supported for QEMU VMs.', {
        details: { fields: { with_local_disks: 'QEMU only' } },
      });
    }
    if (args.dry_run) {
      const pre = normalizePreconditions(
        await ctx.client.call('migrateCheck', { ...at(g, ctx), params: { target: args.target } }),
      );
      return compact({
        dry_run: true,
        ...ident(g),
        target: args.target,
        target_allowed: targetAllowed(pre, g.node, args.target),
        ...pre,
        note: 'Nothing was changed.',
      });
    }
    const params =
      g.type === 'qemu'
        ? {
            target: args.target,
            online: args.online,
            'with-local-disks': args.with_local_disks,
            targetstorage: args.target_storage,
          }
        : {
            target: args.target,
            online: args.online,
            restart: args.restart,
            'target-storage': args.target_storage,
          };
    const upid = await ctx.client.call<string>('guestMigrate', { ...at(g, ctx), params });
    return finishTask(ctx, upid, args.wait_seconds, { ...ident(g), target: args.target });
  },
});

const CONFIG_KEYS = [
  'cores',
  'memory',
  'balloon',
  'name',
  'description',
  'tags',
  'onboot',
  'cpulimit',
  'startup',
  'protection',
  'swap',
  'features',
  'agent',
  'sockets',
  'cpu',
  'machine',
  'bios',
  'ostype',
  'numa',
  'tablet',
  'hotplug',
] as const;
// Not deletable: protection (see the schema), name, cores, memory, swap and ostype.
const DELETABLE = [
  'balloon',
  'description',
  'tags',
  'onboot',
  'cpulimit',
  'startup',
  'agent',
  'sockets',
  'cpu',
  'machine',
  'bios',
  'numa',
  'tablet',
  'hotplug',
] as const;
type ConfigKey = (typeof CONFIG_KEYS)[number];

const QEMU_ONLY: readonly string[] = [
  'balloon',
  'agent',
  'sockets',
  'cpu',
  'machine',
  'bios',
  'ostype',
  'numa',
  'tablet',
  'hotplug',
];
const LXC_ONLY: readonly string[] = ['swap', 'features'];
const BOOLEAN_KEYS: readonly string[] = ['onboot', 'protection', 'numa', 'tablet'];

/** Allow-listed key → PVE config key for the guest type. */
function pveKey(key: ConfigKey, g: GuestRef): string {
  return key === 'name' && g.type === 'lxc' ? 'hostname' : key;
}

/** One error naming every key (in `changes` or `delete`) the guest type does not have. */
function refuseForeignKeys(g: GuestRef, keys: string[]): void {
  const [foreign, label, message] =
    g.type === 'lxc'
      ? [QEMU_ONLY, 'QEMU only', 'only supported for QEMU VMs']
      : [LXC_ONLY, 'LXC only', 'only supported for LXC containers'];
  const given = [...new Set(keys.filter((k) => foreign.includes(k)))];
  if (given.length) {
    throw new PveError('invalid_argument', `${given.join(', ')}: ${message}.`, {
      details: { fields: Object.fromEntries(given.map((k) => [k, label])) },
    });
  }
}

function same(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b;
  return String(a) === String(b);
}

/**
 * PVE value for an allow-listed key and whether the config already has it. Booleans go out as
 * 1/0 and compare against PVE's 0/1/"1"; an absent key is never assumed to hold its default.
 */
function planChange(
  key: Exclude<ConfigKey, 'features'>,
  value: unknown,
  current: unknown,
): { to: string | number; unchanged: boolean } {
  if (BOOLEAN_KEYS.includes(key)) {
    const on = value === true;
    return { to: on ? 1 : 0, unchanged: current !== undefined && bool(current) === on };
  }
  if (key === 'agent') {
    const on = value === true;
    return {
      to: mergeQemuAgent(current, on),
      unchanged: current !== undefined && qemuAgentEnabled(current) === on,
    };
  }
  if (key === 'hotplug') {
    const list = value as QemuHotplug[];
    return { to: serializeHotplug(list), unchanged: sameHotplug(current, list) };
  }
  const to = key === 'tags' ? (value as string[]).join(';') : (value as string | number);
  return { to, unchanged: same(current, to) };
}

export const guestConfigUpdate = pveTool({
  name: 'pve_guest_config_update',
  title: 'Update guest configuration',
  description:
    'Changes an allow-list of settings of a VM or container. Both: cores, memory (MiB), name (hostname for containers), description, tags (replaces all), onboot, cpulimit, startup (order=N,up=N,down=N), protection (can only be turned on; turning it off is only possible in Proxmox VE). VMs only: balloon (MiB), agent, sockets, cpu (model; replaces any flags), machine, bios (seabios|ovmf), ostype, numa, tablet, hotplug (list, [] = off). Containers only: swap (MiB), features {nesting}, merged into the existing flags: other flags already set on the container (keyctl, fuse, mknod, mount, ...) are kept, false removes nesting. Enabling nesting widens what the container may do on the host (the result then has security_notes) and needs VM.Allocate. `delete` resets balloon, description, tags, onboot, cpulimit, startup, agent, sockets, cpu, machine, bios, numa, tablet or hotplug. Returns a diff {key:{from,to}}. Pass the `digest` from pve_guest_config to make sure nobody changed the config in between; otherwise the current digest is used. dry_run:true only shows the diff. Changes Proxmox cannot hot-plug stay pending until the next reboot.',
  risk: 'write',
  input: z.object({
    ...guestArgs,
    changes: z
      .object({
        cores: z
          .number()
          .int()
          .min(1)
          .max(8192)
          .optional()
          .describe('CPU cores (per socket for VMs).'),
        memory: z
          .number()
          .int()
          .min(16)
          .max(64 * 1024 * 1024)
          .optional()
          .describe('Memory in MiB.'),
        name: dnsName.optional().describe('VM name / container hostname.'),
        description: z.string().max(8192).optional().describe('Notes shown in the Proxmox UI.'),
        tags: z.array(tagSchema).max(32).optional().describe('Replaces all tags.'),
        onboot: z.boolean().optional().describe('Start at node boot.'),
        cpulimit: z
          .number()
          .min(0)
          .max(8192)
          .optional()
          .describe('CPU time limit in cores (0 = unlimited).'),
        startup: startupSchema.optional(),
        // Enable only: the destructive tools refuse protected guests (refuseProtected), and a
        // write-risk tool must not be able to lift that guard.
        protection: z
          .literal(true)
          .optional()
          .describe(
            'Turn protection on: Proxmox VE then refuses to remove the guest or its disks, and the destructive tools of this gateway refuse the guest. Only true is accepted; protection can only be turned off in Proxmox VE itself.',
          ),

        swap: z
          .number()
          .int()
          .min(0)
          .max(64 * 1024 * 1024)
          .optional()
          .describe('Containers only: swap in MiB.'),
        features: lxcFeaturesSchema
          .optional()
          .describe(
            'Containers only: feature flags, merged into the existing ones (only the given sub-keys change; true enables, false disables). Each enabled flag widens what the container may do on the host kernel. Proxmox VE only lets root@pam (not an API token) change flags other than nesting, so those end in permission_denied with a normal API token; changing nesting on an unprivileged container needs VM.Allocate.',
          ),

        balloon: z
          .number()
          .int()
          .min(0)
          .max(64 * 1024 * 1024)
          .optional()
          .describe('VMs only: balloon target in MiB (0 disables ballooning).'),
        agent: z
          .boolean()
          .optional()
          .describe(
            'VMs only: enable the QEMU guest agent option (the agent must be installed in the guest). Other agent sub-options are kept.',
          ),
        sockets: z
          .number()
          .int()
          .min(1)
          .max(4)
          .optional()
          .describe('VMs only: CPU sockets (vCPUs = sockets × cores).'),
        cpu: z
          .string()
          .regex(CPU_TYPE_RE, 'Expected a CPU model name, e.g. host')
          .optional()
          .describe(
            'VMs only: emulated CPU model, e.g. host or x86-64-v2-AES. Replaces the whole cpu setting, including any CPU flags.',
          ),
        machine: z
          .string()
          .regex(MACHINE_RE, 'Expected a machine type, e.g. q35, pc or pc-q35-9.2+pve1')
          .optional()
          .describe(
            'VMs only: machine type, e.g. q35, pc, pc-i440fx-9.0 or pc-q35-9.2+pve1. Replaces the whole machine setting, including options such as viommu. The guest OS sees changed hardware.',
          ),
        bios: z
          .enum(['seabios', 'ovmf'])
          .optional()
          .describe(
            'VMs only: firmware (ovmf = UEFI). The installed OS must support it; ovmf also wants an EFI disk, which this tool cannot add.',
          ),
        ostype: z
          .enum(QEMU_OSTYPES)
          .optional()
          .describe('VMs only: guest OS family (l26 = Linux 2.6 or newer).'),
        numa: z
          .boolean()
          .optional()
          .describe('VMs only: NUMA emulation (needed for memory and CPU hotplug).'),
        tablet: z
          .boolean()
          .optional()
          .describe('VMs only: USB tablet device for absolute mouse positioning in the console.'),
        hotplug: z
          .array(z.enum(QEMU_HOTPLUG))
          .max(QEMU_HOTPLUG.length)
          .optional()
          .describe(
            'VMs only: device types that can be hot-plugged, e.g. ["network","disk","usb"]. Replaces the list; [] turns hotplug off. memory and cpu also need numa.',
          ),
      })
      .strict()
      .default({})
      .describe('Settings to change. Only these keys are accepted.'),
    delete: z
      .array(z.enum(DELETABLE))
      .max(DELETABLE.length)
      .optional()
      .describe('Settings to reset to their default.'),
    digest: z
      .string()
      .regex(/^[0-9a-f]{40,64}$/)
      .optional()
      .describe('Config digest from pve_guest_config.'),
    dry_run: dryRunArg,
  }),
  async run(args, ctx) {
    const g = await resolveGuest(ctx.client, args, ctx.signal);
    refuseForeignKeys(g, [
      ...Object.keys(args.changes).filter(
        (k) => args.changes[k as keyof typeof args.changes] !== undefined,
      ),
      ...(args.delete ?? []),
    ]);
    const overlap = (args.delete ?? []).filter((k) => k in args.changes);
    if (overlap.length) {
      throw new PveError(
        'invalid_argument',
        `Keys both changed and deleted: ${overlap.join(', ')}`,
      );
    }
    const config = await readConfig(ctx.client, g, ctx.signal);
    if (args.digest && config.digest && args.digest !== config.digest) {
      throw new PveError(
        'conflict',
        'The configuration changed since you read it (digest mismatch). Read it again with pve_guest_config.',
        { retryable: true, details: { current_digest: config.digest } },
      );
    }
    const diff: Record<string, { from: unknown; to: unknown }> = {};
    const params: Record<string, string | number | undefined> = {};
    const remove: string[] = [];
    let securityNotes: string[] = [];
    for (const key of CONFIG_KEYS) {
      const value = args.changes[key];
      if (value === undefined) continue;
      const k = pveKey(key, g);
      if (key === 'features') {
        // Merged, so setting nesting never drops other flags that are already set (keyctl=1 and the like).
        const merged = mergeLxcFeatures(config.features, value as LxcFeaturesInput);
        if (!merged.changed) continue;
        diff[key] = { from: config.features ?? null, to: merged.value ?? null };
        // PVE rejects an empty features string; no flag left means deleting the key.
        if (merged.value === undefined) remove.push(k);
        else params[k] = merged.value;
        securityNotes = lxcFeatureNotes(merged.widened);
        continue;
      }
      const { to, unchanged } = planChange(key, value, config[k]);
      if (unchanged) continue;
      diff[key] = { from: config[k] ?? null, to };
      params[k] = to;
    }
    const deletions = (args.delete ?? []).filter((k) => config[pveKey(k, g)] !== undefined);
    for (const key of deletions) {
      diff[key] = { from: config[pveKey(key, g)], to: null };
      remove.push(pveKey(key, g));
    }

    const base = { ...ident(g), name: configName(g, config), digest_before: config.digest };
    if (Object.keys(diff).length === 0) {
      return {
        ...base,
        changed: false,
        diff,
        message: 'Nothing to change; the values are already set.',
      };
    }
    const hints: string[] = [];
    if (params.bios === 'ovmf' && config.efidisk0 === undefined) {
      hints.push(
        'bios ovmf (UEFI) on a VM without an EFI disk (efidisk0): UEFI settings such as the boot order are not kept. Add an EFI disk in Proxmox VE; this tool cannot.',
      );
    }
    if (params.protection === 1) {
      hints.push(
        'Protection on means Proxmox VE refuses to remove the guest or its disks and the destructive tools of this gateway refuse it. Only Proxmox VE itself can turn the flag off again.',
      );
    }
    const extra = {
      security_notes: securityNotes.length ? securityNotes : undefined,
      hints: hints.length ? hints : undefined,
    };
    if (args.dry_run) {
      return compact({ ...base, dry_run: true, diff, ...extra, note: 'Nothing was changed.' });
    }

    await ctx.client.call('guestConfigUpdate', {
      ...at(g, ctx),
      params: {
        ...params,
        delete: remove.length ? remove.join(',') : undefined,
        digest: args.digest ?? config.digest,
      },
    });
    const after = await readConfig(ctx.client, g, ctx.signal).catch(() => undefined);
    return compact({
      ...base,
      changed: true,
      diff,
      ...extra,
      digest_after: after?.digest,
      note:
        g.status === 'running'
          ? 'Changes that cannot be applied live stay pending until the guest is rebooted (see pve_guest_config with current:true vs default).'
          : undefined,
    });
  },
});
