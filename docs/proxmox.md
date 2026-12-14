# Proxmox VE connector

This guide covers the Proxmox VE connector: how to prepare Proxmox, which TLS option to pick, and what each tool does. The tool tables are generated from the connector source (`packages/connectors/proxmox/src`), so names and risk levels are exact.

Related: [Administrator guide](admin-guide.md) · [Security](security.md) · [User guide](user-guide.md) · [E-mail connector](email.md) · [Paperless-ngx connector](paperless.md) · [Remote MCP server connector](remote-mcp.md)

## What the connector does

The gateway talks to the Proxmox VE API with one API token. Every user who connects to the server shares that token upstream. The gateway decides who may call which tool; Proxmox only sees the token. Give the token no more than the gateway needs (see [Security](security.md#the-upstream-credential-is-shared)).

- 33 tools: 19 read, 9 write, 5 destructive.
- Targets Proxmox VE 9.x. 8.x is best effort. The connection test warns for anything older than 8.
- Virtual machines (KVM/QEMU) and LXC containers are both supported by every guest tool, including creating them. They are merged into `guest` tools. Callers give a `vmid`; the connector looks up node and type from `/cluster/resources`.
- The gateway talks to the `/api2/json` API over HTTPS only. Plain `http://` is refused.
- It has been tested against an in-process fake of the Proxmox API that is validated against a pinned copy of the official API schema. It has not been tested against a real Proxmox cluster yet.

## Prepare Proxmox

Do this on a Proxmox node (shell or SSH). Names such as `mcp-gateway`, `GatewayAudit` and `GatewayOps` are examples; pick your own.

You create a dedicated user, a role (or two), a **privilege-separated** API token, and ACL entries. With privilege separation the token's effective permissions are the intersection of the user's and the token's permissions, so you grant the roles to both the user and the token.

Do not use `root@pam`. The connection test warns when the token belongs to `root@pam`.

### Option A: read-only

For servers that only answer questions (status, configuration, snapshots, backups, tasks). It covers all 19 read tools.

```sh
pveum role add GatewayAudit --privs "Sys.Audit,VM.Audit,Datastore.Audit,VM.GuestAgent.Audit"
pveum user add mcp-gateway@pve --comment "MCP gateway"
pveum acl modify / --users mcp-gateway@pve --roles GatewayAudit
pveum user token add mcp-gateway@pve gateway --privsep 1 --comment "MCP gateway"
pveum acl modify / --tokens 'mcp-gateway@pve!gateway' --roles GatewayAudit
```

`pveum user token add` prints the token once:

```text
full-tokenid: mcp-gateway@pve!gateway
value:        00000000-0000-0000-0000-000000000000
```

Enter `mcp-gateway@pve!gateway` as **API token ID** and the value as **API token secret** in the gateway. The secret cannot be shown again in Proxmox.

Why these privileges (from the connector's capability mapping, `permissions.ts`):

| Privilege             | Needed by                                                                                                              |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `Sys.Audit` on `/`    | `pve_cluster_status`, `pve_backup_job_list`                                                                            |
| `Sys.Audit` on a node | `pve_node_status` (covered by the ACL on `/`)                                                                          |
| `VM.Audit`            | every guest tool; guests are found through `/cluster/resources`, which lists only guests the token can audit           |
| `Datastore.Audit`     | `pve_storage_list`, `pve_storage_content`, `pve_backup_list`                                                           |
| `VM.GuestAgent.Audit` | `pve_guest_agent_info` (PVE 9). `VM.GuestAgent.Unrestricted` also works but allows exec and file access: do not use it |

On Proxmox VE 8, leave out `VM.GuestAgent.Audit`: the privilege does not exist there and `pveum role add` fails. `pve_guest_agent_info` then shows as not allowed. The connector's PVE 8 mapping asks for `VM.Monitor` instead; that privilege also allows QEMU monitor and guest agent commands, so the connection test warns about it. Only add it if you accept that.

Task tools (`pve_task_list`, `pve_task_status`, `pve_task_log`), `pve_node_list`, `pve_resource_list` and `pve_network_list` need no particular privilege in the connector's mapping (the pinned Proxmox API schema declares no privilege check for them, and Proxmox filters what the cluster-wide lists return to what the token may see). If Proxmox refuses anyway, the tool returns a permission error.

### Option B: operations (read and write tools)

Add a second role for the write tools. Start from option A, then:

```sh
pveum role add GatewayOps --privs "VM.PowerMgmt,VM.Snapshot,VM.Backup,Datastore.AllocateSpace,VM.Migrate,VM.Config.CPU,VM.Config.Memory,VM.Config.Options"
pveum acl modify / --users mcp-gateway@pve --roles GatewayAudit,GatewayOps
pveum acl modify / --tokens 'mcp-gateway@pve!gateway' --roles GatewayAudit,GatewayOps
```

| Privilege                                                       | Needed by                                                                                                                                                                           |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VM.PowerMgmt`                                                  | `pve_guest_start`, `pve_guest_shutdown`, `pve_guest_reboot` (and `pve_guest_stop`)                                                                                                  |
| `VM.Snapshot`                                                   | `pve_snapshot_create` (and `pve_snapshot_rollback`, `pve_snapshot_delete`)                                                                                                          |
| `VM.Backup` and `Datastore.AllocateSpace` on the backup storage | `pve_backup_create`, `pve_backup_delete` (a token with `Datastore.Allocate` on the storage does not need `VM.Backup` for the delete)                                                                                           |
| `VM.Migrate`                                                    | `pve_guest_migrate`, `pve_guest_migrate_check`                                                                                                                                      |
| `VM.Config.CPU`, `VM.Config.Memory`, `VM.Config.Options`        | `pve_guest_config_update` (each changed setting needs its own privilege: CPU for cores, cpulimit, sockets, cpu and numa; Memory for memory, balloon and swap; Options for the name of a VM, description, tags, onboot, startup, protection, agent, bios and ostype; with only some of them the connection test shows the tool as partly allowed) |

Some settings of `pve_guest_config_update` need privileges that the role above does not hold, so those settings are refused until you add them (the tool then shows as partly allowed in the connection test). Add them only if you want callers to change these settings:

- `VM.Config.HWType` for the VM settings `machine`, `tablet` and `hotplug`.
- `VM.Config.Network` for the `name` of a container: Proxmox VE treats a container's hostname as network configuration.
- `VM.Allocate` for the container feature flag `nesting` (see [Container feature flags](#container-feature-flags)).

The roles below that add `VM.Allocate`, `VM.Config.Network` and `VM.Config.HWType` for other tools cover these settings too; grant them knowing that.

Two more tools need `VM.Allocate`: `pve_guest_delete`, and `pve_guest_clone`, which also needs `VM.Clone`. Add them only if you want these tools:

```sh
pveum role modify GatewayOps --privs "VM.PowerMgmt,VM.Snapshot,VM.Backup,Datastore.AllocateSpace,VM.Migrate,VM.Config.CPU,VM.Config.Memory,VM.Config.Options,VM.Allocate,VM.Clone"
```

`pveum role modify` without `--append` replaces the privilege list, so repeat all privileges.

Cloning has two further requirements that the Proxmox API documents for the clone endpoint: `Datastore.AllocateSpace` on every storage the clone uses (the source's disks, or the chosen target storage; already in the role above) and, on Proxmox VE 8 and 9, `SDN.Use` on every bridge or vnet the guest is attached to (`/sdn/zones/<zone>/<bridge>`; plain Linux bridges are in the zone `localnetwork`). The built-in role `PVESDNUser` holds `SDN.Use`:

```sh
pveum acl modify /sdn/zones --users mcp-gateway@pve --roles PVESDNUser
pveum acl modify /sdn/zones --tokens 'mcp-gateway@pve!gateway' --roles PVESDNUser
```

Grant it on `/sdn/zones/localnetwork/vmbr0` instead to allow only that bridge; the connection test then shows `pve_guest_clone` as partly allowed. Without `SDN.Use` (or without `Datastore.AllocateSpace`) the test shows it as not allowed and names the missing privilege.

`pve_guest_create` needs `VM.Allocate` as well, plus the privilege of every setting it writes (Proxmox checks them when a guest is created, as for a configuration change; `onboot`, `startup` and `protection` need `VM.Config.Options`, the container flag `nesting` see [Container feature flags](#container-feature-flags)), space on the disk storage and `SDN.Use` on the bridge as described above. Add it only if callers should be able to create guests:

```sh
pveum role modify GatewayOps --privs "VM.PowerMgmt,VM.Snapshot,VM.Backup,Datastore.AllocateSpace,VM.Migrate,VM.Config.CPU,VM.Config.Memory,VM.Config.Options,VM.Allocate,VM.Clone,VM.Config.Disk,VM.Config.Network,VM.Config.HWType,VM.Config.CDROM"
```

`VM.Config.HWType` is only needed for VMs and `VM.Config.CDROM` only for an installation `iso`; without them the connection test shows the tool as partly allowed. The ISO or container template must be readable by the token (`Datastore.Audit` on its storage, part of `GatewayAudit`). A token with these privileges can fill your storage with new guests; Proxmox has no quota for that, so grant the tool deliberately.

**Proxmox privileges cannot separate "write" from "destructive".** `pve_guest_stop` needs the same `VM.PowerMgmt` as `pve_guest_start`. `pve_snapshot_rollback` and `pve_snapshot_delete` need the same `VM.Snapshot` as `pve_snapshot_create`. `pve_backup_delete` needs the same `VM.Backup` and `Datastore.AllocateSpace` as `pve_backup_create`. `pve_guest_delete` needs the same `VM.Allocate` as `pve_guest_clone`. Once the token holds these privileges, the gateway is the only thing standing between a caller and the destructive tools. Use the server's **risk cap** ("Up to write") and grants to keep destructive tools off unless you need them. See [Security](security.md).

### Narrower scope

The examples grant the roles on `/`. You can grant them on narrower paths instead:

- `/pool/<pool>`: only guests in one resource pool.
- `/vms/<vmid>`: single guests.
- `/storage/<id>`: single storages.
- `Sys.Audit` is only needed on `/` for `pve_cluster_status` and `pve_backup_job_list`, and on `/nodes/<node>` for `pve_node_status`.

The connection test shows tools the token may use on some objects only as "partly allowed".

### Token hygiene

- Create one token per gateway server. Give it an expiry if you want one: `pveum user token add ... --expire <unix-timestamp>`.
- To rotate: create a second token (`gateway2`), grant the roles to it, open the server's **Settings** tab in the gateway, use **Rotate credentials…**, then remove the old token with `pveum user token remove mcp-gateway@pve gateway`. The gateway tests the new secret before it replaces the old one.
- The connection test warns when the token holds `Permissions.Modify`, `User.Modify`, `Sys.Console`, `VM.GuestAgent.Unrestricted` (or, on PVE 8, `VM.Monitor`). The gateway never needs them.

## TLS for self-signed certificates

Proxmox VE installs its own certificate authority and signs each node's certificate with it. Browsers and the gateway do not trust it by default. Pick one of these in the **Connection security** section of the wizard (or later under **Settings → TLS verification**). The first three keep verification on.

| Option                                       | Use it when                                                                                      | Notes                                                                                                                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| System trust store                           | The node has a certificate from a public or already trusted CA (for example ACME/Let's Encrypt). | Default.                                                                                                                                                                   |
| Custom CA certificate (best for self-signed) | The node uses Proxmox's own CA.                                                                  | Paste the CA in PEM format. Hostname and expiry are still checked. Renewing the node certificate does not matter while the CA stays the same.                              |
| Pinned certificate fingerprint               | You cannot use the CA, or the node has a single self-signed certificate.                         | The gateway accepts exactly one certificate (SHA-256 of the leaf). Chain, hostname and expiry are not checked. Update the fingerprint whenever the certificate is renewed. |
| Do not verify (insecure)                     | Only for a short test on a network you control.                                                  | Encrypts but does not authenticate the server. Anyone on the path can steal the API token. Needs a fresh confirmation (password + code).                                   |

**Custom CA.** The Proxmox CA is the file `/etc/pve/pve-root-ca.pem` on any cluster node. Copy its content into the CA field. The gateway then trusts only the certificates this CA signed, and checks that the host name in the base URL appears in the node certificate. Use a host name or IP address that is in the certificate's subject alternative names; Proxmox puts the node name, its FQDN and its addresses there.

**Pinning.** Show the fingerprint on the node:

```sh
openssl x509 -in /etc/pve/local/pve-ssl.pem -noout -fingerprint -sha256
```

Compare it with the value in the wizard before you accept it. If the first connection test fails on the certificate, the wizard shows the presented certificate (issuer, subject, valid until, SHA-256) and offers **Pin this certificate**, **Use a custom CA instead** and **Turn off verification…**. Compare the fingerprint with the node's before you pin. The Proxmox web UI shows it too (node → System → Certificates).

When the base URL has no port, the connector uses 8006. Write `:443` to reach a reverse proxy on 443. The connector adds `/api2/json` itself.

## Tool reference

Names are a permission contract: grants refer to them, so they are never renamed. A `*` marks a required input. Every guest tool also accepts an optional `node` and `type` (`qemu` or `lxc`) to skip the lookup. Many list tools accept `limit` (default 50, maximum 200), `cursor` (from the previous result's `next_cursor`) and `verbose`. Tools that start a Proxmox task accept `wait_seconds`.

| Tool                      | Risk        | What it does                                                                                                                                                                                                                              | Key inputs                                                                                               |
| ------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `pve_cluster_status`      | read        | Shows the Proxmox VE cluster health: cluster name, whether it is quorate, the corosync config version and every node with online state and IP.                                                                                            | –                                                                                                        |
| `pve_node_list`           | read        | Lists the cluster nodes with status (online/offline), CPU usage in percent, memory used/total in bytes and uptime in seconds.                                                                                                             | –                                                                                                        |
| `pve_node_status`         | read        | Shows one node in detail: PVE and kernel version, CPU model and usage, load average, memory, swap and root filesystem usage (bytes), uptime and boot mode.                                                                                | `node`*                                                                                                  |
| `pve_resource_list`       | read        | Lists cluster-wide resources (VMs, containers, storages, nodes, SDN zones, pools) with status and usage, as Proxmox reports them in /cluster/resources.                                                                                   | `type`, `node`, `status`                                                                                 |
| `pve_guest_list`          | read        | Lists QEMU VMs and LXC containers across the cluster with vmid, name, node, type, status, CPU/memory usage, tags, lock and HA state, sorted by vmid.                                                                                      | `node`, `type`, `status`, `tag`, `name_contains`, `include_templates`                                    |
| `pve_guest_status`        | read        | Shows the live state of one VM or container: running/stopped (and the QEMU state such as paused), uptime, CPU usage in percent, memory and disk use in bytes, network and disk I/O counters, HA state and lock.                           | `vmid`*                                                                                                  |
| `pve_guest_config`        | read        | Returns the configuration of one VM or container (cores, memory, disks, NICs, boot order, options …) with pending changes applied, plus its `digest`.                                                                                     | `vmid`*, `current`, `snapshot`                                                                           |
| `pve_guest_agent_info`    | read        | Asks the QEMU guest agent inside a running VM for its operating system (name, version, kernel) and network interfaces with MAC and IP addresses.                                                                                          | `vmid`*, `node`                                                                                          |
| `pve_snapshot_list`       | read        | Lists the snapshots of one VM or container, oldest first, with name, description, creation time, parent and whether RAM state was saved.                                                                                                  | `vmid`*                                                                                                  |
| `pve_storage_list`        | read        | Lists storages with type, allowed content (images, rootdir, iso, backup …), whether shared, active state and usage (used/total bytes, percent).                                                                                           | `node`, `content`, `enabled_only`                                                                        |
| `pve_storage_content`     | read        | Lists the volumes on one storage as seen from one node: disk images, container volumes, ISO images, templates, backups and snippets, with volid, size in bytes, owning vmid, creation time and notes.                                     | `node`_, `storage`_, `content`, `vmid`                                                                   |
| `pve_backup_list`         | read        | Finds vzdump backups (including Proxmox Backup Server storages), newest first, with volid, storage, vmid, creation time, size, notes, protection and verification state.                                                                  | `vmid`, `storage`, `node`                                                                                |
| `pve_backup_job_list`     | read        | Lists the scheduled vzdump backup jobs of the datacenter: id, enabled, schedule (systemd calendar format), target storage, selection (vmids, all, pool, excludes), mode, compression, node restriction and comment.                       | –                                                                                                        |
| `pve_task_list`           | read        | Lists recent Proxmox tasks (start, shutdown, backup, migrate …), newest first, with UPID, node, task type, target id, user, state, exit status and times.                                                                                 | `node`, `vmid`, `task_type`, `errors_only`, `source`, `since`                                            |
| `pve_task_status`         | read        | Returns the state of a Proxmox task by UPID and can wait for it to finish (long-poll up to wait_seconds, max 45).                                                                                                                         | `upid`*                                                                                                  |
| `pve_task_log`            | read        | Returns the output log of a Proxmox task: by default the last 50 lines (tail), or a window via start/limit.                                                                                                                               | `upid`*, `tail`, `start`                                                                                 |
| `pve_network_list`        | read        | Lists the network configuration of one node: bridges, bonds, physical NICs and VLANs with addresses, gateways, bridge ports, VLAN awareness and whether they are active.                                                                  | `node`*, `type`                                                                                          |
| `pve_firewall_rules`      | read        | Lists Proxmox firewall rules at one level: scope "cluster" (datacenter rules, needs Sys.Audit on /), "node" (needs node) or "guest" (needs vmid; node/type are looked up).                                                                | `scope`*, `vmid`                                                                                         |
| `pve_guest_migrate_check` | read        | Asks Proxmox whether a VM or container can be migrated and to which nodes: returns whether it is running, allowed and not-allowed target nodes (with reasons), local disks and local/mapped resources that block or complicate migration. | `vmid`*, `target`                                                                                        |
| `pve_guest_start`         | write       | Starts a stopped VM or container and waits up to wait_seconds for the start task.                                                                                                                                                         | `vmid`*                                                                                                  |
| `pve_guest_shutdown`      | write       | Asks a VM (ACPI power button / guest agent) or container to shut down cleanly and waits for the task.                                                                                                                                     | `vmid`*, `timeout_seconds`                                                                               |
| `pve_guest_reboot`        | write       | Cleanly reboots a running VM or container (shutdown, then start; applies pending config changes) and waits for the task.                                                                                                                  | `vmid`*, `timeout_seconds`                                                                               |
| `pve_snapshot_create`     | write       | Takes a snapshot of a VM or container (disks and config; for running VMs optionally RAM with vmstate=true) and waits for the task.                                                                                                        | `vmid`_, `snapname`_, `description`, `vmstate`                                                           |
| `pve_backup_create`       | write       | Starts a vzdump backup of exactly one VM or container on its node and waits for the task (backups often take longer; then use pve_task_status).                                                                                           | `vmid`*, `storage`, `mode`, `compress`, `notes_template`, `protected`                                    |
| `pve_guest_clone`         | write       | Clones a VM, container or template to a new guest.                                                                                                                                                                                        | `vmid`*, `newid`, `name`, `target_node`, `full`, `storage`, `snapname`, `pool`, `description`, `dry_run` |
| `pve_guest_migrate`       | write       | Migrates a VM or container to another cluster node.                                                                                                                                                                                       | `vmid`_, `target`_, `online`, `with_local_disks`, `restart`, `target_storage`, `dry_run`                 |
| `pve_guest_config_update` | write       | Changes a small allow-list of settings of a VM or container. Both: cores, memory (MiB), name (hostname for containers), description, tags, onboot, cpulimit, startup, protection (can only be turned on). VMs only: balloon (MiB), agent, sockets, cpu, machine, bios, ostype, numa, tablet, hotplug. Containers only: swap (MiB), features ({nesting}, merged into the existing flags; see Container feature flags). `delete` resets balloon, description, tags, onboot, cpulimit, startup, agent, sockets, cpu, machine, bios, numa, tablet or hotplug. | `vmid`*, `changes`*, `delete`, `digest`, `dry_run` |
| `pve_guest_create`        | write       | Creates a new VM (KVM) or container (LXC) on a node: one disk, one network device, for a VM optionally an installation ISO, for a container an OS template (always unprivileged) and optionally `nesting`. Both: onboot, startup, protection. | `type`*, `node`*, `name`*, `storage`*, `template` (containers), `iso`, `disk_gb`, `cores`, `memory_mb`, `bridge`, `vmid`, `onboot`, `startup`, `protection`, `features` and `nesting` (containers), `start`, `dry_run` |
| `pve_guest_stop`          | destructive | Immediately powers off a VM or kills a container, like pulling the power plug; unsaved data inside the guest can be lost.                                                                                                                 | `vmid`*                                                                                                  |
| `pve_snapshot_rollback`   | destructive | Resets a VM or container to a snapshot: all changes to disks (and RAM, if the snapshot has it) since then are lost; the guest is stopped during the rollback.                                                                             | `vmid`_, `snapname`_, `start_after`                                                                      |
| `pve_snapshot_delete`     | destructive | Permanently deletes one snapshot of a VM or container (its disk snapshot data is removed; the running state is not affected).                                                                                                             | `vmid`_, `snapname`_                                                                                     |
| `pve_backup_delete`       | destructive | Permanently deletes one backup (a vzdump archive or a Proxmox Backup Server snapshot) by its volume id. Only backup volumes are accepted, never ISO images, templates or disks. Refused for protected backups. The guest and its other backups are not touched. | `volid`*, `node`                                                                                         |
| `pve_guest_delete`        | destructive | Permanently destroys a stopped VM or container together with all its disks and snapshots.                                                                                                                                                 | `vmid`_, `expected_name`_, `purge`                                                                       |

### Privileges per tool

The tables show what the connector's capability check expects, as in the connection test. "Any valid token" means the connector asks for nothing special; Proxmox still filters the data. `(/vms)` means the privilege must be held on `/vms` or on the guest paths below it, and so on for the other scopes. All guest tools also need `VM.Audit` because the guest is looked up through `/cluster/resources`.

| Tool                      | Privileges (PVE 9)                                                              |
| ------------------------- | ------------------------------------------------------------------------------- |
| `pve_cluster_status`      | Sys.Audit (/)                                                                   |
| `pve_node_list`           | any valid token                                                                 |
| `pve_node_status`         | Sys.Audit (/nodes)                                                              |
| `pve_resource_list`       | any valid token                                                                 |
| `pve_guest_list`          | VM.Audit (/vms)                                                                 |
| `pve_guest_status`        | VM.Audit (/vms)                                                                 |
| `pve_guest_config`        | VM.Audit (/vms)                                                                 |
| `pve_guest_agent_info`    | VM.Audit (/vms) + VM.GuestAgent.Audit or VM.GuestAgent.Unrestricted (/vms)      |
| `pve_snapshot_list`       | VM.Audit (/vms)                                                                 |
| `pve_storage_list`        | Datastore.Audit or Datastore.AllocateSpace (/storage)                           |
| `pve_storage_content`     | Datastore.Audit or Datastore.AllocateSpace (/storage)                           |
| `pve_backup_list`         | Datastore.Audit or Datastore.AllocateSpace (/storage)                           |
| `pve_backup_job_list`     | Sys.Audit (/)                                                                   |
| `pve_task_list`           | any valid token                                                                 |
| `pve_task_status`         | any valid token                                                                 |
| `pve_task_log`            | any valid token                                                                 |
| `pve_network_list`        | any valid token                                                                 |
| `pve_firewall_rules`      | VM.Audit (/vms)                                                                 |
| `pve_guest_migrate_check` | VM.Audit (/vms) + VM.Migrate (/vms)                                             |
| `pve_guest_start`         | VM.Audit (/vms) + VM.PowerMgmt (/vms)                                           |
| `pve_guest_shutdown`      | VM.Audit (/vms) + VM.PowerMgmt (/vms)                                           |
| `pve_guest_reboot`        | VM.Audit (/vms) + VM.PowerMgmt (/vms)                                           |
| `pve_snapshot_create`     | VM.Audit (/vms) + VM.Snapshot (/vms)                                            |
| `pve_backup_create`       | VM.Audit (/vms) + VM.Backup (/vms) + Datastore.AllocateSpace (/storage)         |
| `pve_guest_clone`         | VM.Audit (/vms) + VM.Clone (/vms) + VM.Allocate (/vms) + Datastore.AllocateSpace (/storage) + SDN.Use (/sdn/zones) |
| `pve_guest_migrate`       | VM.Audit (/vms) + VM.Migrate (/vms)                                             |
| `pve_guest_config_update` | VM.Audit (/vms) + any of VM.Config.CPU, VM.Config.Memory, VM.Config.HWType, VM.Config.Network, VM.Config.Options (/vms); per setting: CPU for cores, cpulimit, sockets, cpu, numa; Memory for memory, balloon, swap; HWType for machine, tablet, hotplug; Options for VM name, description, tags, onboot, startup, protection, agent, bios, ostype; Network for container name; VM.Allocate (/vms) for features.nesting (partly allowed if some are missing) |
| `pve_guest_create` | VM.Allocate + VM.Config.Disk + VM.Config.CPU + VM.Config.Memory + VM.Config.Network + VM.Config.Options (/vms) + Datastore.AllocateSpace (/storage) + SDN.Use (/sdn/zones); VM.Config.HWType for VMs and VM.Config.CDROM for `iso` (partly allowed otherwise) |
| `pve_guest_stop`          | VM.Audit (/vms) + VM.PowerMgmt (/vms)                                           |
| `pve_snapshot_rollback`   | VM.Audit (/vms) + VM.Snapshot or VM.Snapshot.Rollback (/vms)                    |
| `pve_snapshot_delete`     | VM.Audit (/vms) + VM.Snapshot (/vms)                                            |
| `pve_backup_delete`       | Datastore.Allocate or Datastore.AllocateSpace (/storage), and VM.Backup (/vms) unless Datastore.Allocate is held |
| `pve_guest_delete`        | VM.Audit (/vms) + VM.Allocate (/vms)                                            |

On PVE 8, `pve_guest_agent_info` needs `VM.Monitor` instead of the two `VM.GuestAgent.*` privileges. Before PVE 8, `pve_guest_clone` and `pve_guest_create` do not need `SDN.Use`.

## Creating guests

`pve_guest_create` creates either kind of guest; `type` decides which:

| | VM (`type: qemu`, KVM) | Container (`type: lxc`) |
| --- | --- | --- |
| Disk | one VirtIO SCSI disk of `disk_gb` (default 32) on `storage` | root disk of `disk_gb` (default 8) on `storage` |
| Network | one VirtIO device on `bridge` (default `vmbr0`), optional `vlan` | `eth0` on `bridge`, `ip` as `dhcp` (default) or address/prefix with `gateway`, optional `vlan` |
| System | optional installation `iso` in the CD drive; `ostype`, `bios` (`ovmf` adds an EFI disk), `cpu_type`, `guest_agent` | OS `template` (required); always unprivileged; optional `features` (`nesting` is a shorthand for `features.nesting`) |
| Access | through the VM console in Proxmox VE | `ssh_public_keys` for root; no password is ever set |
| Boot and protection | `onboot` (start at node boot), `startup` (`order=N,up=N,down=N`), `protection` | the same |
| Defaults | 1 core, 2048 MiB memory | 1 core, 512 MiB memory, 512 MiB swap |

Without `vmid` the next free id is used. `dry_run: true` resolves the id and shows the settings without creating anything. The guest is not started unless `start: true`. Find the inputs with `pve_node_list`, `pve_storage_list`, `pve_network_list` and `pve_storage_content` (content `iso` or `vztmpl`). Arguments of the other guest type are refused, not ignored. To copy an existing guest or template, use `pve_guest_clone`.

`startup` is `order=N,up=N,down=N` (any of the three, each at most once): `order` is the position in the boot sequence (lower starts first and shuts down last), `up` and `down` are the seconds to wait after starting or before shutting down the next guest. It only takes effect together with `onboot`. `protection: true` makes Proxmox refuse to remove the guest or its disks; see [Protected guests](#protected-guests). The result of a create shows the settings used.

### Changing guest settings

`pve_guest_config_update` changes only the settings in its allow-list. Passing a key of the other guest type (for example `swap` for a VM or `balloon` for a container) is refused with `invalid_argument`, not ignored.

| Applies to | `changes` keys |
| --- | --- |
| VMs and containers | `cores`, `memory` (MiB), `name` (the hostname of a container), `description`, `tags` (replaces all), `onboot`, `cpulimit`, `startup`, `protection` (can only be turned on) |
| VMs only | `balloon` (MiB), `agent`, `sockets`, `cpu` (model; replaces any flags), `machine` (replaces the whole setting), `bios`, `ostype`, `numa`, `tablet`, `hotplug` (list; `[]` = off) |
| Containers only | `swap` (MiB), `features` |

`delete` resets `balloon`, `description`, `tags`, `onboot`, `cpulimit`, `startup`, `agent`, `sockets`, `cpu`, `machine`, `bios`, `numa`, `tablet` and `hotplug`. `protection`, `name`, `cores`, `memory`, `swap` and `ostype` cannot be deleted. The result is a diff `{key: {from, to}}`; `dry_run: true` only shows it. Setting `bios` to `ovmf` on a VM without an EFI disk returns a hint, because this tool cannot add one. Changes Proxmox cannot apply to a running guest stay pending until the next reboot.

```json
{ "vmid": 200, "changes": { "onboot": true, "startup": "order=2,up=30" } }
```

Each setting is checked against its own Proxmox privilege (see [Privileges per tool](#privileges-per-tool)). `protection` goes one way only: the tool can turn it on, but never off. The destructive tools of this gateway refuse protected guests, so a write tool that could lift the flag would undo that guard. Turn it off in Proxmox VE if you need to.

### Container feature flags

`features` (on `pve_guest_create` and `pve_guest_config_update`, containers only) currently supports one flag, `nesting`. On `pve_guest_create`, `nesting: true` is the same as `features: {"nesting": true}`; giving both with different values is refused.

| Flag | Effect |
| --- | --- |
| `nesting` | Exposes procfs and sysfs as needed for nested containers (Docker, LXC in LXC) and for systemd in many current templates. Containers created by the gateway are always unprivileged, but processes inside see more of the host. |

Changing `nesting` on an unprivileged container needs `VM.Allocate` on the container. Proxmox VE lets only `root@pam` itself, never an API token, change the other feature flags (`keyctl`, `fuse`, `mknod`, `mount`), so the gateway does not offer them: set them in Proxmox VE if you need them. The gateway never touches flags that are already set: on `pve_guest_config_update`, `features` is **merged** into the container's existing flags, so enabling `nesting` keeps an existing `keyctl=1`, and `features: {"nesting": false}` removes only `nesting`.

```json
{ "vmid": 200, "changes": { "features": { "nesting": true } } }
```

Whenever a call turns `nesting` on, the result carries `security_notes` that say what it allows. The same change is visible in the audit log: the gateway logs the arguments as given. Turning it off produces no note.

## Long-running tasks

Starting, stopping, snapshotting, backing up, cloning, migrating and deleting create a Proxmox task (a UPID such as `UPID:pve1:...`). The tool waits for it:

- `wait_seconds` sets how long (default 20, maximum 45, `0` returns the UPID immediately).
- A finished task returns `status: "stopped"`, `ok`, `exitstatus` and `duration_seconds`. A failed task returns an error result with the last log lines. `exitstatus` of `OK` or `WARNINGS: n` counts as success.
- A task that is still running returns `status: "running"`, the `upid` and a hint. The task keeps running in Proxmox.
- Call `pve_task_status` with the `upid` and `wait_seconds` (up to 45) to wait further, and `pve_task_log` to read the output.

The gateway ends any tool call after 60 seconds. This does not cancel the Proxmox task. Backups and migrations often take longer than 45 seconds: expect `running` and poll.

## Destructive tools: two-step confirmation

The five destructive tools never act on the first call.

1. The caller invokes the tool without `confirmation_token`. Nothing changes. The tool returns `confirmation_required: true`, a `preview` (guest, status, what will be lost, such as disks and snapshots) and a `confirmation_token`.
2. The model shows the preview to the user. If the user agrees, it calls the tool again with exactly the same arguments plus the token.

The token is valid for 120 seconds and works once. It is bound to the caller, the server, the tool, the arguments and the guest's current configuration digest. If the arguments differ, the guest changed in between, the token expired or was used, or the gateway restarted, the call fails with `confirmation_invalid` and the model has to request a new preview.

`pve_guest_delete` adds more checks: `expected_name` must equal the guest's current name, and the guest must be stopped.

`pve_backup_delete` takes the `volid` of a backup from `pve_backup_list`. It accepts nothing else: the id must have the form of a vzdump archive or a Proxmox Backup Server snapshot on a `backup/` path, so ISO images, templates and disks cannot be named. The preview shows the guest id, size, creation time, notes and how many other backups of that guest the storage holds. A backup with the protected flag is refused; lift the flag in Proxmox VE first.

The confirmation is a speed bump for the model, not an authorization check. A model that is told to confirm can pass the token on in the same turn. Use grants, risk caps and read-only tokens for unattended agents.

## Protected guests

Proxmox has a per-guest `protection` flag. The four destructive tools (`pve_guest_stop`, `pve_snapshot_rollback`, `pve_snapshot_delete`, `pve_guest_delete`) refuse to touch a guest with protection enabled and return: "Guest N has protection enabled in Proxmox VE; destructive operations through this gateway are refused. Remove the protection flag in Proxmox VE first if this is intended."

Only these four check the guest flag (`pve_backup_delete` checks the protected flag of the backup itself). Write tools such as `pve_guest_shutdown` or `pve_guest_migrate` do not. Setting `protection` on important guests is a cheap second line of defence. `pve_guest_create` and `pve_guest_config_update` can turn the flag on but never off, so a write tool cannot lift the guard; turn it off in Proxmox VE.

## What is deliberately not exposed

The connector can only call the endpoints it declares; there is no generic API proxy. Not available:

- Guest agent commands beyond OS and network information (no exec, no file access).
- Consoles, terminals and the QEMU monitor.
- `/access/*` administration (users, tokens, ACLs, realms). The connector only reads the token's own permissions for the connection test.
- Node power, node configuration, services, certificates, updates.
- Storage, Ceph, SDN, HA and cluster configuration.
- Disk changes on existing guests, restoring or deleting backups, firewall changes. Firewall rules can only be listed.
- When creating guests: privileged containers, passwords, bind mounts and extra mount points, passthrough devices, hook scripts, raw QEMU arguments, cloud-init and more than one disk or network device. `pve_guest_create` builds every Proxmox option itself from its validated inputs; nothing is passed through.
- Configuration changes other than the allow-list of `pve_guest_config_update` (see [Changing guest settings](#changing-guest-settings)). Disks, network devices, mount points, devices, hook scripts and raw QEMU options are not in it, and neither is turning `protection` off. Container feature flags other than `nesting` are not in it (see [Container feature flags](#container-feature-flags)).

## Known limitations

- One base URL per server. There is no failover between cluster nodes; point it at a node or a stable address in front of the cluster.
- Tested only against a fake of the API, not against a real cluster. PVE 8.x is best effort.
- A tool result is shortened to about 25,000 characters. Long lists are paged with `limit` and `cursor`; use filters.
- A response from Proxmox larger than 8 MiB is refused with `response_too_large`.
- Guest tools find the guest through `/cluster/resources`. A token without `VM.Audit` on the guest gets "Guest N was not found (or the API token lacks VM.Audit on /vms/N)".
- The connection test checks the privileges a tool needs in general, not those that depend on the object or arguments of one call (for example `SDN.Use` on exactly the bridges of the guest being cloned, or `Datastore.AllocateSpace` on a migration's target storage). A tool shown as allowed can still be refused by Proxmox for a particular guest; the tool then returns a permission error that names the check.
- Proxmox privileges cannot separate write from destructive (see above).
