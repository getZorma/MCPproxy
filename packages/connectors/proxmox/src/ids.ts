import { z } from 'zod';

/**
 * Validators for every value that ends up in a URL path. They mirror the formats of the PVE API
 * schema (`pve-node`, `pve-vmid`, `pve-storage-id`, `pve-configid`, UPID) and are strict enough
 * that no value can change the path structure.
 */

export const NODE_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
export const STORAGE_RE = /^[a-zA-Z][a-zA-Z0-9\-_.]{0,98}[a-zA-Z0-9]$/;
export const SNAPNAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{1,39}$/;
/**
 * Volume id of a backup: `<storage>:backup/<file>` where file is a vzdump archive
 * (`vzdump-qemu-100-2026_12_10-02_00_00.vma.zst`) or a Proxmox Backup Server snapshot
 * (`vm/100/2026-12-10T02:00:00Z`). Anything else (ISO images, disks, templates, snippets,
 * path tricks) does not match, so a backup tool can never name another kind of volume.
 */
export const BACKUP_VOLID_RE =
  /^([a-zA-Z][a-zA-Z0-9\-_.]{0,98}[a-zA-Z0-9]):backup\/(?:vzdump-(?:qemu|lxc|openvz)-\d{3,9}-\d{4}_\d{2}_\d{2}-\d{2}_\d{2}_\d{2}\.(?:vma|tar)(?:\.(?:gz|lzo|zst))?|(?:vm|ct|host)\/[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)$/;
export const VMID_MIN = 100;
export const VMID_MAX = 999_999_999;

/** `UPID:<node>:<pid>:<pstart>:<starttime>:<type>:<id>:<user>:` (hex fields, user may be a token). */
export const UPID_RE =
  /^UPID:([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?):([0-9A-Fa-f]{8,}):([0-9A-Fa-f]{8,}):([0-9A-Fa-f]{8,}):([^:\s]+):([^:\s]*):([^:\s]+):$/;

/** PVE user id (`user@realm`) plus token name: `user@realm!tokenname`. */
export const TOKEN_ID_RE = /^[^\s:/@!]+@[A-Za-z][A-Za-z0-9.\-_]+![A-Za-z][A-Za-z0-9.\-_]+$/;

export const nodeSchema = z
  .string()
  .regex(NODE_RE, 'Expected a Proxmox node name (letters, digits, hyphens)');
export const vmidSchema = z.number().int().min(VMID_MIN).max(VMID_MAX);
export const storageSchema = z.string().regex(STORAGE_RE, 'Expected a Proxmox storage id');
export const snapnameSchema = z
  .string()
  .regex(SNAPNAME_RE, 'Snapshot names start with a letter and use letters, digits, - and _ (2-40)');
export const backupVolidSchema = z
  .string()
  .regex(
    BACKUP_VOLID_RE,
    'Expected a backup volume id, e.g. backup-nfs:backup/vzdump-qemu-100-2026_12_10-02_00_00.vma.zst (see pve_backup_list)',
  );
export const upidSchema = z.string().regex(UPID_RE, 'Expected a Proxmox task UPID');

const DNS_NAME =
  /^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
/** VM name or container hostname. */
export const dnsNameSchema = z
  .string()
  .regex(DNS_NAME, 'Expected a DNS-style name (letters, digits, hyphens, dots)');
export const poolSchema = z.string().regex(/^[A-Za-z0-9.\-_]{1,64}$/, 'Expected a pool id');
export const tagSchema = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_\-+.]{0,63}$/, 'Invalid tag');

export interface ParsedUpid {
  upid: string;
  node: string;
  pid: number;
  /** Seconds since epoch. */
  starttime: number;
  type: string;
  id: string;
  user: string;
}

export function parseUpid(upid: string): ParsedUpid | undefined {
  const m = UPID_RE.exec(upid);
  if (!m) return undefined;
  return {
    upid,
    node: m[1]!,
    pid: parseInt(m[2]!, 16),
    starttime: parseInt(m[4]!, 16),
    type: m[5]!,
    id: m[6]!,
    user: m[7]!,
  };
}

const PATH_PARAM: Record<string, (v: unknown) => boolean> = {
  node: (v) => typeof v === 'string' && NODE_RE.test(v),
  vmid: (v) => typeof v === 'number' && Number.isInteger(v) && v >= VMID_MIN && v <= VMID_MAX,
  storage: (v) => typeof v === 'string' && STORAGE_RE.test(v),
  snapname: (v) => typeof v === 'string' && SNAPNAME_RE.test(v),
  upid: (v) => typeof v === 'string' && UPID_RE.test(v),
  volume: (v) => typeof v === 'string' && BACKUP_VOLID_RE.test(v),
  type: (v) => v === 'qemu' || v === 'lxc',
};

/**
 * Fills `{placeholder}`s of an API path. Every placeholder must have a validator and a valid
 * value; values are percent-encoded. Throws `TypeError` on anything else.
 */
export function buildPath(template: string, values: Record<string, unknown>): string {
  return template.replace(/\{([a-z]+)\}/g, (_m, name: string) => {
    const check = PATH_PARAM[name];
    const value = values[name];
    if (!check || !check(value)) throw new TypeError(`Invalid path parameter "${name}"`);
    return encodeURIComponent(String(value));
  });
}
