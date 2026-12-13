import type { ProbeCapability, ProbeWarning } from '@zorma/connector-sdk';

/**
 * Maps the token's effective privileges (from `GET /access/permissions`) to the tool catalogue.
 * Privileges and paths follow the PVE API schema of each endpoint a tool calls (the pinned copy in
 * `src/fixtures/pve-api-schema.json`, including the checks its descriptions name, e.g. clone:
 * "'Datastore.AllocateSpace' on any used storage and 'SDN.Use' on any used bridge/vnet"); guest
 * tools also need VM.Audit because the guest is looked up through `/cluster/resources`, which only
 * lists guests the token can audit.
 */

/** `path → privilege → propagate (0/1)`. */
export type PermissionMap = Record<string, Record<string, number | boolean>>;

/** Where a privilege must be held. `root` = `/`; the others accept the subtree. */
export type Scope = 'root' | 'vms' | 'nodes' | 'storage' | 'sdn' | 'none';

export interface Need {
  scope: Scope;
  /** Any of these privileges satisfies the need. */
  anyOf: string[];
  /**
   * Set when only some uses of the tool need it (named here, e.g. the arguments): lacking it
   * makes the tool `partial`, not `denied`.
   */
  onlyFor?: string;
}

const AUDIT: Need = { scope: 'vms', anyOf: ['VM.Audit'] };
const vm = (...anyOf: string[]): Need => ({ scope: 'vms', anyOf });
const ALLOCATE_SPACE: Need = { scope: 'storage', anyOf: ['Datastore.AllocateSpace'] };

/** All needs must be met. An empty list means "any valid token". */
export function toolRequirements(pveMajor: number | undefined): Record<string, Need[]> {
  const agent =
    pveMajor !== undefined && pveMajor < 9
      ? vm('VM.Monitor')
      : vm('VM.GuestAgent.Audit', 'VM.GuestAgent.Unrestricted');
  // Since PVE 8, every bridge (and vnet) a guest is attached to is checked for SDN.Use on
  // /sdn/zones/<zone>/<bridge> (local bridges: zone `localnetwork`), so a clone of a guest with a
  // network device needs it on the bridges the source uses.
  const bridge: Need[] =
    pveMajor !== undefined && pveMajor < 8 ? [] : [{ scope: 'sdn', anyOf: ['SDN.Use'] }];
  return {
    pve_cluster_status: [{ scope: 'root', anyOf: ['Sys.Audit'] }],
    pve_node_list: [],
    pve_node_status: [{ scope: 'nodes', anyOf: ['Sys.Audit'] }],
    pve_resource_list: [],
    pve_guest_list: [AUDIT],
    pve_guest_status: [AUDIT],
    pve_guest_config: [AUDIT],
    pve_guest_agent_info: [AUDIT, agent],
    pve_snapshot_list: [AUDIT],
    pve_storage_list: [{ scope: 'storage', anyOf: ['Datastore.Audit', 'Datastore.AllocateSpace'] }],
    pve_storage_content: [
      { scope: 'storage', anyOf: ['Datastore.Audit', 'Datastore.AllocateSpace'] },
    ],
    pve_backup_list: [{ scope: 'storage', anyOf: ['Datastore.Audit', 'Datastore.AllocateSpace'] }],
    pve_backup_job_list: [{ scope: 'root', anyOf: ['Sys.Audit'] }],
    pve_task_list: [],
    pve_task_status: [],
    pve_task_log: [],
    pve_network_list: [],
    pve_firewall_rules: [AUDIT],
    pve_guest_migrate_check: [AUDIT, vm('VM.Migrate')],
    pve_guest_start: [AUDIT, vm('VM.PowerMgmt')],
    pve_guest_shutdown: [AUDIT, vm('VM.PowerMgmt')],
    pve_guest_reboot: [AUDIT, vm('VM.PowerMgmt')],
    pve_snapshot_create: [AUDIT, vm('VM.Snapshot')],
    pve_backup_create: [AUDIT, vm('VM.Backup'), ALLOCATE_SPACE],
    // VM.Allocate on the new id (/vms/<newid>) or on the target pool; disks are allocated on the
    // source's or the chosen target storage.
    pve_guest_clone: [AUDIT, vm('VM.Clone'), vm('VM.Allocate'), ALLOCATE_SPACE, ...bridge],
    pve_guest_migrate: [AUDIT, vm('VM.Migrate')],
    // The endpoint accepts any VM.Config.* privilege; each changed (or deleted) setting then needs
    // its own, grouped as qemu-server and pve-container (`check_ct_modify_config_perm`) do: a
    // container's hostname counts as network configuration there. LXC `features`: an API token
    // never counts as root@pam, so it may only change nesting (on an unprivileged container, with
    // VM.Allocate); any other flag is a 403 whatever it holds.
    pve_guest_config_update: [
      AUDIT,
      vm(
        'VM.Config.CPU',
        'VM.Config.Memory',
        'VM.Config.HWType',
        'VM.Config.Network',
        'VM.Config.Options',
      ),
      { ...vm('VM.Config.CPU'), onlyFor: 'cores, cpulimit, sockets, cpu, numa' },
      { ...vm('VM.Config.Memory'), onlyFor: 'memory, balloon, swap' },
      { ...vm('VM.Config.HWType'), onlyFor: 'machine, tablet, hotplug' },
      {
        ...vm('VM.Config.Options'),
        onlyFor: 'VM name, description, tags, onboot, startup, protection, agent, bios, ostype',
      },
      { ...vm('VM.Config.Network'), onlyFor: 'container name' },
      { ...vm('VM.Allocate'), onlyFor: 'features.nesting' },
    ],
    // VM.Allocate on the new id (/vms/<vmid>) or on the pool, plus the VM.Config.* privilege of
    // every option the tool sets (Proxmox checks them on create as on a config change), space on
    // the disk storage and the bridge (startup, protection, onboot: VM.Config.Options; LXC
    // features nesting: VM.Allocate; other feature flags are root@pam only, never a token). The
    // guest is not looked up first, so no VM.Audit.
    pve_guest_create: [
      vm('VM.Allocate'),
      vm('VM.Config.Disk'),
      vm('VM.Config.CPU'),
      vm('VM.Config.Memory'),
      vm('VM.Config.Network'),
      vm('VM.Config.Options'),
      { ...vm('VM.Config.HWType'), onlyFor: 'VMs (type qemu)' },
      { ...vm('VM.Config.CDROM'), onlyFor: 'iso' },
      ALLOCATE_SPACE,
      ...bridge,
    ],
    pve_guest_stop: [AUDIT, vm('VM.PowerMgmt')],
    pve_snapshot_rollback: [AUDIT, vm('VM.Snapshot', 'VM.Snapshot.Rollback')],
    pve_snapshot_delete: [AUDIT, vm('VM.Snapshot')],
    // DELETE on a storage volume: Datastore.Allocate, or for backups Datastore.AllocateSpace plus
    // VM.Backup on the guest the backup belongs to. No guest lookup, so no VM.Audit.
    pve_backup_delete: [
      { scope: 'storage', anyOf: ['Datastore.Allocate', 'Datastore.AllocateSpace'] },
      { ...vm('VM.Backup'), onlyFor: 'a token without Datastore.Allocate on the storage' },
    ],
    pve_guest_delete: [AUDIT, vm('VM.Allocate')],
  };
}

const has = (privs: Record<string, unknown> | undefined, anyOf: string[]) =>
  privs !== undefined && anyOf.some((p) => privs[p] !== undefined && privs[p] !== false);

/** `bases`: paths that cover the whole scope; `partial`: paths that cover some objects in it. */
const SUBTREE: Record<Exclude<Scope, 'root' | 'none'>, { bases: string[]; partial: RegExp }> = {
  vms: { bases: ['/vms'], partial: /^\/(vms|pool)\// },
  nodes: { bases: ['/nodes'], partial: /^\/nodes\// },
  storage: { bases: ['/storage'], partial: /^\/(storage|pool)\// },
  // Bridges and vnets live at /sdn/zones/<zone>/<bridge>; /sdn/zones covers every zone.
  sdn: { bases: ['/sdn', '/sdn/zones'], partial: /^\/sdn\/zones\// },
};

/** `allowed` everywhere in the scope, `partial` on some objects only, or `denied`. */
export function evaluateNeed(perms: PermissionMap, need: Need): 'allowed' | 'partial' | 'denied' {
  if (need.scope === 'none') return 'allowed';
  if (need.scope === 'root') return has(perms['/'], need.anyOf) ? 'allowed' : 'denied';
  const { bases, partial } = SUBTREE[need.scope];
  if (bases.some((base) => has(perms[base], need.anyOf))) return 'allowed';
  for (const [path, privs] of Object.entries(perms)) {
    if (partial.test(path) && has(privs, need.anyOf)) return 'partial';
  }
  return 'denied';
}

const SCOPE_PATH: Record<Scope, string> = {
  root: '/',
  vms: '/vms',
  nodes: '/nodes',
  storage: '/storage',
  sdn: '/sdn',
  none: '',
};

export function capabilityMatrix(
  perms: PermissionMap,
  toolNames: string[],
  pveMajor: number | undefined,
): ProbeCapability[] {
  const reqs = toolRequirements(pveMajor);
  return toolNames.map((tool) => {
    const needs = reqs[tool] ?? [];
    const missing: string[] = [];
    let status: ProbeCapability['status'] = 'allowed';
    for (const need of needs) {
      const r = evaluateNeed(perms, need);
      const what = `${need.anyOf.join(' or ')} on ${SCOPE_PATH[need.scope]}`;
      if (r === 'denied' && !need.onlyFor) {
        status = 'denied';
        missing.push(what);
      } else if (r === 'denied') {
        if (status === 'allowed') status = 'partial';
        missing.push(`${what} (for ${need.onlyFor})`);
      } else if (r === 'partial' && status === 'allowed') {
        status = 'partial';
      }
    }
    return missing.length ? { tool, status, missing } : { tool, status };
  });
}

function anywhere(perms: PermissionMap, priv: string): string[] {
  return Object.entries(perms)
    .filter(([, privs]) => has(privs, [priv]))
    .map(([path]) => path)
    .sort();
}

/** Warnings for a token with more power than this gateway needs. */
export function privilegeWarnings(
  perms: PermissionMap,
  tokenId: string,
  pveMajor: number | undefined,
): ProbeWarning[] {
  const warnings: ProbeWarning[] = [];
  if (tokenId.startsWith('root@pam!')) {
    warnings.push({
      code: 'root_token',
      message:
        'The API token belongs to root@pam. Create a dedicated user with only the roles the granted tools need, and use a privilege-separated token.',
    });
  }
  const risky: [string, string, string][] = [
    ['Permissions.Modify', 'permissions_modify', 'can change ACLs and grant itself any privilege'],
    ['User.Modify', 'user_modify', 'can modify users and their tokens'],
    ['Sys.Console', 'sys_console', 'grants shell access to nodes'],
    [
      'VM.GuestAgent.Unrestricted',
      'guest_agent_unrestricted',
      'allows arbitrary guest agent commands (exec, file access) inside VMs',
    ],
  ];
  if (pveMajor !== undefined && pveMajor < 9) {
    risky.push([
      'VM.Monitor',
      'vm_monitor',
      'allows QEMU monitor and guest agent commands (exec, file access) on PVE 8',
    ]);
  }
  for (const [priv, code, why] of risky) {
    const paths = anywhere(perms, priv);
    if (paths.length) {
      warnings.push({
        code,
        message: `The token holds ${priv} on ${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ', …' : ''}: it ${why}. This gateway never needs it.`,
      });
    }
  }
  return warnings;
}
