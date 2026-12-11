/** Placeholder written instead of a secret value. */
export const REDACTED = '[REDACTED]';

/** Upper bound for one serialized JSON document stored in an audit row. */
export const MAX_AUDIT_JSON_BYTES = 4096;

const MAX_DEPTH = 8;
const MAX_ENTRIES = 100;
const MAX_STRING_CHARS = 2048;

/**
 * Normalised (lowercase, letters and digits only) key fragments that mark a value as secret.
 * Deliberately broad: a redacted harmless value is cheaper than a leaked secret.
 */
const SECRET_FRAGMENTS = [
  'password',
  'passwd',
  'passphrase',
  'pwd',
  'secret',
  'token',
  'authorization',
  'credential',
  'cookie',
  'totp',
  'recoverycode',
  'signature',
  'privatekey',
];

/** `apiKey`, `ssh-keys`, `key`: the key itself ends in "key"/"keys". */
const KEY_SUFFIX = /keys?$/;

/** Values that look like credentials even under an innocent key. */
const SECRET_VALUE =
  /^\s*(?:bearer|basic)\s+\S|^\s*PVEAPIToken=|^\s*-----BEGIN [A-Z ]*PRIVATE KEY-----/i;

/** Identifiers and settings that merely mention a token; they are not credentials. */
const NOT_SECRET_KEYS = new Set(['tokenid', 'tokenprefix', 'tokenname', 'tokenkind', 'tokentype']);

export function isSecretKey(key: string): boolean {
  const normalised = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normalised === '' || NOT_SECRET_KEYS.has(normalised) || normalised.includes('lifetime')) {
    return false;
  }
  return KEY_SUFFIX.test(normalised) || SECRET_FRAGMENTS.some((f) => normalised.includes(f));
}

function clampString(value: string): string {
  if (value.length <= MAX_STRING_CHARS) return value;
  return `${value.slice(0, MAX_STRING_CHARS)}…[truncated ${value.length - MAX_STRING_CHARS} chars]`;
}

function walk(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  switch (typeof value) {
    case 'string':
      return SECRET_VALUE.test(value) ? REDACTED : clampString(value);
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'boolean':
      return value;
    case 'bigint':
      return value.toString();
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined;
    default:
      break;
  }
  if (value === null) return null;
  const obj = value as object;
  if (obj instanceof Date) return Number.isNaN(obj.getTime()) ? null : obj.toISOString();
  if (obj instanceof Uint8Array) return `[${obj.byteLength} bytes]`;
  if (obj instanceof Error) return { name: obj.name, message: clampString(obj.message) };
  if (depth >= MAX_DEPTH) return '[MaxDepth]';
  if (seen.has(obj)) return '[Circular]';
  seen.add(obj);
  try {
    if (obj instanceof Map) return walk(Object.fromEntries(obj), depth, seen);
    if (obj instanceof Set) return walk([...obj], depth, seen);
    if (Array.isArray(obj)) {
      const out: unknown[] = [];
      for (const item of obj.slice(0, MAX_ENTRIES)) out.push(walk(item, depth + 1, seen) ?? null);
      if (obj.length > MAX_ENTRIES) out.push(`[${obj.length - MAX_ENTRIES} more items]`);
      return out;
    }
    const out: Record<string, unknown> = {};
    const keys = Object.keys(obj);
    for (const key of keys.slice(0, MAX_ENTRIES)) {
      const item = (obj as Record<string, unknown>)[key];
      if (isSecretKey(key)) {
        // Keep the shape (that the field was present), never the value.
        if (item !== undefined) out[key] = REDACTED;
        continue;
      }
      const cleaned = walk(item, depth + 1, seen);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    if (keys.length > MAX_ENTRIES) out['…'] = `[${keys.length - MAX_ENTRIES} more keys]`;
    return out;
  } finally {
    seen.delete(obj);
  }
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Wraps oversized JSON into `{ truncated, originalBytes, preview }` that itself fits `maxBytes`. */
function truncate(json: string, maxBytes: number): unknown {
  const originalBytes = utf8Bytes(json);
  const wrap = (preview: string) => ({ truncated: true, originalBytes, preview });
  let length = Math.max(0, maxBytes - 80);
  for (;;) {
    let preview = json.slice(0, length);
    // Never end on half a surrogate pair.
    if (/[\ud800-\udbff]$/.test(preview)) preview = preview.slice(0, -1);
    const wrapped = wrap(preview);
    const size = utf8Bytes(JSON.stringify(wrapped));
    if (size <= maxBytes || length === 0) return wrapped;
    // Escaping can make the preview larger than its length; shrink by the overshoot.
    length = Math.max(0, Math.min(length - 1, length - (size - maxBytes)));
  }
}

/**
 * Returns a JSON-safe copy of `value` for the audit log: values under secret-looking keys
 * (password, secret, token, key, authorization, cipassword, …) and credential-looking strings
 * are replaced by {@link REDACTED}; the serialized result never exceeds `maxBytes`
 * (default 4 KB), otherwise it is replaced by a `{ truncated: true, … }` marker.
 * Never throws; `undefined` becomes `null`.
 */
export function redact(value: unknown, maxBytes: number = MAX_AUDIT_JSON_BYTES): unknown {
  try {
    const cleaned = walk(value, 0, new WeakSet()) ?? null;
    const json = JSON.stringify(cleaned);
    if (utf8Bytes(json) <= maxBytes) return cleaned;
    return truncate(json, maxBytes);
  } catch {
    return { unserializable: true };
  }
}
