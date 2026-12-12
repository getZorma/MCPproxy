import { RESERVED_SLUGS, Result, SLUG_PATTERN } from '@zorma/shared';

export const SLUG_MIN = 3;
export const SLUG_MAX = 48;

/**
 * Same rule as the `ck_instances_slug` CHECK constraint, plus the slugs reserved for fixed
 * dashboard routes (`/servers/new` must stay the creation wizard).
 */
export function validateSlug(slug: string): Result<string, string> {
  if (slug.length < SLUG_MIN || slug.length > SLUG_MAX) {
    return Result.err(`Slug must be ${SLUG_MIN} to ${SLUG_MAX} characters`);
  }
  if (!SLUG_PATTERN.test(slug)) {
    return Result.err('Slug may contain lowercase letters, digits and single hyphens between them');
  }
  if (RESERVED_SLUGS.includes(slug)) {
    return Result.err(`"${slug}" is reserved for a dashboard page`);
  }
  return Result.ok(slug);
}

/** `proxmox` → `proxmox`; connector types may contain `_`, slugs may not. */
export function slugBase(connectorType: string): string {
  const base = connectorType
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX - 5);
  return base.length >= 1 ? base : 'instance';
}

/** First of `<base>-1`, `<base>-2`, … that is not in `taken`. */
export function nextFreeSlug(connectorType: string, taken: ReadonlySet<string>): string {
  const base = slugBase(connectorType);
  for (let n = 1; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}
