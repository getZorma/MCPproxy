import { createHash } from 'node:crypto';
import { createServer } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { createTestCertificates } from '@zorma/connector-sdk/testing';
import type { TestCertificates } from '@zorma/connector-sdk/testing';
import type { UpstreamTls } from '@zorma/connector-sdk';
import { schemaParamName } from '../api.ts';
import schemaFixture from '../fixtures/pve-api-schema.json' with { type: 'json' };
import type { PermissionMap } from '../permissions.ts';

/**
 * In-process, stateful fake of the Proxmox VE API over HTTPS for tests (unit, gateway, e2e).
 * It validates every request against the pinned API schema fixture (unknown endpoints → 501,
 * unknown parameters → 400), checks `PVEAPIToken` authentication and token privileges, keeps
 * guests, snapshots, storages and tasks in memory (tasks go from running to stopped after
 * `taskDurationMs`), and supports error injection. Never use it outside tests.
 */

export type FakeGuestType = 'qemu' | 'lxc';

export interface FakeSnapshot {
  name: string;
  description?: string;
  snaptime: number;
  parent?: string;
  vmstate?: number;
}

export interface FakeGuest {
  vmid: number;
  type: FakeGuestType;
  node: string;
  status: 'running' | 'stopped';
  config: Record<string, string | number>;
  snapshots: FakeSnapshot[];
  /** Snapshot the current state is based on. */
  parent?: string;
  lock?: string;
  startedAt?: number;
  agent?: { osinfo: Record<string, unknown>; interfaces: unknown[] };
}

export interface FakeGuestSeed {
  vmid: number;
  type: FakeGuestType;
  node: string;
  name: string;
  status?: 'running' | 'stopped';
  config?: Record<string, string | number>;
  snapshots?: FakeSnapshot[];
  protection?: boolean;
  template?: boolean;
  tags?: string[];
  agent?: FakeGuest['agent'];
}

export interface FakeVolume {
  volid: string;
  content: string;
  format: string;
  size: number;
  vmid?: number;
  ctime: number;
  notes?: string;
  protected?: number;
}

export interface FakeStorage {
  storage: string;
  type: string;
  content: string;
  shared: boolean;
  /** Nodes the storage is available on (default all). */
  nodes?: string[];
  total: number;
  used: number;
  volumes: FakeVolume[];
}

export interface FakeTask {
  upid: string;
  node: string;
  type: string;
  id: string;
  user: string;
  starttime: number;
  /** Wall-clock ms when it finishes. */
  endsAt: number;
  status: 'running' | 'stopped';
  exitstatus?: string;
  endtime?: number;
  log: string[];
  fail?: string;
  effect?: () => void;
  vmid?: number;
}

export interface FakeToken {
  secret: string;
  /** Effective permissions; undefined = every privilege everywhere. */
  permissions?: PermissionMap;
}

export interface FakeErrorRule {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Matched against the API path after `/api2/json`, e.g. `/nodes/pve1/qemu/100/status/start`. */
  path?: string | RegExp;
  status: number;
  message?: string;
  /** Per-parameter errors for 400 answers. */
  errors?: Record<string, string>;
  /** How many requests it applies to (default 1, `Infinity` for all). */
  times?: number;
  /** Delay before answering. */
  delayMs?: number;
}

export interface FakeTaskFailure {
  /** Task type, e.g. `qmstart`, `vzdump`. */
  type: string;
  exitstatus: string;
  times?: number;
}

export interface FakePveOptions {
  /** PVE release, e.g. `9.1` (default) or `8.4`. */
  release?: string;
  nodes?: string[];
  clusterName?: string | null;
  guests?: FakeGuestSeed[];
  storages?: FakeStorage[];
  tokens?: Record<string, FakeToken>;
  /** How long tasks run (default 30 ms). */
  taskDurationMs?: number;
  certificates?: TestCertificates;
}

export const FAKE_TOKEN_ID = 'automation@pve!mcp';
export const FAKE_TOKEN_SECRET = '0b6bd0a7-2f4d-4c55-9a41-000000000001';

export const ALL_PRIVILEGES = [
  'Datastore.Allocate',
  'Datastore.AllocateSpace',
  'Datastore.AllocateTemplate',
  'Datastore.Audit',
  'Group.Allocate',
  'Mapping.Audit',
  'Mapping.Modify',
  'Mapping.Use',
  'Permissions.Modify',
  'Pool.Allocate',
  'Pool.Audit',
  'Realm.Allocate',
  'Realm.AllocateUser',
  'SDN.Allocate',
  'SDN.Audit',
  'SDN.Use',
  'Sys.AccessNetwork',
  'Sys.Audit',
  'Sys.Console',
  'Sys.Incoming',
  'Sys.Modify',
  'Sys.PowerMgmt',
  'Sys.Syslog',
  'User.Modify',
  'VM.Allocate',
  'VM.Audit',
  'VM.Backup',
  'VM.Clone',
  'VM.Config.CDROM',
  'VM.Config.CPU',
  'VM.Config.Cloudinit',
  'VM.Config.Disk',
  'VM.Config.HWType',
  'VM.Config.Memory',
  'VM.Config.Network',
  'VM.Config.Options',
  'VM.Console',
  'VM.GuestAgent.Audit',
  'VM.GuestAgent.FileRead',
  'VM.GuestAgent.FileSystemMgmt',
  'VM.GuestAgent.FileWrite',
  'VM.GuestAgent.Unrestricted',
  'VM.Migrate',
  'VM.PowerMgmt',
  'VM.Replicate',
  'VM.Snapshot',
  'VM.Snapshot.Rollback',
];

/** Read-and-operate role suitable for the gateway (no Permissions.Modify, Sys.Console …). */
export const OPERATOR_PERMISSIONS: PermissionMap = {
  '/': { 'Sys.Audit': 1 },
  '/nodes': { 'Sys.Audit': 1 },
  '/storage': { 'Datastore.Audit': 1, 'Datastore.AllocateSpace': 1 },
  '/sdn/zones': { 'SDN.Use': 1 },
  '/vms': Object.fromEntries(
    [
      'VM.Audit',
      'VM.PowerMgmt',
      'VM.Snapshot',
      'VM.Snapshot.Rollback',
      'VM.Backup',
      'VM.Clone',
      'VM.Allocate',
      'VM.Migrate',
      'VM.Config.CPU',
      'VM.Config.Memory',
      'VM.Config.Options',
      'VM.Config.Disk',
      'VM.Config.Network',
      'VM.Config.HWType',
      'VM.Config.CDROM',
      'VM.GuestAgent.Audit',
    ].map((p) => [p, 1]),
  ),
};

interface SchemaParam {
  type?: string;
  optional?: number;
  enum?: string[];
  minimum?: number;
  maximum?: number;
}
type SchemaEndpoints = Record<string, Record<string, { parameters: Record<string, SchemaParam> }>>;
const SCHEMA = (schemaFixture as { endpoints: SchemaEndpoints }).endpoints;
const SCHEMA_PATTERNS = Object.keys(SCHEMA).map((template) => ({
  template,
  re: new RegExp(`^${template.replace(/\{(\w+)\}/g, '(?<$1>[^/]+)')}$`),
}));

/** Stands in for a `/` inside a path segment while a path is matched. */
const SLASH = '\u0001';

class HttpError extends Error {
  readonly status: number;
  readonly errors: Record<string, string> | undefined;
  constructor(status: number, message: string, errors?: Record<string, string>) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

const now = () => Math.floor(Date.now() / 1000);
const hex8 = (n: number) => n.toString(16).toUpperCase().padStart(8, '0');

function seedGuest(s: FakeGuestSeed): FakeGuest {
  const base: Record<string, string | number> =
    s.type === 'qemu'
      ? {
          name: s.name,
          cores: 2,
          sockets: 1,
          memory: 4096,
          ostype: 'l26',
          scsihw: 'virtio-scsi-single',
          scsi0: `local-lvm:vm-${s.vmid}-disk-0,iothread=1,size=32G`,
          ide2: 'none,media=cdrom',
          net0: `virtio=BC:24:11:00:${(s.vmid % 256).toString(16).padStart(2, '0')}:01,bridge=vmbr0`,
          boot: 'order=scsi0;net0',
          agent: '1',
          vmgenid: '00000000-0000-4000-8000-000000000000',
        }
      : {
          hostname: s.name,
          cores: 1,
          memory: 512,
          swap: 512,
          ostype: 'debian',
          arch: 'amd64',
          rootfs: `local-lvm:subvol-${s.vmid}-disk-0,size=8G`,
          net0: 'name=eth0,bridge=vmbr0,ip=dhcp',
          unprivileged: 1,
        };
  const config = { ...base, ...s.config };
  if (s.protection) config.protection = 1;
  if (s.template) config.template = 1;
  if (s.tags) config.tags = s.tags.join(';');
  const snapshots = s.snapshots ?? [];
  return {
    vmid: s.vmid,
    type: s.type,
    node: s.node,
    status: s.status ?? 'stopped',
    config,
    snapshots,
    parent: snapshots.at(-1)?.name,
    startedAt: s.status === 'running' ? Date.now() - 3_600_000 : undefined,
    agent: s.agent,
  };
}

export function defaultGuests(): FakeGuestSeed[] {
  const day = now() - 86_400;
  return [
    {
      vmid: 100,
      type: 'qemu',
      node: 'pve1',
      name: 'web01',
      status: 'running',
      tags: ['prod', 'web'],
      config: {
        description: 'Public web server',
        cipassword: '$5$fakehash$doesnotmatter',
        ciuser: 'admin',
        onboot: 1,
      },
      snapshots: [{ name: 'before_upgrade', description: 'pre upgrade', snaptime: day }],
      agent: {
        osinfo: {
          name: 'Debian GNU/Linux',
          'pretty-name': 'Debian GNU/Linux 13 (trixie)',
          id: 'debian',
          version: '13 (trixie)',
          'kernel-release': '6.12.0-1-amd64',
          machine: 'x86_64',
        },
        interfaces: [
          {
            name: 'lo',
            'hardware-address': '00:00:00:00:00:00',
            'ip-addresses': [{ 'ip-address': '127.0.0.1', prefix: 8, 'ip-address-type': 'ipv4' }],
          },
          {
            name: 'ens18',
            'hardware-address': 'bc:24:11:00:64:01',
            'ip-addresses': [
              { 'ip-address': '192.0.2.100', prefix: 24, 'ip-address-type': 'ipv4' },
            ],
          },
        ],
      },
    },
    { vmid: 101, type: 'qemu', node: 'pve1', name: 'db01', status: 'stopped', protection: true },
    { vmid: 102, type: 'qemu', node: 'pve2', name: 'tmpl-debian', template: true },
    {
      vmid: 200,
      type: 'lxc',
      node: 'pve2',
      name: 'cache01',
      status: 'running',
      tags: ['prod'],
    },
    { vmid: 201, type: 'lxc', node: 'pve2', name: 'scratch', status: 'stopped' },
  ];
}

export function defaultStorages(): FakeStorage[] {
  const t = now() - 7_200;
  return [
    {
      storage: 'local',
      type: 'dir',
      content: 'iso,vztmpl,backup',
      shared: false,
      total: 100 * 2 ** 30,
      used: 20 * 2 ** 30,
      volumes: [
        {
          volid: 'local:iso/debian-13.iso',
          content: 'iso',
          format: 'iso',
          size: 700 * 2 ** 20,
          ctime: t,
        },
        {
          volid: 'local:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst',
          content: 'vztmpl',
          format: 'tzst',
          size: 130 * 2 ** 20,
          ctime: t,
        },
      ],
    },
    {
      storage: 'local-lvm',
      type: 'lvmthin',
      content: 'images,rootdir',
      shared: false,
      total: 500 * 2 ** 30,
      used: 120 * 2 ** 30,
      volumes: [
        {
          volid: 'local-lvm:vm-100-disk-0',
          content: 'images',
          format: 'raw',
          size: 32 * 2 ** 30,
          vmid: 100,
          ctime: t,
        },
      ],
    },
    {
      storage: 'backup-nfs',
      type: 'nfs',
      content: 'backup',
      shared: true,
      total: 2 * 2 ** 40,
      used: 2 ** 40,
      volumes: [
        {
          volid: 'backup-nfs:backup/vzdump-qemu-100-2026_12_10-02_00_00.vma.zst',
          content: 'backup',
          format: 'vma.zst',
          size: 5 * 2 ** 30,
          vmid: 100,
          ctime: t - 86_400,
          notes: 'web01',
        },
        {
          volid: 'backup-nfs:backup/vzdump-lxc-200-2026_12_10-02_10_00.tar.zst',
          content: 'backup',
          format: 'tar.zst',
          size: 2 ** 30,
          vmid: 200,
          ctime: t - 85_800,
          notes: 'cache01',
        },
      ],
    },
  ];
}

function digestOf(g: FakeGuest): string {
  const lines = Object.entries(g.config)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}: ${v}`);
  for (const s of g.snapshots) lines.push(`[${s.name}]`);
  if (g.lock) lines.push(`lock: ${g.lock}`);
  return createHash('sha1').update(lines.join('\n')).digest('hex');
}

/**
 * VM.Config.* privilege of a config key, as pve-container (`check_ct_modify_config_perm`) and
 * qemu-server (its option groups) check it on create and on a config change. `features` is
 * handled apart (see `#checkFeatures`); unlisted keys need VM.Config.Options, as in Proxmox.
 */
const OPTION_PRIVS: [RegExp, string][] = [
  [/^(scsi|virtio|sata|efidisk|rootfs|mp)\d*$/, 'VM.Config.Disk'],
  [/^(cores|cpu|cpulimit|cpuunits|sockets|vcpus|numa|affinity)$/, 'VM.Config.CPU'],
  [/^(memory|swap|balloon|shares)$/, 'VM.Config.Memory'],
  // pve-container counts a container's hostname and DNS settings as network configuration.
  [/^(net\d+|hostname|nameserver|searchdomain)$/, 'VM.Config.Network'],
  [/^(scsihw|machine|vga|tablet|hotplug|acpi|kvm|smbios1|watchdog)$/, 'VM.Config.HWType'],
];

function optionPrivilege(key: string): string {
  return OPTION_PRIVS.find(([re]) => re.test(key))?.[1] ?? 'VM.Config.Options';
}

/** Values that stay strings in the stored config even when they look like a number or boolean. */
const STRING_KEYS = new Set([
  'name',
  'hostname',
  'description',
  'tags',
  'agent',
  'features',
  'startup',
  'cpu',
  'machine',
  'hotplug',
]);

function storedValue(key: string, value: string): string | number {
  if (STRING_KEYS.has(key)) return value;
  if (/^\d+$/.test(value)) return Number(value);
  if (value === 'true' || value === 'false') return Number(value === 'true');
  return value;
}

const FEATURE_FLAGS = ['nesting', 'keyctl', 'fuse', 'mknod', 'force_rw_sys'];

/**
 * Parses an LXC `features` string (`nesting=1,mount=nfs;cifs`) into flag → value, like
 * pve-container's format check; unknown keys or bad values are a 400 on the `features` field.
 */
function parseFeatures(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const text = value === undefined ? '' : String(value);
  for (const part of text.split(',').filter(Boolean)) {
    const [key, val, ...rest] = part.split('=');
    const ok =
      rest.length === 0 &&
      val !== undefined &&
      !(key! in out) &&
      (FEATURE_FLAGS.includes(key!)
        ? /^[01]$/.test(val)
        : key === 'mount' && /^[A-Za-z0-9_]+(;[A-Za-z0-9_]+)*$/.test(val));
    if (!ok) {
      throw new HttpError(400, 'Parameter verification failed.', {
        features: `invalid format - '${part}' is not a valid feature flag`,
      });
    }
    out[key!] = val;
  }
  return out;
}

/** `[[order=]N][,up=N][,down=N]` (pve-startup-order); anything else is a 400. */
function checkStartup(value: string): void {
  const seen = new Set<string>();
  const parts = value.split(',');
  const ok = parts.every((part) => {
    const kind = /^(order=)?\d+$/.test(part)
      ? 'order'
      : /^(up|down)=\d+$/.test(part)
        ? part.split('=')[0]!
        : undefined;
    if (!kind || seen.has(kind)) return false;
    seen.add(kind);
    return true;
  });
  if (!ok) {
    throw new HttpError(400, 'Parameter verification failed.', {
      startup: `value does not match the regex pattern - '${value}'`,
    });
  }
}

/** Effective privilege check with inheritance through propagating ancestors. */
/** Storages of the guest's disks (`scsi0: local-lvm:vm-100-disk-0,…`), or the clone target. */
function guestStorages(config: Record<string, unknown>, target: unknown): string[] {
  if (typeof target === 'string' && target) return [target];
  const found = new Set<string>();
  for (const [key, value] of Object.entries(config)) {
    if (!/^(scsi|virtio|sata|ide|efidisk|tpmstate|rootfs|mp)\d*$/.test(key)) continue;
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*):/.exec(String(value));
    if (match && !String(value).includes('media=cdrom')) found.add(match[1]!);
  }
  return [...found];
}

/** Bridges of the guest's network devices (`net0: virtio=…,bridge=vmbr0`). */
function guestBridges(config: Record<string, unknown>): string[] {
  const found = new Set<string>();
  for (const [key, value] of Object.entries(config)) {
    if (!/^net\d+$/.test(key)) continue;
    const match = /(?:^|,)bridge=([^,]+)/.exec(String(value));
    if (match) found.add(match[1]!);
  }
  return [...found];
}

function permitted(perms: PermissionMap | undefined, path: string, privs: string[]): boolean {
  if (!perms) return true;
  const parts = path.split('/').filter(Boolean);
  for (let i = parts.length; i >= 0; i--) {
    const p = `/${parts.slice(0, i).join('/')}`;
    const entry = perms[p];
    if (!entry) continue;
    for (const priv of privs) {
      const v = entry[priv];
      if (v !== undefined && v !== false && (i === parts.length || v === 1 || v === true))
        return true;
    }
  }
  return false;
}

export class FakePve {
  readonly certificates: TestCertificates;
  readonly release: string;
  readonly version: string;
  readonly nodes: string[];
  readonly clusterName: string | null;
  readonly guests = new Map<number, FakeGuest>();
  readonly storages: FakeStorage[];
  readonly tasks = new Map<string, FakeTask>();
  readonly tokens: Record<string, FakeToken>;
  readonly backupJobs: Record<string, unknown>[];
  /** Every request seen: method, API path and parameters (never credentials). */
  readonly requests: { method: string; path: string; params: Record<string, string> }[] = [];
  taskDurationMs: number;
  /** Extra latency for every request. */
  latencyMs = 0;
  #rules: FakeErrorRule[] = [];
  #taskFailures: FakeTaskFailure[] = [];
  #server: Server;
  #pid = 4000;
  #url = '';

  constructor(options: FakePveOptions = {}) {
    this.certificates =
      options.certificates ?? createTestCertificates({ hosts: ['127.0.0.1', 'localhost'] });
    this.release = options.release ?? '9.1';
    this.version = `${this.release}.2`;
    this.nodes = options.nodes ?? ['pve1', 'pve2'];
    this.clusterName = options.clusterName === undefined ? 'lab' : options.clusterName;
    for (const seed of options.guests ?? defaultGuests())
      this.guests.set(seed.vmid, seedGuest(seed));
    this.storages = options.storages ?? defaultStorages();
    this.tokens = options.tokens ?? { [FAKE_TOKEN_ID]: { secret: FAKE_TOKEN_SECRET } };
    this.taskDurationMs = options.taskDurationMs ?? 30;
    this.backupJobs = [
      {
        id: 'backup-daily',
        type: 'vzdump',
        enabled: 1,
        schedule: '02:00',
        storage: 'backup-nfs',
        vmid: '100,200',
        mode: 'snapshot',
        compress: 'zstd',
        comment: 'nightly',
      },
    ];
    this.#server = createServer(
      { cert: this.certificates.leaf.certPem, key: this.certificates.leaf.keyPem },
      (req, res) => void this.#handle(req, res),
    );
  }

  /** `https://127.0.0.1:<port>` */
  get url(): string {
    return this.#url;
  }

  get caPem(): string {
    return this.certificates.ca.certPem;
  }

  get fingerprintSha256(): string {
    return this.certificates.leaf.fingerprintSha256;
  }

  /** `UpstreamTls` that trusts this server in the given mode. */
  tls(mode: UpstreamTls['mode'] = 'custom_ca'): UpstreamTls {
    if (mode === 'custom_ca') return { mode, caPem: this.caPem };
    if (mode === 'pinned') return { mode, fingerprintSha256: this.fingerprintSha256 };
    return { mode };
  }

  async listen(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    this.#url = `https://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  /** Makes matching requests fail. Rules are checked in order; each applies `times` times. */
  injectError(rule: FakeErrorRule): void {
    this.#rules.push({ times: 1, ...rule });
  }

  /** Makes the next task(s) of a type finish with this exit status. */
  failTask(failure: FakeTaskFailure): void {
    this.#taskFailures.push({ times: 1, ...failure });
  }

  clearInjections(): void {
    this.#rules = [];
    this.#taskFailures = [];
  }

  guest(vmid: number): FakeGuest | undefined {
    this.#tick();
    return this.guests.get(vmid);
  }

  digest(vmid: number): string {
    return digestOf(this.guests.get(vmid)!);
  }

  /** Completes all tasks that are due. */
  #tick(): void {
    const t = Date.now();
    for (const task of this.tasks.values()) {
      if (task.status === 'running' && t >= task.endsAt) this.#finish(task);
    }
  }

  #finish(task: FakeTask): void {
    task.status = 'stopped';
    task.endtime = now();
    if (task.vmid !== undefined) {
      const g = this.guests.get(task.vmid);
      if (g?.lock && g.lock !== 'destroyed') delete g.lock;
    }
    if (task.fail) {
      task.exitstatus = task.fail;
      task.log.push(`TASK ERROR: ${task.fail}`);
    } else {
      task.effect?.();
      task.exitstatus = 'OK';
      task.log.push('TASK OK');
    }
  }

  #startTask(
    user: string,
    node: string,
    type: string,
    id: string,
    opts: {
      effect?: () => void;
      lock?: { vmid: number; kind: string };
      log?: string[];
      fail?: string;
    } = {},
  ): string {
    const starttime = now();
    const pid = this.#pid++;
    const upid = `UPID:${node}:${hex8(pid)}:${hex8(pid * 7)}:${hex8(starttime)}:${type}:${id}:${user}:`;
    const injected = this.#taskFailures.find((f) => f.type === type && (f.times ?? 1) > 0);
    if (injected) injected.times = (injected.times ?? 1) - 1;
    const vmid = opts.lock?.vmid ?? (/^\d+$/.test(id) ? Number(id) : undefined);
    if (opts.lock) {
      const g = this.guests.get(opts.lock.vmid);
      if (g) g.lock = opts.lock.kind;
    }
    const task: FakeTask = {
      upid,
      node,
      type,
      id,
      user,
      starttime,
      endsAt: Date.now() + this.taskDurationMs,
      status: 'running',
      log: [`starting ${type} ${id}`, ...(opts.log ?? [])],
      fail: opts.fail ?? injected?.exitstatus,
      effect: opts.effect,
      vmid,
    };
    this.tasks.set(upid, task);
    if (this.taskDurationMs <= 0) this.#finish(task);
    return upid;
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'https://fake.invalid');
      const method = (req.method ?? 'GET').toUpperCase();
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const params: Record<string, string> = Object.fromEntries(url.searchParams);
      if (raw) {
        const type = req.headers['content-type'] ?? '';
        if (type.includes('application/json')) {
          for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, unknown>))
            params[k] = String(v);
        } else {
          for (const [k, v] of new URLSearchParams(raw)) params[k] = v;
        }
      }
      if (!url.pathname.startsWith('/api2/json/')) throw new HttpError(404, 'Not found');
      // Decoded per segment, as pveproxy does: an encoded `/` (backup volume ids) stays inside
      // its segment while matching and is restored in the path variables and the request log.
      const path = url.pathname
        .slice('/api2/json'.length)
        .split('/')
        .map((seg) => decodeURIComponent(seg).replaceAll('/', SLASH))
        .join('/');
      this.requests.push({ method, path: path.replaceAll(SLASH, '/'), params });
      if (this.latencyMs) await new Promise((r) => setTimeout(r, this.latencyMs));

      const rule = this.#rules.find(
        (r) =>
          (r.times ?? 1) > 0 &&
          (!r.method || r.method === method) &&
          (!r.path || (typeof r.path === 'string' ? r.path === path : r.path.test(path))),
      );
      if (rule) {
        rule.times = (rule.times ?? 1) - 1;
        if (rule.delayMs) await new Promise((r) => setTimeout(r, rule.delayMs));
        throw new HttpError(
          rule.status,
          rule.message ?? `injected error ${rule.status}`,
          rule.errors,
        );
      }

      const tokenId = this.#authenticate(req.headers.authorization);
      const match = this.#match(method, path, params);
      this.#tick();
      const out = this.#route(method, match.template, match.vars, params, tokenId);
      const body = JSON.stringify(
        out.total === undefined ? { data: out.data } : { data: out.data, total: out.total },
      );
      res.writeHead(200, { 'content-type': 'application/json;charset=UTF-8' }).end(body);
    } catch (err) {
      const e =
        err instanceof HttpError
          ? err
          : new HttpError(500, err instanceof Error ? err.message : 'internal error');
      const reason =
        e.status === 400 ? 'Parameter verification failed.' : e.message.replace(/[\r\n]+/g, ' ');
      res.statusMessage = reason;
      res.writeHead(e.status, { 'content-type': 'application/json;charset=UTF-8' });
      res.end(
        JSON.stringify(
          e.errors ? { data: null, errors: e.errors } : { data: null, message: `${e.message}\n` },
        ),
      );
    }
  }

  #authenticate(header: string | undefined): string {
    const m = /^PVEAPIToken=([^=]+)=(.+)$/.exec(header ?? '');
    const token = m ? this.tokens[m[1]!] : undefined;
    if (!m || !token || token.secret !== m[2]) throw new HttpError(401, 'authentication failure');
    return m[1]!;
  }

  #match(method: string, path: string, params: Record<string, string>) {
    for (const { template, re } of SCHEMA_PATTERNS) {
      const m = re.exec(path);
      if (!m) continue;
      const def = SCHEMA[template]![method];
      if (!def) break;
      const vars = Object.fromEntries(
        Object.entries({ ...m.groups }).map(([k, v]) => [k, String(v).replaceAll(SLASH, '/')]),
      );
      const errors: Record<string, string> = {};
      for (const [name, value] of Object.entries(params)) {
        const p = def.parameters[schemaParamName(name)];
        if (!p)
          errors[name] =
            'property is not defined in schema and the schema does not allow additional properties';
        else if (p.enum && !p.enum.includes(value))
          errors[name] =
            `value '${value}' does not have a value in the enumeration '${p.enum.join(', ')}'`;
        else if ((p.type === 'integer' || p.type === 'number') && !/^-?\d+(\.\d+)?$/.test(value))
          errors[name] = `type check ('${p.type}') failed - got '${value}'`;
        else if (p.type === 'boolean' && !/^(0|1|true|false)$/.test(value))
          errors[name] = `type check ('boolean') failed - got '${value}'`;
      }
      for (const [name, p] of Object.entries(def.parameters)) {
        if (!p.optional && params[name] === undefined && vars[name] === undefined)
          errors[name] = 'property is missing and it is not optional';
      }
      if (Object.keys(errors).length)
        throw new HttpError(400, 'Parameter verification failed.', errors);
      return { template, vars };
    }
    throw new HttpError(501, `Method '${method} ${path}' not implemented`);
  }

  #perms(tokenId: string): PermissionMap | undefined {
    return this.tokens[tokenId]?.permissions;
  }

  #check(tokenId: string, path: string, ...privs: string[]): void {
    if (!permitted(this.#perms(tokenId), path, privs)) {
      throw new HttpError(403, `Permission check failed (${path}, ${privs.join(' | ')})`);
    }
  }

  #node(name: string): string {
    if (!this.nodes.includes(name))
      throw new HttpError(
        500,
        `hostname lookup '${name}' failed - failed to get address info for: ${name}: Name or service not known`,
      );
    return name;
  }

  #guest(vars: Record<string, string>, type: string): FakeGuest {
    const vmid = Number(vars.vmid);
    const g = this.guests.get(vmid);
    const node = this.#node(vars.node!);
    if (!g || g.node !== node || g.type !== type) {
      const dir = type === 'qemu' ? 'qemu-server' : 'lxc';
      throw new HttpError(
        500,
        `Configuration file 'nodes/${node}/${dir}/${vmid}.conf' does not exist`,
      );
    }
    return g;
  }

  /**
   * The `features` rule of `check_ct_modify_config_perm`: privileged containers → root only;
   * otherwise a changed nesting flag needs VM.Allocate and any other changed flag (or mount
   * list) is root only. `next` undefined = the key is deleted.
   */
  #checkFeatures(
    current: unknown,
    next: string | undefined,
    unprivileged: boolean,
    allocate: () => void,
  ): void {
    const old = parseFeatures(current);
    const now = next === undefined ? {} : parseFeatures(next);
    if (!unprivileged) {
      throw new HttpError(
        403,
        'changing feature flags for privileged container is only allowed for root@pam',
      );
    }
    let nesting = false;
    let other = false;
    if (next === undefined) {
      // Deleting: any flag other than nesting that is present counts, even when it is 0.
      nesting = old.nesting === '1';
      other = Object.keys(old).some((key) => key !== 'nesting');
    } else {
      for (const key of [...FEATURE_FLAGS, 'mount']) {
        const fallback = key === 'mount' ? '' : '0';
        if ((old[key] ?? fallback) === (now[key] ?? fallback)) continue;
        if (key === 'nesting') nesting = true;
        else other = true;
      }
    }
    if (other) {
      throw new HttpError(
        403,
        'changing feature flags (except nesting) is only allowed for root@pam',
      );
    }
    if (nesting) allocate();
  }

  #unlocked(g: FakeGuest): void {
    if (g.lock) throw new HttpError(500, `VM ${g.vmid} is locked (${g.lock})`);
  }

  #resources(tokenId: string, type?: string): Record<string, unknown>[] {
    const perms = this.#perms(tokenId);
    const out: Record<string, unknown>[] = [];
    if (!type || type === 'vm') {
      for (const g of [...this.guests.values()].sort((a, b) => a.vmid - b.vmid)) {
        if (!permitted(perms, `/vms/${g.vmid}`, ['VM.Audit'])) continue;
        const running = g.status === 'running';
        out.push({
          id: `${g.type}/${g.vmid}`,
          type: g.type,
          vmid: g.vmid,
          node: g.node,
          name: g.type === 'qemu' ? g.config.name : g.config.hostname,
          status: g.status,
          template: g.config.template ? 1 : 0,
          maxcpu: Number(g.config.cores ?? 1),
          cpu: running ? 0.05 : 0,
          maxmem: Number(g.config.memory ?? 512) * 2 ** 20,
          mem: running ? Number(g.config.memory ?? 512) * 2 ** 19 : 0,
          uptime: running && g.startedAt ? Math.floor((Date.now() - g.startedAt) / 1000) : 0,
          ...(g.config.tags ? { tags: g.config.tags } : {}),
          ...(g.lock ? { lock: g.lock } : {}),
        });
      }
    }
    if (!type || type === 'node') {
      for (const node of this.nodes) {
        out.push({
          id: `node/${node}`,
          type: 'node',
          node,
          status: 'online',
          cpu: 0.1,
          maxcpu: 16,
          mem: 8 * 2 ** 30,
          maxmem: 64 * 2 ** 30,
          uptime: 86_400,
        });
      }
    }
    if (!type || type === 'storage') {
      for (const node of this.nodes) {
        for (const s of this.storages) {
          if (s.nodes && !s.nodes.includes(node)) continue;
          if (
            !permitted(perms, `/storage/${s.storage}`, [
              'Datastore.Audit',
              'Datastore.AllocateSpace',
            ])
          )
            continue;
          out.push({
            id: `storage/${node}/${s.storage}`,
            type: 'storage',
            node,
            storage: s.storage,
            plugintype: s.type,
            content: s.content,
            shared: s.shared ? 1 : 0,
            status: 'available',
            disk: s.used,
            maxdisk: s.total,
          });
        }
      }
    }
    return out;
  }

  #storage(name: string, node: string): FakeStorage {
    const s = this.storages.find((x) => x.storage === name && (!x.nodes || x.nodes.includes(node)));
    if (!s) throw new HttpError(500, `storage '${name}' does not exist`);
    return s;
  }

  /**
   * `POST /nodes/{node}/qemu|lxc`. Checks what the endpoint documents (VM.Allocate on the new id
   * or the pool, Datastore.AllocateSpace on the disk storage, SDN.Use on the bridge, Sys.Modify
   * on / for privileged containers) and the VM.Config.* privilege of every option set; LXC
   * `features` follow `#checkFeatures`. `startup` and `features` are format-checked (400).
   */
  #create(tokenId: string, type: FakeGuestType, node: string, p: Record<string, string>): string {
    const vmid = Number(p.vmid);
    const label = type === 'qemu' ? 'VM' : 'CT';
    const vmPath = `/vms/${vmid}`;
    const perms = this.#perms(tokenId);
    const onGuest = (...privs: string[]) => {
      if (permitted(perms, vmPath, privs)) return;
      if (p.pool && permitted(perms, `/pool/${p.pool}`, privs)) return;
      throw new HttpError(403, `Permission check failed (${vmPath}, ${privs.join(' | ')})`);
    };
    onGuest('VM.Allocate');
    if (p.startup !== undefined) checkStartup(p.startup);
    const unprivileged = p.unprivileged === '1' || p.unprivileged === 'true';
    for (const [key, value] of Object.entries(p)) {
      if (/^ide\d+$/.test(key)) {
        onGuest(value.includes('media=cdrom') ? 'VM.Config.CDROM' : 'VM.Config.Disk');
      } else if (key === 'features' && type === 'lxc') {
        this.#checkFeatures(undefined, value, unprivileged, () => onGuest('VM.Allocate'));
      } else if (!['vmid', 'start', 'pool', 'ostemplate', 'unprivileged'].includes(key)) {
        onGuest(optionPrivilege(key));
      }
    }
    if (type === 'lxc' && !unprivileged) {
      this.#check(tokenId, '/', 'Sys.Modify');
    }
    const config: Record<string, string | number> = {};
    for (const [key, value] of Object.entries(p)) {
      if (!['vmid', 'start', 'pool', 'ostemplate', 'ssh-public-keys'].includes(key)) {
        config[key] = storedValue(key, value);
      }
    }
    for (const storage of guestStorages(config, undefined)) {
      this.#check(tokenId, `/storage/${storage}`, 'Datastore.AllocateSpace');
    }
    if (Number(this.release.split('.')[0]) >= 8) {
      for (const bridge of guestBridges(config)) {
        this.#check(tokenId, `/sdn/zones/localnetwork/${bridge}`, 'SDN.Use');
      }
    }
    if (this.guests.has(vmid)) {
      throw new HttpError(
        500,
        `unable to create ${label} ${vmid} - ${label} ${vmid} already exists on node '${this.guests.get(vmid)!.node}'`,
      );
    }
    // New volumes: `<storage>:<size in GiB>[,options]` becomes a volume on that storage.
    const want = type === 'qemu' ? 'images' : 'rootdir';
    for (const key of ['scsi0', 'efidisk0', 'rootfs']) {
      const m = /^([^:,]+):(\d+)((?:,.*)?)$/.exec(String(config[key] ?? ''));
      if (!m) continue;
      const storage = this.#storage(m[1]!, node);
      if (!storage.content.split(',').includes(want))
        throw new HttpError(500, `storage '${m[1]}' does not support content-type '${want}'`);
      const disk = key === 'efidisk0' ? 1 : 0;
      const volume = type === 'qemu' ? `vm-${vmid}-disk-${disk}` : `subvol-${vmid}-disk-0`;
      config[key] =
        key === 'efidisk0'
          ? `${m[1]}:${volume}${m[3]},size=4M`
          : `${m[1]}:${volume}${m[3]},size=${m[2]}G`;
    }
    // Installation image and container template must exist on their storage.
    const media = [
      [/^([^:,]+:iso\/[^,]+),media=cdrom$/.exec(String(config.ide2 ?? ''))?.[1], 'iso'],
      [p.ostemplate, 'vztmpl'],
    ] as const;
    for (const [volid, content] of media) {
      if (!volid) continue;
      const storage = this.#storage(volid.split(':')[0]!, node);
      if (!storage.volumes.some((v) => v.volid === volid && v.content === content))
        throw new HttpError(500, `volume '${volid}' does not exist`);
    }
    if (type === 'lxc') {
      config.ostype = /vztmpl\/([a-z]+)/.exec(p.ostemplate ?? '')?.[1] ?? 'unmanaged';
      config.arch = 'amd64';
    }
    const guest: FakeGuest = {
      vmid,
      type,
      node,
      status: 'stopped',
      config,
      snapshots: [],
      lock: 'create',
    };
    this.guests.set(vmid, guest);
    return this.#startTask(tokenId, node, type === 'qemu' ? 'qmcreate' : 'vzcreate', String(vmid), {
      effect: () => {
        delete guest.lock;
        if (p.start === '1' || p.start === 'true') {
          guest.status = 'running';
          guest.startedAt = Date.now();
        }
      },
    });
  }

  #nextId(): number {
    let id = 100;
    while (this.guests.has(id)) id++;
    return id;
  }

  #route(
    method: string,
    template: string,
    vars: Record<string, string>,
    p: Record<string, string>,
    tokenId: string,
  ): { data: unknown; total?: number } {
    const key = `${method} ${template.replace(/\/(qemu|lxc)\//, '/{type}/').replace(/\/(qemu|lxc)$/, '/{type}')}`;
    const type = /\/nodes\/\{node\}\/(qemu|lxc)/.exec(template)?.[1] as FakeGuestType | undefined;
    const prefix = type === 'qemu' ? 'qm' : 'vz';
    const t = (v: string | undefined) => v === '1' || v === 'true';

    switch (key) {
      case 'GET /version':
        return {
          data: {
            version: this.version,
            release: this.release,
            repoid: 'deadbeef',
            console: 'xtermjs',
          },
        };
      case 'GET /access/permissions': {
        const perms = this.#perms(tokenId);
        if (perms) return { data: perms };
        const all = Object.fromEntries(ALL_PRIVILEGES.map((x) => [x, 1]));
        return {
          data: {
            '/': all,
            '/vms': all,
            '/nodes': all,
            '/storage': all,
            '/sdn': all,
            '/access': all,
          },
        };
      }
      case 'GET /cluster/status': {
        this.#check(tokenId, '/', 'Sys.Audit');
        const nodes = this.nodes.map((n, i) => ({
          type: 'node',
          id: `node/${n}`,
          name: n,
          nodeid: i + 1,
          online: 1,
          local: i === 0 ? 1 : 0,
          ip: `192.0.2.${10 + i}`,
          level: '',
        }));
        return {
          data: this.clusterName
            ? [
                {
                  type: 'cluster',
                  id: 'cluster',
                  name: this.clusterName,
                  nodes: nodes.length,
                  quorate: 1,
                  version: 3,
                },
                ...nodes,
              ]
            : nodes,
        };
      }
      case 'GET /cluster/resources':
        return { data: this.#resources(tokenId, p.type) };
      case 'GET /cluster/nextid': {
        if (p.vmid !== undefined) {
          if (this.guests.has(Number(p.vmid)))
            throw new HttpError(400, 'Parameter verification failed.', {
              vmid: `VM ${p.vmid} already exists`,
            });
          return { data: Number(p.vmid) };
        }
        return { data: this.#nextId() };
      }
      case 'GET /cluster/tasks':
        return {
          data: [...this.tasks.values()].reverse().map((x) => ({
            upid: x.upid,
            node: x.node,
            type: x.type,
            id: x.id,
            user: x.user,
            starttime: x.starttime,
            ...(x.endtime ? { endtime: x.endtime, status: x.exitstatus } : {}),
          })),
        };
      case 'GET /cluster/backup':
        this.#check(tokenId, '/', 'Sys.Audit');
        return { data: this.backupJobs };
      case 'GET /cluster/firewall/rules':
        this.#check(tokenId, '/', 'Sys.Audit');
        return {
          data: [
            {
              pos: 0,
              type: 'in',
              action: 'ACCEPT',
              proto: 'tcp',
              dport: '22',
              enable: 1,
              comment: 'ssh',
            },
            { pos: 1, type: 'in', action: 'DROP', enable: 1 },
          ],
        };
      case 'GET /nodes':
        return {
          data: this.nodes.map((n) => ({
            node: n,
            status: 'online',
            cpu: 0.1,
            maxcpu: 16,
            mem: 8 * 2 ** 30,
            maxmem: 64 * 2 ** 30,
            uptime: 86_400,
            level: '',
          })),
        };
      case 'GET /nodes/{node}/status':
        this.#node(vars.node!);
        this.#check(tokenId, `/nodes/${vars.node}`, 'Sys.Audit');
        return {
          data: {
            cpu: 0.12,
            uptime: 86_400,
            pveversion: `pve-manager/${this.version}/deadbeef`,
            loadavg: ['0.50', '0.40', '0.30'],
            cpuinfo: { model: 'Example CPU', cpus: 16, sockets: 1, cores: 8 },
            memory: {
              total: 64 * 2 ** 30,
              used: 8 * 2 ** 30,
              free: 56 * 2 ** 30,
              available: 56 * 2 ** 30,
            },
            swap: { total: 8 * 2 ** 30, used: 0 },
            rootfs: { total: 100 * 2 ** 30, used: 10 * 2 ** 30, avail: 90 * 2 ** 30 },
            'current-kernel': {
              release: '6.14.8-2-pve',
              sysname: 'Linux',
              machine: 'x86_64',
              version: '#1 SMP',
            },
            'boot-info': { mode: 'efi', secureboot: 0 },
          },
        };
      case 'GET /nodes/{node}/storage': {
        const node = this.#node(vars.node!);
        const perms = this.#perms(tokenId);
        return {
          data: this.storages
            .filter((s) => !s.nodes || s.nodes.includes(node))
            .filter((s) => !p.content || s.content.split(',').includes(p.content))
            .filter((s) =>
              permitted(perms, `/storage/${s.storage}`, [
                'Datastore.Audit',
                'Datastore.AllocateSpace',
              ]),
            )
            .map((s) => ({
              storage: s.storage,
              type: s.type,
              content: s.content,
              shared: s.shared ? 1 : 0,
              enabled: 1,
              active: 1,
              total: s.total,
              used: s.used,
              avail: s.total - s.used,
              used_fraction: s.used / s.total,
            })),
        };
      }
      case 'GET /nodes/{node}/storage/{storage}/content': {
        const node = this.#node(vars.node!);
        this.#check(
          tokenId,
          `/storage/${vars.storage}`,
          'Datastore.Audit',
          'Datastore.AllocateSpace',
        );
        const s = this.#storage(vars.storage!, node);
        return {
          data: s.volumes
            .filter((v) => !p.content || v.content === p.content)
            .filter((v) => !p.vmid || v.vmid === Number(p.vmid)),
        };
      }
      case 'DELETE /nodes/{node}/storage/{storage}/content/{volume}': {
        const node = this.#node(vars.node!);
        const s = this.#storage(vars.storage!, node);
        const volume = s.volumes.find((v) => v.volid === vars.volume);
        if (!volume) throw new HttpError(500, `volume '${vars.volume}' does not exist`);
        // Datastore.Allocate on the storage, or - for backups - Datastore.AllocateSpace there
        // plus VM.Backup on the guest the backup belongs to.
        if (!permitted(this.#perms(tokenId), `/storage/${s.storage}`, ['Datastore.Allocate'])) {
          this.#check(tokenId, `/storage/${s.storage}`, 'Datastore.AllocateSpace');
          if (volume.content !== 'backup' || volume.vmid === undefined)
            throw new HttpError(
              403,
              `Permission check failed (/storage/${s.storage}, Datastore.Allocate)`,
            );
          this.#check(tokenId, `/vms/${volume.vmid}`, 'VM.Backup');
        }
        if (volume.protected)
          throw new HttpError(500, `cannot remove protected volume '${volume.volid}'`);
        return {
          data: this.#startTask(tokenId, node, 'imgdel', `${vars.storage}`, {
            log: [`removing backup '${volume.volid}'`],
            effect: () => {
              s.volumes = s.volumes.filter((v) => v !== volume);
            },
          }),
        };
      }
      case 'GET /nodes/{node}/tasks': {
        const node = this.#node(vars.node!);
        const source = p.source ?? 'archive';
        const list = [...this.tasks.values()]
          .reverse()
          .filter((x) => x.node === node)
          .filter(
            (x) =>
              source === 'all' ||
              (source === 'active' ? x.status === 'running' : x.status === 'stopped'),
          )
          .filter((x) => !p.vmid || x.id === p.vmid)
          .filter((x) => !p.typefilter || x.type === p.typefilter)
          .filter((x) => !t(p.errors) || (x.exitstatus !== undefined && x.exitstatus !== 'OK'))
          .filter((x) => !p.since || x.starttime >= Number(p.since));
        const start = Number(p.start ?? 0);
        const limit = Number(p.limit ?? 50);
        return {
          data: list.slice(start, start + limit).map((x) => ({
            upid: x.upid,
            node: x.node,
            type: x.type,
            id: x.id,
            user: x.user,
            starttime: x.starttime,
            pid: 1,
            pstart: 1,
            ...(x.endtime ? { endtime: x.endtime, status: x.exitstatus } : {}),
          })),
          total: list.length,
        };
      }
      case 'GET /nodes/{node}/tasks/{upid}/status':
      case 'GET /nodes/{node}/tasks/{upid}/log': {
        const task = this.tasks.get(vars.upid!);
        if (!task || task.node !== vars.node)
          throw new HttpError(500, `unable to open file - No such file or directory`);
        if (key.endsWith('/status')) {
          return {
            data: {
              upid: task.upid,
              node: task.node,
              type: task.type,
              id: task.id,
              user: task.user,
              starttime: task.starttime,
              pid: 1,
              pstart: 1,
              status: task.status,
              ...(task.exitstatus ? { exitstatus: task.exitstatus } : {}),
            },
          };
        }
        const start = Number(p.start ?? 0);
        const limit = Number(p.limit ?? 50);
        return {
          data: task.log
            .slice(start, start + limit)
            .map((text, i) => ({ n: start + i + 1, t: text })),
          total: task.log.length,
        };
      }
      case 'GET /nodes/{node}/network':
        this.#node(vars.node!);
        return {
          data: [
            {
              iface: 'vmbr0',
              type: 'bridge',
              active: 1,
              autostart: 1,
              method: 'static',
              cidr: '192.0.2.10/24',
              address: '192.0.2.10',
              netmask: '24',
              gateway: '192.0.2.1',
              bridge_ports: 'eno1',
              bridge_vlan_aware: 1,
            },
            { iface: 'eno1', type: 'eth', active: 1, autostart: 1, method: 'manual' },
          ].filter(
            (i) => !p.type || i.type === p.type || (p.type === 'any_bridge' && i.type === 'bridge'),
          ),
        };
      case 'GET /nodes/{node}/firewall/rules':
        this.#node(vars.node!);
        this.#check(tokenId, `/nodes/${vars.node}`, 'Sys.Audit');
        return {
          data: [
            {
              pos: 0,
              type: 'in',
              action: 'ACCEPT',
              proto: 'tcp',
              dport: '8006',
              enable: 1,
              comment: 'web ui',
            },
          ],
        };
      case 'POST /nodes/{node}/vzdump': {
        const node = this.#node(vars.node!);
        const vmid = Number(p.vmid);
        const g = this.guests.get(vmid);
        this.#check(tokenId, `/vms/${vmid}`, 'VM.Backup');
        const storageName = p.storage ?? 'local';
        this.#check(tokenId, `/storage/${storageName}`, 'Datastore.AllocateSpace');
        if (!g || g.node !== node) throw new HttpError(500, `guest ${vmid} is not on node ${node}`);
        this.#unlocked(g);
        const storage = this.#storage(storageName, node);
        if (!storage.content.split(',').includes('backup'))
          throw new HttpError(500, `storage '${storageName}' does not support backups`);
        const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '_').replace('T', '-');
        return {
          data: this.#startTask(tokenId, node, 'vzdump', String(vmid), {
            lock: { vmid, kind: 'backup' },
            log: [
              `INFO: starting new backup job: vzdump ${vmid} --storage ${storageName}`,
              `INFO: Starting Backup of VM ${vmid}`,
            ],
            effect: () =>
              storage.volumes.push({
                volid: `${storageName}:backup/vzdump-${g.type}-${vmid}-${stamp}.${g.type === 'qemu' ? 'vma' : 'tar'}.zst`,
                content: 'backup',
                format: g.type === 'qemu' ? 'vma.zst' : 'tar.zst',
                size: 2 ** 30,
                vmid,
                ctime: now(),
                ...(p['notes-template'] ? { notes: p['notes-template'] } : {}),
                ...(t(p.protected) ? { protected: 1 } : {}),
              }),
          }),
        };
      }
      case 'POST /nodes/{node}/{type}':
        return { data: this.#create(tokenId, type!, this.#node(vars.node!), p) };
    }

    // Guest endpoints.
    if (!type) throw new HttpError(501, `Method '${method} ${template}' not implemented`);
    const g = this.#guest(vars, type);
    const vmPath = `/vms/${g.vmid}`;
    const label = type === 'qemu' ? 'VM' : 'CT';
    switch (key) {
      case 'GET /nodes/{node}/{type}/{vmid}/status/current': {
        this.#check(tokenId, vmPath, 'VM.Audit');
        const running = g.status === 'running';
        return {
          data: {
            vmid: g.vmid,
            name: type === 'qemu' ? g.config.name : g.config.hostname,
            status: g.status,
            ...(type === 'qemu'
              ? {
                  qmpstatus: g.status,
                  agent: g.config.agent ? 1 : 0,
                  'running-qemu': running ? '10.0.2' : undefined,
                }
              : {}),
            cpus: Number(g.config.cores ?? 1),
            cpu: running ? 0.05 : 0,
            maxmem: Number(g.config.memory ?? 512) * 2 ** 20,
            mem: running ? Number(g.config.memory ?? 512) * 2 ** 19 : 0,
            maxdisk: 32 * 2 ** 30,
            disk: 0,
            netin: running ? 1000 : 0,
            netout: running ? 2000 : 0,
            uptime: running && g.startedAt ? Math.floor((Date.now() - g.startedAt) / 1000) : 0,
            ha: { managed: 0 },
            ...(g.lock ? { lock: g.lock } : {}),
            ...(g.config.tags ? { tags: g.config.tags } : {}),
          },
        };
      }
      case 'GET /nodes/{node}/{type}/{vmid}/config': {
        this.#check(tokenId, vmPath, 'VM.Audit');
        if (p.snapshot) {
          if (!g.snapshots.some((s) => s.name === p.snapshot))
            throw new HttpError(500, `snapshot '${p.snapshot}' does not exist`);
          return { data: { ...g.config, digest: digestOf(g) } };
        }
        return { data: { ...g.config, ...(g.lock ? { lock: g.lock } : {}), digest: digestOf(g) } };
      }
      case 'PUT /nodes/{node}/{type}/{vmid}/config': {
        // Sent keys foreign to the guest type already failed the schema check; deleted keys
        // must be options of this type too.
        const known = SCHEMA[template]!.PUT!.parameters;
        const deleted = (p.delete ?? '').split(',').filter(Boolean);
        const foreign = deleted.filter(
          (k) => !(schemaParamName(k) in known) || k === 'delete' || k === 'digest',
        );
        if (foreign.length) {
          throw new HttpError(
            400,
            'Parameter verification failed.',
            Object.fromEntries(foreign.map((k) => [k, `invalid configuration ID '${k}'`])),
          );
        }
        if (p.startup !== undefined) checkStartup(p.startup);
        const changes: [string, string | undefined][] = [
          ...Object.entries(p).filter(([k]) => k !== 'digest' && k !== 'delete'),
          ...deleted.map((k): [string, undefined] => [k, undefined]),
        ];
        for (const [k, v] of changes) {
          if (k === 'features' && type === 'lxc') {
            this.#checkFeatures(g.config.features, v, g.config.unprivileged === 1, () =>
              this.#check(tokenId, vmPath, 'VM.Allocate'),
            );
          } else {
            this.#check(tokenId, vmPath, optionPrivilege(k));
          }
        }
        this.#unlocked(g);
        if (p.digest && p.digest !== digestOf(g))
          throw new HttpError(
            500,
            'detected modified configuration - file changed by other user? Try again.',
          );
        for (const [k, v] of Object.entries(p)) {
          if (k === 'digest' || k === 'delete') continue;
          g.config[k] = storedValue(k, v);
        }
        for (const k of deleted) delete g.config[k];
        return { data: null };
      }
      case 'POST /nodes/{node}/{type}/{vmid}/status/start':
        this.#check(tokenId, vmPath, 'VM.PowerMgmt');
        this.#unlocked(g);
        if (g.config.template)
          throw new HttpError(500, `you can't start a ${label} if it's a template`);
        return {
          data: this.#startTask(tokenId, g.node, `${prefix}start`, String(g.vmid), {
            fail: g.status === 'running' ? `${label} ${g.vmid} already running` : undefined,
            effect: () => {
              g.status = 'running';
              g.startedAt = Date.now();
            },
          }),
        };
      case 'POST /nodes/{node}/{type}/{vmid}/status/shutdown':
      case 'POST /nodes/{node}/{type}/{vmid}/status/stop':
        this.#check(tokenId, vmPath, 'VM.PowerMgmt');
        this.#unlocked(g);
        return {
          data: this.#startTask(
            tokenId,
            g.node,
            `${prefix}${key.endsWith('stop') ? 'stop' : 'shutdown'}`,
            String(g.vmid),
            {
              fail: g.status !== 'running' ? `${label} ${g.vmid} not running` : undefined,
              effect: () => {
                g.status = 'stopped';
                delete g.startedAt;
              },
            },
          ),
        };
      case 'POST /nodes/{node}/{type}/{vmid}/status/reboot':
        this.#check(tokenId, vmPath, 'VM.PowerMgmt');
        this.#unlocked(g);
        if (g.status !== 'running') throw new HttpError(500, `${label} ${g.vmid} not running`);
        return {
          data: this.#startTask(tokenId, g.node, `${prefix}reboot`, String(g.vmid), {
            effect: () => (g.startedAt = Date.now()),
          }),
        };
      case 'GET /nodes/{node}/{type}/{vmid}/snapshot':
        this.#check(tokenId, vmPath, 'VM.Audit');
        return {
          data: [
            ...g.snapshots.map((s) => ({ ...s, description: s.description ?? '' })),
            {
              name: 'current',
              description: 'You are here!',
              running: g.status === 'running' ? 1 : 0,
              ...(g.parent ? { parent: g.parent } : {}),
            },
          ],
        };
      case 'POST /nodes/{node}/{type}/{vmid}/snapshot': {
        this.#check(tokenId, vmPath, 'VM.Snapshot');
        this.#unlocked(g);
        if (g.snapshots.some((s) => s.name === p.snapname))
          throw new HttpError(500, `snapshot name '${p.snapname}' already used`);
        return {
          data: this.#startTask(tokenId, g.node, `${prefix}snapshot`, String(g.vmid), {
            lock: { vmid: g.vmid, kind: 'snapshot' },
            effect: () => {
              g.snapshots.push({
                name: p.snapname!,
                snaptime: now(),
                ...(p.description ? { description: p.description } : {}),
                ...(g.parent ? { parent: g.parent } : {}),
                ...(t(p.vmstate) ? { vmstate: 1 } : {}),
              });
              g.parent = p.snapname;
            },
          }),
        };
      }
      case 'POST /nodes/{node}/{type}/{vmid}/snapshot/{snapname}/rollback': {
        this.#check(tokenId, vmPath, 'VM.Snapshot', 'VM.Snapshot.Rollback');
        this.#unlocked(g);
        const snap = g.snapshots.find((s) => s.name === vars.snapname);
        if (!snap) throw new HttpError(500, `snapshot '${vars.snapname}' does not exist`);
        return {
          data: this.#startTask(tokenId, g.node, `${prefix}rollback`, String(g.vmid), {
            lock: { vmid: g.vmid, kind: 'rollback' },
            effect: () => {
              g.parent = snap.name;
              g.status = t(p.start) ? 'running' : 'stopped';
            },
          }),
        };
      }
      case 'DELETE /nodes/{node}/{type}/{vmid}/snapshot/{snapname}': {
        this.#check(tokenId, vmPath, 'VM.Snapshot');
        this.#unlocked(g);
        const snap = g.snapshots.find((s) => s.name === vars.snapname);
        if (!snap) throw new HttpError(500, `snapshot '${vars.snapname}' does not exist`);
        return {
          data: this.#startTask(tokenId, g.node, `${prefix}delsnapshot`, String(g.vmid), {
            lock: { vmid: g.vmid, kind: 'snapshot-delete' },
            effect: () => {
              g.snapshots = g.snapshots.filter((s) => s !== snap);
              for (const s of g.snapshots) if (s.parent === snap.name) s.parent = snap.parent;
              if (g.parent === snap.name) g.parent = snap.parent;
            },
          }),
        };
      }
      case 'POST /nodes/{node}/{type}/{vmid}/clone': {
        this.#check(tokenId, vmPath, 'VM.Clone');
        const newid = Number(p.newid);
        if (p.pool) {
          if (!permitted(this.#perms(tokenId), `/vms/${newid}`, ['VM.Allocate'])) {
            this.#check(tokenId, `/pool/${p.pool}`, 'VM.Allocate');
          }
        } else {
          this.#check(tokenId, `/vms/${newid}`, 'VM.Allocate');
        }
        // As documented for the endpoint: Datastore.AllocateSpace on every storage used and,
        // since PVE 8, SDN.Use on every bridge of the guest.
        for (const storage of guestStorages(g.config, p.storage)) {
          this.#check(tokenId, `/storage/${storage}`, 'Datastore.AllocateSpace');
        }
        if (Number(this.release.split('.')[0]) >= 8) {
          for (const bridge of guestBridges(g.config)) {
            this.#check(tokenId, `/sdn/zones/localnetwork/${bridge}`, 'SDN.Use');
          }
        }
        this.#unlocked(g);
        if (this.guests.has(newid))
          throw new HttpError(
            500,
            `unable to create ${label} ${newid}: config file already exists`,
          );
        const target = p.target ? this.#node(p.target) : g.node;
        const clone: FakeGuest = {
          vmid: newid,
          type: g.type,
          node: target,
          status: 'stopped',
          config: {
            ...g.config,
            ...(type === 'qemu'
              ? { name: p.name ?? `Copy-of-VM-${g.config.name}` }
              : { hostname: p.hostname ?? `${g.config.hostname}-clone` }),
          },
          snapshots: [],
          lock: 'create',
        };
        delete clone.config.template;
        delete clone.config.protection;
        if (p.description) clone.config.description = p.description;
        this.guests.set(newid, clone);
        return {
          data: this.#startTask(tokenId, g.node, `${prefix}clone`, String(g.vmid), {
            lock: { vmid: g.vmid, kind: 'clone' },
            effect: () => {
              delete clone.lock;
            },
          }),
        };
      }
      case 'GET /nodes/{node}/{type}/{vmid}/migrate': {
        this.#check(tokenId, vmPath, 'VM.Migrate');
        const others = this.nodes.filter((n) => n !== g.node);
        const running = g.status === 'running' ? 1 : 0;
        if (type === 'qemu') {
          return {
            data: {
              running,
              allowed_nodes: others,
              not_allowed_nodes: {},
              local_disks: [
                {
                  volid: `local-lvm:vm-${g.vmid}-disk-0`,
                  size: 32 * 2 ** 30,
                  cdrom: 0,
                  is_unused: 0,
                },
              ],
              local_resources: [],
              'mapped-resources': [],
              'mapped-resource-info': {},
              'has-dbus-vmstate': 1,
            },
          };
        }
        return {
          data: { running: Boolean(running), 'allowed-nodes': others, 'not-allowed-nodes': {} },
        };
      }
      case 'POST /nodes/{node}/{type}/{vmid}/migrate': {
        this.#check(tokenId, vmPath, 'VM.Migrate');
        this.#unlocked(g);
        const target = this.#node(p.target!);
        if (target === g.node) throw new HttpError(500, 'target is local node.');
        if (g.status === 'running' && type === 'qemu' && !t(p.online))
          throw new HttpError(500, "can't migrate running VM without --online");
        if (g.status === 'running' && type === 'lxc' && !t(p.restart) && !t(p.online))
          throw new HttpError(500, 'CT is running - use online migration or restart migration');
        return {
          data: this.#startTask(
            tokenId,
            g.node,
            type === 'qemu' ? 'qmigrate' : 'vzmigrate',
            String(g.vmid),
            {
              lock: { vmid: g.vmid, kind: 'migrate' },
              effect: () => {
                g.node = target;
              },
            },
          ),
        };
      }
      case 'DELETE /nodes/{node}/{type}/{vmid}': {
        this.#check(tokenId, vmPath, 'VM.Allocate');
        this.#unlocked(g);
        if (g.config.protection)
          throw new HttpError(500, `can't remove ${label} ${g.vmid} - protection mode enabled`);
        if (g.status === 'running')
          throw new HttpError(500, `${label} ${g.vmid} is running - destroy failed`);
        return {
          data: this.#startTask(tokenId, g.node, `${prefix}destroy`, String(g.vmid), {
            lock: { vmid: g.vmid, kind: 'destroyed' },
            effect: () => {
              this.guests.delete(g.vmid);
              if (t(p.purge))
                for (const job of this.backupJobs)
                  job.vmid = String(job.vmid ?? '')
                    .split(',')
                    .filter((x) => x !== String(g.vmid))
                    .join(',');
            },
          }),
        };
      }
      case 'GET /nodes/{node}/{type}/{vmid}/firewall/rules':
        this.#check(tokenId, vmPath, 'VM.Audit');
        return {
          data: [
            {
              pos: 0,
              type: 'in',
              action: 'ACCEPT',
              proto: 'tcp',
              dport: '443',
              enable: 1,
              comment: 'https',
            },
          ],
        };
      case 'GET /nodes/{node}/{type}/{vmid}/agent/get-osinfo':
      case 'GET /nodes/{node}/{type}/{vmid}/agent/network-get-interfaces': {
        if (Number(this.release.split('.')[0]) >= 9)
          this.#check(tokenId, vmPath, 'VM.GuestAgent.Audit', 'VM.GuestAgent.Unrestricted');
        else this.#check(tokenId, vmPath, 'VM.Monitor');
        if (!g.config.agent || String(g.config.agent).startsWith('0'))
          throw new HttpError(500, 'No QEMU guest agent configured');
        if (g.status !== 'running' || !g.agent)
          throw new HttpError(500, 'QEMU guest agent is not running');
        return {
          data: { result: key.endsWith('get-osinfo') ? g.agent.osinfo : g.agent.interfaces },
        };
      }
    }
    throw new HttpError(501, `Method '${method} ${template}' not implemented`);
  }
}

/** Starts a fake PVE server on an ephemeral port on 127.0.0.1. Call `close()` when done. */
export async function startFakePve(options: FakePveOptions = {}): Promise<FakePve> {
  return new FakePve(options).listen();
}
