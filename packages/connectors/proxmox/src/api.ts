/**
 * Every Proxmox VE API endpoint this connector calls, with the parameters it may send. The client
 * refuses anything not listed here, and `api.contract.test.ts` checks every entry against a
 * pinned copy of the official API schema (`src/fixtures/pve-api-schema.json`).
 *
 * Paths use the schema's placeholders. `{type}` stands for `qemu` or `lxc` (the schema has
 * separate paths for both); `types` lists which of them exist for the entry.
 */

export type GuestType = 'qemu' | 'lxc';
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface Endpoint {
  method: HttpMethod;
  path: string;
  /** Query/body parameters the connector may send (path placeholders excluded). */
  params: readonly string[] | { readonly qemu: readonly string[]; readonly lxc: readonly string[] };
  /** For `{type}` paths: which guest types the endpoint exists for. */
  types?: readonly GuestType[];
}

const BOTH: readonly GuestType[] = ['qemu', 'lxc'];
const G = '/nodes/{node}/{type}/{vmid}';

export const API = {
  version: { method: 'GET', path: '/version', params: [] },
  permissions: { method: 'GET', path: '/access/permissions', params: [] },
  clusterStatus: { method: 'GET', path: '/cluster/status', params: [] },
  clusterResources: { method: 'GET', path: '/cluster/resources', params: ['type'] },
  clusterNextId: { method: 'GET', path: '/cluster/nextid', params: ['vmid'] },
  clusterTasks: { method: 'GET', path: '/cluster/tasks', params: [] },
  backupJobs: { method: 'GET', path: '/cluster/backup', params: [] },
  clusterFirewallRules: { method: 'GET', path: '/cluster/firewall/rules', params: [] },
  nodes: { method: 'GET', path: '/nodes', params: [] },
  nodeStatus: { method: 'GET', path: '/nodes/{node}/status', params: [] },
  nodeStorage: {
    method: 'GET',
    path: '/nodes/{node}/storage',
    params: ['content', 'enabled'],
  },
  storageContent: {
    method: 'GET',
    path: '/nodes/{node}/storage/{storage}/content',
    params: ['content', 'vmid'],
  },
  // Only ever called with a volume id that matches BACKUP_VOLID_RE (see ids.ts).
  backupDelete: {
    method: 'DELETE',
    path: '/nodes/{node}/storage/{storage}/content/{volume}',
    params: [],
  },
  nodeTasks: {
    method: 'GET',
    path: '/nodes/{node}/tasks',
    params: ['start', 'limit', 'vmid', 'typefilter', 'errors', 'source', 'since'],
  },
  taskStatus: { method: 'GET', path: '/nodes/{node}/tasks/{upid}/status', params: [] },
  taskLog: { method: 'GET', path: '/nodes/{node}/tasks/{upid}/log', params: ['start', 'limit'] },
  nodeNetwork: { method: 'GET', path: '/nodes/{node}/network', params: ['type'] },
  nodeFirewallRules: { method: 'GET', path: '/nodes/{node}/firewall/rules', params: [] },
  vzdump: {
    method: 'POST',
    path: '/nodes/{node}/vzdump',
    params: ['vmid', 'storage', 'mode', 'compress', 'notes-template', 'protected'],
  },

  // Create. Only the parameters the create tool builds itself; restore (`archive`, `restore`,
  // `force`), passwords and free-form options are deliberately not listed.
  guestCreate: {
    method: 'POST',
    path: '/nodes/{node}/{type}',
    params: {
      qemu: [
        'vmid',
        'name',
        'cores',
        'memory',
        'ostype',
        'cpu',
        'bios',
        'efidisk0',
        'scsihw',
        'scsi0',
        'ide2',
        'net0',
        'boot',
        'agent',
        'description',
        'tags',
        'onboot',
        'startup',
        'protection',
        'start',
        'pool',
      ],
      lxc: [
        'vmid',
        'hostname',
        'ostemplate',
        'cores',
        'memory',
        'swap',
        'rootfs',
        'net0',
        'unprivileged',
        'features',
        'ssh-public-keys',
        'description',
        'tags',
        'onboot',
        'startup',
        'protection',
        'start',
        'pool',
      ],
    },
    types: BOTH,
  },

  guestStatus: { method: 'GET', path: `${G}/status/current`, params: [], types: BOTH },
  guestConfig: { method: 'GET', path: `${G}/config`, params: ['current', 'snapshot'], types: BOTH },
  guestConfigUpdate: {
    method: 'PUT',
    path: `${G}/config`,
    params: {
      qemu: [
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
        'agent',
        'sockets',
        'cpu',
        'machine',
        'bios',
        'ostype',
        'numa',
        'tablet',
        'hotplug',
        'delete',
        'digest',
      ],
      lxc: [
        'cores',
        'memory',
        'hostname',
        'description',
        'tags',
        'onboot',
        'cpulimit',
        'startup',
        'protection',
        'swap',
        'features',
        'delete',
        'digest',
      ],
    },
    types: BOTH,
  },
  guestStart: { method: 'POST', path: `${G}/status/start`, params: [], types: BOTH },
  guestShutdown: {
    method: 'POST',
    path: `${G}/status/shutdown`,
    params: ['timeout', 'forceStop'],
    types: BOTH,
  },
  guestReboot: { method: 'POST', path: `${G}/status/reboot`, params: ['timeout'], types: BOTH },
  guestStop: { method: 'POST', path: `${G}/status/stop`, params: [], types: BOTH },
  snapshotList: { method: 'GET', path: `${G}/snapshot`, params: [], types: BOTH },
  snapshotCreate: {
    method: 'POST',
    path: `${G}/snapshot`,
    params: { qemu: ['snapname', 'description', 'vmstate'], lxc: ['snapname', 'description'] },
    types: BOTH,
  },
  snapshotRollback: {
    method: 'POST',
    path: `${G}/snapshot/{snapname}/rollback`,
    params: ['start'],
    types: BOTH,
  },
  snapshotDelete: { method: 'DELETE', path: `${G}/snapshot/{snapname}`, params: [], types: BOTH },
  guestClone: {
    method: 'POST',
    path: `${G}/clone`,
    params: {
      qemu: ['newid', 'name', 'target', 'full', 'storage', 'snapname', 'pool', 'description'],
      lxc: ['newid', 'hostname', 'target', 'full', 'storage', 'snapname', 'pool', 'description'],
    },
    types: BOTH,
  },
  migrateCheck: { method: 'GET', path: `${G}/migrate`, params: ['target'], types: BOTH },
  guestMigrate: {
    method: 'POST',
    path: `${G}/migrate`,
    params: {
      qemu: ['target', 'online', 'with-local-disks', 'targetstorage'],
      lxc: ['target', 'online', 'restart', 'target-storage'],
    },
    types: BOTH,
  },
  guestDelete: { method: 'DELETE', path: G, params: ['purge'], types: BOTH },
  guestFirewallRules: { method: 'GET', path: `${G}/firewall/rules`, params: [], types: BOTH },
  agentOsInfo: {
    method: 'GET',
    path: '/nodes/{node}/{type}/{vmid}/agent/get-osinfo',
    params: [],
    types: ['qemu'],
  },
  agentNetwork: {
    method: 'GET',
    path: '/nodes/{node}/{type}/{vmid}/agent/network-get-interfaces',
    params: [],
    types: ['qemu'],
  },
} as const satisfies Record<string, Endpoint>;

export type EndpointId = keyof typeof API;

/**
 * Name of a parameter in the PVE API schema: indexed options are declared once as `scsi[n]`,
 * `net[n]`, … and sent as `scsi0`, `net0`, ….
 */
export function schemaParamName(param: string): string {
  const m = /^(scsi|ide|sata|virtio|net)(\d+)$/.exec(param);
  return m ? `${m[1]}[n]` : param;
}

/** Parameters an endpoint accepts for a guest type. */
export function endpointParams(ep: Endpoint, type: GuestType | undefined): readonly string[] {
  if (Array.isArray(ep.params)) return ep.params as readonly string[];
  const byType = ep.params as { qemu: readonly string[]; lxc: readonly string[] };
  return type ? byType[type] : [...new Set([...byType.qemu, ...byType.lxc])];
}
