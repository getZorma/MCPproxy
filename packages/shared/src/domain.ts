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
