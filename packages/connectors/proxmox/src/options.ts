import { z } from 'zod';

/**
 * Validated guest options shared by pve_guest_create and pve_guest_config_update. Everything
 * here is pure: schemas for the model-facing arguments and helpers that turn them into Proxmox
 * option strings (or merge them into existing ones) without passing caller text through.
 */

export const QEMU_OSTYPES = [
  'l26',
  'l24',
  'win11',
  'win10',
  'win8',
  'win7',
  'solaris',
  'other',
] as const;

/** A CPU model name only (no `,flags=` etc.): the value is written as the whole `cpu` option. */
export const CPU_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * A QEMU machine type only, as accepted by Proxmox VE: `pc`, `q35`, `virt` and versioned forms
 * such as `pc-i440fx-9.0`, `pc-q35-9.2+pve1` or `virt-9.0`. No commas, so no `viommu=` and the
 * like can be smuggled into the option string.
 */
export const MACHINE_RE =
  /^(?:pc|q35|pc(?:-i440fx)?-\d+(?:\.\d+)+(?:\+pve\d+)?(?:\.pxe)?|pc-q35-\d+(?:\.\d+)+(?:\+pve\d+)?(?:\.pxe)?|virt(?:-\d+(?:\.\d+)+)?(?:\+pve\d+)?)$/;

/** Values of the QEMU `hotplug` option this gateway accepts. */
export const QEMU_HOTPLUG = ['network', 'disk', 'usb', 'memory', 'cpu', 'cloudinit'] as const;
export type QemuHotplug = (typeof QEMU_HOTPLUG)[number];

/** PVE booleans inside property strings: 1/0, yes/no, on/off, true/false. */
function onValue(value: string | undefined): boolean {
  return value !== undefined && /^(1|yes|on|true)$/i.test(value);
}

// ---------------------------------------------------------------------------------------------
// startup

const STARTUP_RE = /^(?:order|up|down)=\d{1,6}(?:,(?:order|up|down)=\d{1,6}){0,2}$/;
const STARTUP_MESSAGE = 'Expected e.g. order=1,up=30,down=60 (each key at most once)';

/**
 * The `startup` option: comma-separated `order=N`, `up=N`, `down=N` (N = 0..999999), each key at
 * most once, at least one, any order. Sent to Proxmox as given.
 */
export const startupSchema = z
  .string()
  .max(64)
  .regex(STARTUP_RE, STARTUP_MESSAGE)
  .refine((v) => {
    const keys = v.split(',').map((p) => p.split('=')[0]);
    return new Set(keys).size === keys.length;
  }, STARTUP_MESSAGE)
  .describe(
    'Start/shutdown behaviour, e.g. order=1,up=30,down=60. order = position in the boot sequence (lower starts first, shuts down last); up = seconds to wait after this guest started before the next one starts; down = seconds to wait for this guest to shut down before the next one is shut down. Only takes effect for guests with onboot.',
  );

// ---------------------------------------------------------------------------------------------
// LXC features

/** Boolean sub-keys of `features` the model may set, in canonical order. */
const LXC_FLAGS = ['nesting'] as const;
type LxcFlag = (typeof LXC_FLAGS)[number];

export const lxcFeaturesSchema = z
  .object({
    nesting: z
      .boolean()
      .optional()
      .describe(
        'Allow nesting: exposes procfs/sysfs as needed for nested containers (Docker, LXC in LXC) and by systemd in many current templates. The only flag an API token may change; on an unprivileged container that needs VM.Allocate.',
      ),
  })
  .strict()
  .describe(
    'LXC feature flags. Only nesting can be set; it widens what the container may do on the host kernel. true enables, false disables. Other flags already present on the container (keyctl, fuse, mknod, mount, ...) are left untouched. Changing nesting on an unprivileged container needs VM.Allocate.',
  );
export type LxcFeaturesInput = z.infer<typeof lxcFeaturesSchema>;

/** One `key[=value]` entry of a `features` string, in original order. */
export interface LxcFeatureEntry {
  key: string;
  /** undefined for an entry without `=`. */
  value: string | undefined;
}
export type ParsedLxcFeatures = LxcFeatureEntry[];

/**
 * Parses a PVE `features` value tolerantly: anything that is not a string (undefined, numbers,
 * null) and blank strings give []. Entries are split at `,`, trimmed, empty ones dropped; key and
 * value are split at the first `=` and trimmed. Unknown keys and `=0` values are kept as they
 * are. A repeated key keeps its first position and its last value.
 */
export function parseLxcFeatures(value: unknown): ParsedLxcFeatures {
  if (typeof value !== 'string') return [];
  const out: ParsedLxcFeatures = [];
  for (const part of value.split(',')) {
    const text = part.trim();
    if (!text) continue;
    const eq = text.indexOf('=');
    const key = (eq < 0 ? text : text.slice(0, eq)).trim();
    const val = eq < 0 ? undefined : text.slice(eq + 1).trim();
    if (!key) continue;
    const existing = out.find((e) => e.key === key);
    if (existing) existing.value = val;
    else out.push({ key, value: val });
  }
  return out;
}

/** Joins parsed entries back into `key=value,key2=value2`; '' when there are none. */
export function serializeLxcFeatures(parsed: ParsedLxcFeatures): string {
  return parsed.map((e) => (e.value === undefined ? e.key : `${e.key}=${e.value}`)).join(',');
}

const BOOL_VALUE_RE = /^(0|1|yes|no|on|off|true|false)$/i;

/** Canonical comparison form: boolean entries are normalised to =1 and vanish when off, order is ignored. */
function semantic(parsed: ParsedLxcFeatures): string {
  const parts: string[] = [];
  for (const e of parsed) {
    if (e.value !== undefined && BOOL_VALUE_RE.test(e.value)) {
      if (onValue(e.value)) parts.push(`${e.key}=1`);
    } else {
      parts.push(e.value === undefined ? e.key : `${e.key}=${e.value}`);
    }
  }
  return parts.sort().join(',');
}

export interface LxcFeatureMerge {
  /** Features string to write; undefined when no feature remains set (the key must then be deleted, never written as ''). */
  value: string | undefined;
  /** False when the merged result is semantically identical to `current`. */
  changed: boolean;
  /** Sub-keys this change newly turns on, e.g. ['nesting']. Empty when it only turns things off. */
  widened: string[];
}

/**
 * Merges `changes` into the current `features` value. Only the sub-keys present in `changes` are
 * touched; every other entry (including unknown ones such as `force_rw_sys=1`) is kept.
 *
 * - `true` sets `key=1` (an existing entry that is already on, e.g. `nesting=yes`, stays as is;
 *   an existing off entry is rewritten in place); `false` removes the entry (no `=0` is written).
 * - Existing entries keep their position; new ones are appended.
 * - `changed` compares semantically: entry order, whitespace and `key=0` vs an absent key do not
 *   count. When nothing changed, `value` is `current` unchanged if it is a non-blank
 *   string, otherwise undefined.
 * - When something changed, `value` is the newly serialized string, or undefined if it is empty.
 * - `widened` lists flags going from off to on. Always [] when `changed` is false.
 */
export function mergeLxcFeatures(current: unknown, changes: LxcFeaturesInput): LxcFeatureMerge {
  const before = parseLxcFeatures(current);
  const entries = before.map((e) => ({ ...e }));
  const widened: string[] = [];
  const find = (key: string) => entries.findIndex((e) => e.key === key);

  for (const flag of LXC_FLAGS) {
    const want = changes[flag as LxcFlag];
    if (want === undefined) continue;
    const i = find(flag);
    const wasOn = i >= 0 && onValue(entries[i]!.value);
    if (!want) {
      if (i >= 0) entries.splice(i, 1);
    } else if (!wasOn) {
      widened.push(flag);
      if (i >= 0) entries[i]!.value = '1';
      else entries.push({ key: flag, value: '1' });
    }
  }

  const changed = semantic(before) !== semantic(entries);
  if (!changed) {
    const value = typeof current === 'string' && current.trim() ? current : undefined;
    return { value, changed: false, widened: [] };
  }
  return { value: serializeLxcFeatures(entries) || undefined, changed: true, widened };
}

const FEATURE_NOTES: Record<LxcFlag, string> = {
  nesting:
    'nesting: exposes procfs/sysfs to the container as needed for nested containers and newer systemd; processes inside see more of the host.',
};

/** One security note per widened sub-key, in the given order; unknown entries get a generic note. */
export function lxcFeatureNotes(widened: string[]): string[] {
  return widened.map((w) =>
    Object.hasOwn(FEATURE_NOTES, w)
      ? FEATURE_NOTES[w as LxcFlag]
      : `${w}: widens what the container may do on the host; check the Proxmox VE documentation.`,
  );
}

// ---------------------------------------------------------------------------------------------
// QEMU agent

/** Index of the enabled part (`1`, `0` or `enabled=…`) of a parsed `agent` value, or -1. */
function agentEnabledIndex(parts: string[]): number {
  return parts.findIndex((p) => !p.includes('=') || /^enabled\s*=/.test(p));
}

function agentParts(current: unknown): string[] {
  if (typeof current === 'number' || typeof current === 'boolean') {
    return [current === true || current === 1 ? '1' : '0'];
  }
  if (typeof current !== 'string') return [];
  return current
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
}

/**
 * Whether a QEMU `agent` value (`[enabled=]<1|0>[,fstrim_cloned_disks=…][,type=…]…`) enables the
 * guest agent. Numbers/booleans 1/true count as enabled; undefined, blank or a value without an
 * enabled part count as disabled (the Proxmox default).
 */
export function qemuAgentEnabled(current: unknown): boolean {
  const parts = agentParts(current);
  const i = agentEnabledIndex(parts);
  if (i < 0) return false;
  const p = parts[i]!;
  return onValue(p.includes('=') ? p.slice(p.indexOf('=') + 1).trim() : p);
}

/**
 * Returns the `agent` value with only the enabled part set to 1/0; other sub-options are kept
 * verbatim and in order. A bare enabled part stays bare (`1,type=isa`), an `enabled=` part stays
 * in that form; without an enabled part one is prepended. undefined/blank → '1' or '0'.
 */
export function mergeQemuAgent(current: unknown, enabled: boolean): string {
  const bit = enabled ? '1' : '0';
  const parts = agentParts(current);
  const i = agentEnabledIndex(parts);
  if (i < 0) return [bit, ...parts].join(',');
  parts[i] = parts[i]!.includes('=') ? `enabled=${bit}` : bit;
  return parts.join(',');
}

// ---------------------------------------------------------------------------------------------
// QEMU hotplug

/** Deduplicated, comma-joined hotplug list (given order); [] → '0' (hotplug off). */
export function serializeHotplug(list: readonly QemuHotplug[]): string {
  return list.length ? [...new Set(list)].join(',') : '0';
}

/**
 * Whether a current `hotplug` config value means the same set as `list`. Order and duplicates are
 * ignored; '0' and [] both mean off. '1' (Proxmox shorthand for network,disk,usb) is expanded.
 * undefined → false (no default is assumed).
 */
export function sameHotplug(current: unknown, list: readonly QemuHotplug[]): boolean {
  if (current === undefined || current === null) return false;
  const text = String(current).trim();
  const have =
    text === '0' || text === ''
      ? []
      : text === '1'
        ? ['network', 'disk', 'usb']
        : text.split(',').map((s) => s.trim());
  const a = [...new Set(have)].sort().join(',');
  const b = [...new Set(list)].sort().join(',');
  return a === b;
}
