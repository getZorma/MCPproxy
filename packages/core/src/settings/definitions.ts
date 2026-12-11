import { z } from 'zod';

const days = (min: number, max: number) => z.number().int().min(min).max(max);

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
  /** Audit rows older than this are purged by the daily job. */
  'audit.retention_days': {
    schema: days(1, 3650),
    default: 90,
  },
  /** Every account must enrol and use TOTP. */
  'auth.require_totp_for_all': {
    schema: z.boolean(),
    default: true,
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
