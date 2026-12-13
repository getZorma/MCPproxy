import { SLUG_PATTERN } from '@zorma/shared';
import { z } from 'zod';
import { slugFromName } from './slug.ts';

/**
 * Longest slug prefix a user may choose for an own server. Mirrors `USER_SLUG_PREFIX_MAX` in
 * `@zorma/core` (48 minus the hyphen and the 8 character random suffix the service appends).
 */
export const OWN_SLUG_PREFIX_MAX = 39;
/** Length of the random suffix the service appends to an own server's slug. */
export const OWN_SLUG_SUFFIX_LENGTH = 8;

/** Server-side check of the optional slug prefix, matching {@link slugPrefixProblem}. */
export const ownSlugPrefixSchema = z
  .string()
  .trim()
  .max(OWN_SLUG_PREFIX_MAX, `At most ${OWN_SLUG_PREFIX_MAX} characters`)
  .regex(/^(?:[a-z0-9]+(?:-[a-z0-9]+)*)?$/, 'Lowercase letters, digits and single hyphens only')
  .optional();

/** The part of `services.userInstances.limits()` the pages read. */
export interface OwnServerLimits {
  enabled: boolean;
  maxPerUser: number;
  used: number;
  allowPrivateTargets: boolean;
}

export type CreationState =
  | { canCreate: true; summary: string }
  | { canCreate: false; reason: 'disabled' | 'quota'; title: string; message: string };

/** Whether the user may create another own server, and how to say so. */
export function creationState(limits: OwnServerLimits): CreationState {
  if (!limits.enabled) {
    return {
      canCreate: false,
      reason: 'disabled',
      title: 'Creating your own servers is switched off',
      message:
        'An administrator has not enabled personal MCP servers on this gateway. Servers you already have keep working and stay manageable here.',
    };
  }
  if (limits.used >= limits.maxPerUser) {
    return {
      canCreate: false,
      reason: 'quota',
      title: 'You have reached your server limit',
      message: `You can have at most ${limits.maxPerUser} ${limits.maxPerUser === 1 ? 'server' : 'servers'} of your own. Delete one to create another.`,
    };
  }
  return {
    canCreate: true,
    summary: `You have ${limits.used} of ${limits.maxPerUser} personal ${limits.maxPerUser === 1 ? 'server' : 'servers'}.`,
  };
}

/** Suggests a slug prefix from a display name, within the prefix limit. */
export function slugPrefixFromName(name: string): string {
  return slugFromName(name).slice(0, OWN_SLUG_PREFIX_MAX).replace(/-+$/g, '');
}

/** An error message for an unusable slug prefix, or `null`. An empty prefix is fine. */
export function slugPrefixProblem(prefix: string): string | null {
  if (prefix === '') return null;
  if (prefix.length > OWN_SLUG_PREFIX_MAX) return `Use at most ${OWN_SLUG_PREFIX_MAX} characters.`;
  if (!SLUG_PATTERN.test(prefix)) {
    return 'Use lower-case letters, digits and single hyphens between them.';
  }
  return null;
}

/** How the final endpoint path will look: `/mcp/<prefix>-xxxxxxxx`. */
export function slugPreview(prefix: string, fallback: string): string {
  return `${prefix || fallback}-${'x'.repeat(OWN_SLUG_SUFFIX_LENGTH)}`;
}

/** Hint shown next to the base URL field when only public addresses are allowed. */
export function targetHint(limits: Pick<OwnServerLimits, 'allowPrivateTargets'>): string | null {
  return limits.allowPrivateTargets
    ? null
    : 'The base URL must be reachable on a public address. Private, loopback and link-local addresses are refused.';
}
