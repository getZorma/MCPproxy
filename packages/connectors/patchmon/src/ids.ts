import { z } from 'zod';

/**
 * Validators for every value that ends up in a URL path. PatchMon host ids are UUIDs; nothing
 * else may reach a path, so no value can change the path structure.
 */

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): boolean {
  return typeof value === 'string' && UUID_RE.test(value);
}

export const hostIdSchema = z
  .string()
  .regex(UUID_RE, 'Expected a host id (UUID)')
  .transform((s) => s.toLowerCase());

/**
 * A host named by id or name. Accepts the UUID, or exactly the friendly name, hostname or IP
 * address PatchMon shows (case-insensitive).
 */
export const hostRefSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^[^\p{Cc}]+$/u, 'Control characters are not allowed')
  .describe(
    'The host: its id (UUID, the `id` from patchmon_host_list) or exactly its friendly name, hostname or IP address.',
  );

/**
 * A host group name or id for the `hostgroup` filter. PatchMon splits that filter at commas, so a
 * comma would split one name into two.
 */
export const hostGroupSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^[^,\p{Cc}]+$/u, 'Group names with commas or control characters cannot be filtered');
