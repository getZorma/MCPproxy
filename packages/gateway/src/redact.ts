import { createHash } from 'node:crypto';

export const REDACTED = '[REDACTED]';
/** Upper bound for the serialized `argsRedacted` value, in bytes. */
export const MAX_AUDIT_ARGS_BYTES = 4096;
const MAX_DEPTH = 8;

/** Substrings of normalized key names (lowercase, no separators) whose values are never logged. */
const SECRET_KEY_PARTS = [
  'password',
  'passwd',
  'passphrase',
  'secret',
  'token',
  'apikey',
  'authorization',
  'cookie',
  'credential',
  'privatekey',
  'signature',
];

/** True for keys such as `password`, `api_key`, `X-Auth-Token`, `sshKey` or `key`. */
export function isSecretKey(key: string): boolean {
  const k = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SECRET_KEY_PARTS.some((part) => k.includes(part)) || k.endsWith('key');
}

function redactValue(value: unknown, depth: number): unknown {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'bigint' ? value.toString() : value;
  }
  if (depth >= MAX_DEPTH) return '[…]';
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = isSecretKey(k) ? REDACTED : redactValue(v, depth + 1);
  }
  return out;
}

/**
 * Tool arguments for the audit log: values under secret-looking keys replaced, nesting capped, and
 * the serialized size capped at {@link MAX_AUDIT_ARGS_BYTES} (oversized values become a truncated
 * JSON preview).
 */
export function redactArgs(args: unknown): unknown {
  const redacted = redactValue(args, 0);
  const json = JSON.stringify(redacted) ?? 'null';
  if (Buffer.byteLength(json) <= MAX_AUDIT_ARGS_BYTES) return redacted;
  let previewLength = MAX_AUDIT_ARGS_BYTES - 100;
  for (;;) {
    const candidate = {
      truncated: true,
      bytes: Buffer.byteLength(json),
      preview: json.slice(0, previewLength),
    };
    if (Buffer.byteLength(JSON.stringify(candidate)) <= MAX_AUDIT_ARGS_BYTES) return candidate;
    previewLength = Math.floor(previewLength * 0.8);
  }
}

/** JSON with object keys sorted recursively, so equal arguments always hash the same. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? 'null';
}

function sortKeys(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'bigint' ? value.toString() : value;
  }
  if (Array.isArray(value)) return value.map(sortKeys);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value).sort()) {
    out[k] = sortKeys((value as Record<string, unknown>)[k]);
  }
  return out;
}

export function sha256(text: string): Buffer {
  return createHash('sha256').update(text).digest();
}
