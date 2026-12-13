import { z } from 'zod';
import type { GuestType } from '../api.ts';
import { PveError } from '../errors.ts';
import {
  dnsNameSchema,
  nodeSchema,
  poolSchema,
  storageSchema,
  tagSchema,
  vmidSchema,
} from '../ids.ts';
import { finishTask, freeVmid, guestTypeSchema, pveTool } from '../kit.ts';
import {
  CPU_TYPE_RE,
  QEMU_OSTYPES,
  lxcFeatureNotes,
  lxcFeaturesSchema,
  mergeLxcFeatures,
  startupSchema,
} from '../options.ts';
import type { LxcFeatureMerge } from '../options.ts';
import { compact } from '../shape.ts';
import { waitArg } from '../tasks.ts';

/**
 * Creating guests. The tool builds every Proxmox option itself from a small set of validated
 * arguments; no argument is passed through as an option string. That keeps host paths (bind
 * mounts), hook scripts, raw QEMU arguments, passthrough devices and privileged containers out
 * of reach, whatever the caller sends.
 */

// `<storage>:iso/<file>` and `<storage>:vztmpl/<file>`. No comma or space: the value becomes part
// of a comma-separated option string.
const STORAGE = '[a-zA-Z][a-zA-Z0-9\\-_.]{0,98}[a-zA-Z0-9]';
const FILE = '[A-Za-z0-9][A-Za-z0-9._+-]{0,200}';
const ISO_RE = new RegExp(`^${STORAGE}:iso/${FILE}\\.(iso|img)$`, 'i');
const TEMPLATE_RE = new RegExp(`^${STORAGE}:vztmpl/${FILE}\\.tar(\\.(gz|xz|zst|bz2))?$`);
const BRIDGE_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,19}$/;
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = `${OCTET}(?:\\.${OCTET}){3}`;
const IPV4_RE = new RegExp(`^${IPV4}$`);
const IPV4_CIDR_RE = new RegExp(`^${IPV4}/(?:3[0-2]|[12]?\\d)$`);
const SSH_KEY_RE =
  /^(ssh-(rsa|ed25519|dss)|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com) [A-Za-z0-9+/]+={0,3}( [\x20-\x7e]{0,200})?$/;

const QEMU_ONLY = ['iso', 'ostype', 'bios', 'cpu_type', 'guest_agent'] as const;
const LXC_ONLY = [
  'template',
  'ssh_public_keys',
  'swap_mb',
  'ip',
  'gateway',
  'nesting',
  'features',
] as const;

const input = z.object({
  type: guestTypeSchema.describe('qemu = virtual machine (KVM), lxc = container.'),
  node: nodeSchema.describe('Node to create the guest on (see pve_node_list).'),
  vmid: vmidSchema.optional().describe('Id for the new guest; default: next free id.'),
  name: dnsNameSchema.describe('VM name / container hostname.'),
  storage: storageSchema.describe(
    'Storage for the disk: needs content "images" for a VM, "rootdir" for a container (see pve_storage_list).',
  ),
  disk_gb: z
    .number()
    .int()
    .min(1)
    .max(65_536)
    .optional()
    .describe('Size of the disk in GiB (default: VM 32, container 8).'),
  cores: z.number().int().min(1).max(8192).optional().describe('CPU cores (default 1).'),
  memory_mb: z
    .number()
    .int()
    .min(16)
    .max(64 * 1024 * 1024)
    .optional()
    .describe('Memory in MiB (default: VM 2048, container 512).'),
  bridge: z
    .string()
    .regex(BRIDGE_RE, 'Expected a bridge or vnet name, e.g. vmbr0')
    .optional()
    .describe('Bridge or SDN vnet of the network device (default vmbr0; see pve_network_list).'),
  vlan: z.number().int().min(1).max(4094).optional().describe('VLAN tag of the network device.'),
  description: z.string().max(8192).optional().describe('Notes shown in the Proxmox UI.'),
  tags: z.array(tagSchema).max(32).optional().describe('Tags of the new guest.'),
  pool: poolSchema.optional().describe('Add the guest to this resource pool.'),
  onboot: z.boolean().optional().describe('Start at node boot (default false).'),
  startup: startupSchema.optional(),
  protection: z
    .boolean()
    .optional()
    .describe(
      "Protect the guest (default false): blocks removing the guest and its disks; this gateway's destructive tools refuse protected guests. Protection can only be removed in Proxmox VE itself (pve_guest_config_update can only turn it on).",
    ),
  start: z.boolean().optional().describe('Start the guest after creating it (default false).'),

  iso: z
    .string()
    .regex(ISO_RE, 'Expected <storage>:iso/<file>.iso')
    .optional()
    .describe(
      'VM only: installation image for the CD drive, e.g. local:iso/debian-13.iso (see pve_storage_content with content "iso"). Without it the VM has an empty disk and nothing to boot.',
    ),
  ostype: z
    .enum(QEMU_OSTYPES)
    .optional()
    .describe('VM only: guest OS family (default l26 = Linux 2.6 or newer).'),
  bios: z
    .enum(['seabios', 'ovmf'])
    .optional()
    .describe('VM only: firmware (default seabios; ovmf = UEFI, adds an EFI disk).'),
  cpu_type: z
    .string()
    .regex(CPU_TYPE_RE, 'Expected a CPU model name, e.g. host')
    .optional()
    .describe('VM only: emulated CPU model, e.g. host or x86-64-v2-AES (default x86-64-v2-AES).'),
  guest_agent: z
    .boolean()
    .optional()
    .describe('VM only: enable the QEMU guest agent option (the agent must be installed inside).'),

  template: z
    .string()
    .regex(TEMPLATE_RE, 'Expected <storage>:vztmpl/<file>.tar.zst')
    .optional()
    .describe(
      'Container only, required there: OS template, e.g. local:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst (see pve_storage_content with content "vztmpl").',
    ),
  ssh_public_keys: z
    .array(z.string().regex(SSH_KEY_RE, 'Expected an OpenSSH public key line'))
    .min(1)
    .max(20)
    .optional()
    .describe(
      'Container only: public keys for root. No password is set, so without a key the container is only reachable from the node (pct enter).',
    ),
  swap_mb: z
    .number()
    .int()
    .min(0)
    .max(64 * 1024 * 1024)
    .optional()
    .describe('Container only: swap in MiB (default 512).'),
  ip: z
    .union([z.literal('dhcp'), z.string().regex(IPV4_CIDR_RE, 'Expected dhcp or address/prefix')])
    .optional()
    .describe('Container only: IPv4 address as address/prefix, or dhcp (default dhcp).'),
  gateway: z
    .string()
    .regex(IPV4_RE, 'Expected an IPv4 address')
    .optional()
    .describe('Container only: IPv4 gateway (with a static ip).'),
  nesting: z
    .boolean()
    .optional()
    .describe(
      'Container only: shorthand for features.nesting (allow nesting, needed by systemd in many current templates).',
    ),
  features: lxcFeaturesSchema
    .optional()
    .describe(
      'Container only: feature flags of the new container, e.g. {"nesting":true}. true enables nesting; false or leaving it out keeps it off. Nesting widens what the container may do on the host kernel.',
    ),

  dry_run: z
    .boolean()
    .optional()
    .describe('Only check and show what would be created; change nothing (default false).'),
  wait_seconds: waitArg,
});

type Args = z.infer<typeof input>;
type Params = Record<string, string | number | boolean | undefined>;

function refuseForeignArgs(args: Args): void {
  const [foreign, label] =
    args.type === 'qemu'
      ? ([LXC_ONLY, 'only supported for containers (type lxc)'] as const)
      : ([QEMU_ONLY, 'only supported for VMs (type qemu)'] as const);
  const given = foreign.filter((k) => args[k] !== undefined);
  if (given.length) {
    throw new PveError('invalid_argument', `${given.join(', ')}: ${label}.`, {
      details: { fields: Object.fromEntries(given.map((k) => [k, label])) },
    });
  }
}

function netOptions(args: Args): string {
  return `bridge=${args.bridge ?? 'vmbr0'}${args.vlan !== undefined ? `,tag=${args.vlan}` : ''}`;
}

function common(args: Args, vmid: number): Params {
  return {
    vmid,
    cores: args.cores ?? 1,
    description: args.description,
    tags: args.tags?.length ? args.tags.join(';') : undefined,
    onboot: args.onboot,
    startup: args.startup,
    // Only ever turned on: an explicit protection=0 would be noise in the request.
    protection: args.protection ? true : undefined,
    start: args.start,
    pool: args.pool,
  };
}

function qemuParams(args: Args, vmid: number): Params {
  const disk = args.disk_gb ?? 32;
  return {
    ...common(args, vmid),
    name: args.name,
    memory: args.memory_mb ?? 2048,
    ostype: args.ostype ?? 'l26',
    cpu: args.cpu_type ?? 'x86-64-v2-AES',
    bios: args.bios,
    efidisk0: args.bios === 'ovmf' ? `${args.storage}:1,efitype=4m,pre-enrolled-keys=1` : undefined,
    scsihw: 'virtio-scsi-single',
    scsi0: `${args.storage}:${disk},iothread=1`,
    ide2: args.iso ? `${args.iso},media=cdrom` : undefined,
    net0: `virtio,${netOptions(args)}`,
    boot: args.iso ? 'order=scsi0;ide2;net0' : 'order=scsi0;net0',
    agent: args.guest_agent ? '1' : undefined,
  };
}

/** `nesting` is sugar for `features.nesting`; both may be given only when they agree. */
function lxcFeatures(args: Args): LxcFeatureMerge {
  const features = { ...args.features };
  if (args.nesting !== undefined) {
    if (features.nesting !== undefined && features.nesting !== args.nesting) {
      throw new PveError(
        'invalid_argument',
        'nesting contradicts features.nesting; give only features.nesting.',
        { details: { fields: { nesting: 'contradicts features.nesting' } } },
      );
    }
    features.nesting = args.nesting;
  }
  return mergeLxcFeatures(undefined, features);
}

function lxcParams(args: Args, vmid: number): Params {
  if (!args.template) {
    throw new PveError('invalid_argument', 'template is required for containers (type lxc).', {
      details: { fields: { template: 'required for type lxc' } },
    });
  }
  const ip = args.ip ?? 'dhcp';
  if (args.gateway !== undefined && ip === 'dhcp') {
    throw new PveError('invalid_argument', 'gateway needs a static ip (address/prefix).', {
      details: { fields: { gateway: 'only with a static ip' } },
    });
  }
  return {
    ...common(args, vmid),
    hostname: args.name,
    ostemplate: args.template,
    memory: args.memory_mb ?? 512,
    swap: args.swap_mb ?? 512,
    rootfs: `${args.storage}:${args.disk_gb ?? 8}`,
    net0: `name=eth0,${netOptions(args)},ip=${ip}${args.gateway ? `,gw=${args.gateway}` : ''}`,
    // Always unprivileged: root inside the container is not root on the node.
    unprivileged: true,
    features: lxcFeatures(args).value,
    'ssh-public-keys': args.ssh_public_keys?.join('\n'),
  };
}

function plan(args: Args, type: GuestType, vmid: number, params: Params) {
  return compact({
    vmid,
    node: args.node,
    type,
    name: args.name,
    vmid_source: args.vmid !== undefined ? 'given (verified free)' : 'next free id',
    cores: params.cores,
    memory_mb: params.memory,
    swap_mb: params.swap,
    storage: args.storage,
    disk_gb: args.disk_gb ?? (type === 'qemu' ? 32 : 8),
    bridge: args.bridge ?? 'vmbr0',
    vlan: args.vlan,
    iso: args.iso,
    template: args.template,
    firmware: type === 'qemu' ? (args.bios ?? 'seabios') : undefined,
    cpu_type: params.cpu,
    ip: type === 'lxc' ? (args.ip ?? 'dhcp') : undefined,
    gateway: args.gateway,
    unprivileged: type === 'lxc' ? true : undefined,
    features: params.features,
    ssh_public_keys: args.ssh_public_keys?.length,
    pool: args.pool,
    tags: args.tags,
    onboot: args.onboot,
    startup: args.startup,
    protection: args.protection || undefined,
    start: args.start ?? false,
  });
}

/** Notes on what the enabled LXC feature flags allow; [] when none widens anything. */
function securityNotes(args: Args): string[] {
  return args.type === 'lxc' ? lxcFeatureNotes(lxcFeatures(args).widened) : [];
}

function hints(args: Args, type: GuestType): string[] {
  const out: string[] = [];
  if (type === 'qemu' && !args.iso) {
    out.push(
      'No iso given: the VM has an empty disk and no installation medium. Attach one in Proxmox VE before the first start.',
    );
  }
  if (type === 'qemu' && args.iso) {
    out.push('The operating system is installed through the VM console in Proxmox VE.');
  }
  if (type === 'lxc' && !args.ssh_public_keys) {
    out.push(
      'No ssh_public_keys given and no password is set: the container is only reachable from the node (pct enter).',
    );
  }
  return out;
}

export const guestCreate = pveTool({
  name: 'pve_guest_create',
  title: 'Create guest',
  description:
    'Creates a new VM (type qemu, KVM) or container (type lxc) on a node and waits for the task. VM: one VirtIO SCSI disk of disk_gb on `storage`, one VirtIO network device on `bridge`, optionally an installation `iso` in the CD drive. Container: always unprivileged, root disk of disk_gb on `storage`, created from an OS `template` (required), network eth0 with dhcp or a static `ip`, root access through `ssh_public_keys`, optional `features` ({nesting}; `nesting` is a shorthand for features.nesting). Nesting widens what the container may do on the host kernel. Both types: `onboot` (start at node boot), `startup` (boot order and delays, e.g. order=1,up=30) and `protection` (blocks removal; can only be lifted in Proxmox VE itself). Without vmid the next free id is taken. Use dry_run:true to see the resolved id and settings without creating anything. Find node, storage, bridge, iso and template with pve_node_list, pve_storage_list, pve_network_list and pve_storage_content. The guest is not started unless start:true. Returns the task outcome plus the settings used. To copy an existing guest or template use pve_guest_clone instead.',
  risk: 'write',
  input,
  async run(args, ctx) {
    refuseForeignArgs(args);
    // Argument errors first, before anything is asked of the cluster.
    if (args.type === 'lxc') lxcParams(args, 0);
    const vmid = await freeVmid(ctx, args.vmid, 'vmid');
    const params = args.type === 'qemu' ? qemuParams(args, vmid) : lxcParams(args, vmid);
    const summary = plan(args, args.type, vmid, params);
    const notes = hints(args, args.type);
    const security = securityNotes(args);
    const extra = {
      hints: notes.length ? notes : undefined,
      security_notes: security.length ? security : undefined,
    };
    if (args.dry_run) {
      return compact({
        dry_run: true,
        ...summary,
        ...extra,
        note: 'Nothing was changed. The id is only checked now and may be taken before the real call.',
      });
    }
    const upid = await ctx.client.call<string>('guestCreate', {
      type: args.type,
      path: { node: args.node },
      params,
      signal: ctx.signal,
      log: ctx.log,
    });
    return finishTask(ctx, upid, args.wait_seconds, compact({ ...summary, ...extra }));
  },
});
