import { randomBytes } from 'node:crypto';
import { RESERVED_SLUGS, Result, SLUG_PATTERN } from '@zorma/shared';
import { USER_SLUG_PREFIX_MAX, USER_SLUG_SUFFIX_LENGTH } from '../user-instances/types.ts';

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

/** 32 symbols without the look-alikes `0`, `1`, `l` and `o`; 5 bits per character. */
const SUFFIX_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

/**
 * The readable part of a user-owned slug: what the user typed (1 to 39 characters, the slug
 * alphabet), or a name derived from the connector type when nothing was given.
 */
export function validateSlugPrefix(
  prefix: string | undefined,
  connectorType: string,
): Result<string, string> {
  if (prefix === undefined || prefix === '') {
    return Result.ok(slugBase(connectorType).slice(0, USER_SLUG_PREFIX_MAX));
  }
  if (prefix.length > USER_SLUG_PREFIX_MAX) {
    return Result.err(`The name must be at most ${USER_SLUG_PREFIX_MAX} characters`);
  }
  if (!SLUG_PATTERN.test(prefix)) {
    return Result.err('Use lowercase letters, digits and single hyphens between them');
  }
  return Result.ok(prefix);
}

/**
 * `<prefix>-<random suffix>`: the slug of a user-owned instance. The suffix (40 random bits) is
 * always appended, so a user can neither take a slug somebody else wants nor find out through a
 * "taken" answer which slugs exist.
 */
export function userSlug(prefix: string): string {
  const bytes = randomBytes(USER_SLUG_SUFFIX_LENGTH);
  let suffix = '';
  for (const byte of bytes) suffix += SUFFIX_ALPHABET[byte & 31];
  return `${prefix}-${suffix}`;
}
