import { z } from 'zod';

/** Instance slug; must match the CHECK constraint on `instances.slug`. */
export const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/**
 * Slugs that would collide with a fixed dashboard route below `/servers/` (`/servers/new`). The
 * instance service refuses them; add every new fixed segment under `/servers/` here.
 */
export const RESERVED_SLUGS: readonly string[] = ['new'];

export const slugSchema = z.string().min(3).max(48).regex(SLUG_PATTERN);

export const TLS_MODES = ['system', 'custom_ca', 'pinned', 'insecure'] as const;
export const tlsModeSchema = z.enum(TLS_MODES);
export type TlsMode = z.infer<typeof tlsModeSchema>;

/** Longest username (`users.username` is `VARCHAR(64)`). */
export const USERNAME_MAX_LENGTH = 64;
/**
 * The one username rule, for the first-run setup and every account created afterwards: 3 to 64
 * ASCII letters, digits, dots, dashes or underscores, starting with a letter or digit. Usernames
 * are compared case-insensitively by the database.
 */
export const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;
/** The rule in words, for error messages and form hints. */
export const USERNAME_RULE_TEXT =
  'Use 3–64 letters, digits, dots, dashes or underscores, starting with a letter or digit.';
/** Trims and checks a new username against {@link USERNAME_PATTERN}. */
export const usernameSchema = z.string().trim().regex(USERNAME_PATTERN, USERNAME_RULE_TEXT);

/** True if `value` (already trimmed) is a valid new username. */
export function isValidUsername(value: string): boolean {
  return USERNAME_PATTERN.test(value);
}

export const USER_ROLES = ['admin', 'user'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const USER_KINDS = ['human', 'service'] as const;
export type UserKind = (typeof USER_KINDS)[number];

export const USER_STATUSES = ['active', 'disabled'] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

export const API_TOKEN_KINDS = ['pat', 'oauth_access', 'oauth_refresh'] as const;
export type ApiTokenKind = (typeof API_TOKEN_KINDS)[number];

export const TOOL_CALL_OUTCOMES = [
  'ok',
  'tool_error',
  'upstream_error',
  'timeout',
  'not_executed',
  /** The client cancelled the call (`notifications/cancelled` or a dropped connection). */
  'cancelled',
] as const;
export type ToolCallOutcome = (typeof TOOL_CALL_OUTCOMES)[number];
