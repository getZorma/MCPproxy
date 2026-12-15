import { z } from 'zod';

const days = (min: number, max: number) => z.number().int().min(min).max(max);

/** Shortest audit retention that can be configured. */
export const MIN_AUDIT_RETENTION_DAYS = 30;

/**
 * All known settings: name → schema, default and optional cross-field check.
 * Names are the keys of the `settings` table; values are stored as JSON.
 */
export const SETTING_DEFINITIONS = {
  /** Dashboard session is closed after this long without activity. */
  'session.idle_timeout_minutes': {
    schema: z.number().int().min(1).max(1440),
    default: 30,
  },
  /** Dashboard session is closed this long after sign-in, whatever the activity. */
  'session.absolute_timeout_hours': {
    schema: z.number().int().min(1).max(720),
    default: 12,
  },
  /** Lifetime preselected when a personal access token is created. */
  'token.default_lifetime_days': {
    schema: days(1, 3650),
    default: 90,
  },
  /** No token may live longer than this. */
  'token.max_lifetime_days': {
    schema: days(1, 3650),
    default: 365,
  },
  /**
   * Whether administrators may create tokens for service accounts that never expire. Off by
   * default; personal tokens of people always expire. Turning it on needs a recent
   * re-authentication.
   */
  'token.service_account_no_expiry': {
    schema: z.boolean(),
    default: false,
  },
  /**
   * Audit rows older than this are purged by the daily job. At least 30 days, so the trail cannot
   * be wiped quietly; lowering it needs a recent re-authentication (see `SettingsService.set`).
   * TOTP is mandatory by design and therefore not a setting.
   */
  'audit.retention_days': {
    schema: days(MIN_AUDIT_RETENTION_DAYS, 3650),
    default: 90,
  },
  /**
   * Whether the (redacted) arguments of tool calls are recorded: stored in the audit log, shown in
   * the dashboard and its CSV export, and sent to the syslog server. Off: new calls keep only the
   * SHA-256 of their arguments, and the dashboard and export hide the arguments of older rows as
   * well (they stay in the database until the retention purge). Arguments can hold personal data,
   * e.g. recipients, subject and body of an e-mail. Turning it back on shows the stored arguments
   * of older rows again and needs a recent re-authentication.
   */
  'audit.record_tool_arguments': {
    schema: z.boolean(),
    default: true,
  },
  /**
   * Whether users may create their own MCP servers (user-owned instances). Switching it off only
   * blocks creating: existing user-owned instances keep serving and stay manageable by their
   * owner.
   */
  'user_instances.enabled': {
    schema: z.boolean(),
    default: true,
  },
  /** How many live (not deleted) instances one user may own. */
  'user_instances.max_per_user': {
    schema: z.number().int().min(1).max(100),
    default: 10,
  },
  /**
   * Whether user-owned instances may point at non-public addresses (loopback, link-local, RFC
   * 1918, CGNAT, unique-local, …). Off by default: a user-supplied base URL is untrusted and must
   * not turn the gateway into a way into its own network. Turning it on needs a recent
   * re-authentication. Applies to new connections at once, in both directions.
   */
  'user_instances.allow_private_targets': {
    schema: z.boolean(),
    default: false,
  },
} as const satisfies Record<string, { schema: z.ZodType; default: unknown }>;

export type SettingKey = keyof typeof SETTING_DEFINITIONS;

export type SettingValue<K extends SettingKey> = z.infer<(typeof SETTING_DEFINITIONS)[K]['schema']>;

export type Settings = { [K in SettingKey]: SettingValue<K> };

export const SETTING_KEYS = Object.keys(SETTING_DEFINITIONS) as SettingKey[];

export function isSettingKey(name: string): name is SettingKey {
  return Object.hasOwn(SETTING_DEFINITIONS, name);
}

export function defaultSettings(): Settings {
  return Object.fromEntries(
    SETTING_KEYS.map((key) => [key, SETTING_DEFINITIONS[key].default]),
  ) as Settings;
}

/** Changes that remove protection and therefore need a recent re-authentication. */
export function changeNeedsReauth<K extends SettingKey>(
  key: K,
  before: SettingValue<K>,
  after: SettingValue<K>,
): boolean {
  if (key === 'audit.retention_days') return (after as number) < (before as number);
  if (key === 'token.service_account_no_expiry') return after === true && before !== true;
  if (key === 'audit.record_tool_arguments') return after === true && before !== true;
  if (key === 'user_instances.allow_private_targets') return after === true && before !== true;
  return false;
}

/** Rules spanning several settings. Returns an error message, or `null` if consistent. */
export function checkConsistency(settings: Settings): string | null {
  if (settings['token.default_lifetime_days'] > settings['token.max_lifetime_days']) {
    return 'The default token lifetime must not exceed the maximum token lifetime';
  }
  if (settings['session.idle_timeout_minutes'] > settings['session.absolute_timeout_hours'] * 60) {
    return 'The idle timeout must not exceed the absolute session timeout';
  }
  return null;
}
