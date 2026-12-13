import { SETTING_DEFINITIONS, type SettingKey, type Settings } from '@zorma/core';
import type { PerUserRange, UserInstancesFormInput } from './user-instances-form-types.ts';

/** The settings this section edits, in the order they are written. */
export const USER_INSTANCE_SETTING_KEYS = [
  'user_instances.enabled',
  'user_instances.max_per_user',
  'user_instances.allow_private_targets',
] as const satisfies readonly SettingKey[];

export type UserInstanceSettingKey = (typeof USER_INSTANCE_SETTING_KEYS)[number];

type UserInstanceValues = Pick<Settings, UserInstanceSettingKey>;

const FIELD_OF: Record<UserInstanceSettingKey, keyof UserInstancesFormInput> = {
  'user_instances.enabled': 'enabled',
  'user_instances.max_per_user': 'maxPerUser',
  'user_instances.allow_private_targets': 'allowPrivateTargets',
};

/** The range of `user_instances.max_per_user`, read from the service's own schema. */
export function perUserRange(): PerUserRange {
  const schema = SETTING_DEFINITIONS['user_instances.max_per_user'].schema;
  return { min: schema.minValue ?? 0, max: schema.maxValue ?? 1000 };
}

export function userInstancesToForm(settings: Settings): UserInstancesFormInput {
  return {
    enabled: settings['user_instances.enabled'] ? 'true' : 'false',
    maxPerUser: String(settings['user_instances.max_per_user']),
    allowPrivateTargets: settings['user_instances.allow_private_targets'] ? 'true' : 'false',
  };
}

export type ParsedUserInstances =
  | { ok: true; values: Partial<UserInstanceValues>; changed: UserInstanceSettingKey[] }
  | { ok: false; fieldErrors: Partial<Record<keyof UserInstancesFormInput, string>> };

/**
 * Validates the section's form with the service's own schemas and lists only the settings whose
 * value differs from `current`. The settings service validates again on every write.
 */
export function parseUserInstancesForm(
  input: UserInstancesFormInput,
  current: Settings,
): ParsedUserInstances {
  const fieldErrors: Partial<Record<keyof UserInstancesFormInput, string>> = {};
  const next: Partial<Record<UserInstanceSettingKey, number | boolean>> = {};

  for (const key of ['user_instances.enabled', 'user_instances.allow_private_targets'] as const) {
    const raw = input[FIELD_OF[key]];
    if (raw === 'true' || raw === 'false') next[key] = raw === 'true';
    else fieldErrors[FIELD_OF[key]] = 'Choose on or off.';
  }

  const raw = input.maxPerUser.trim();
  const number = /^\d{1,6}$/.test(raw) ? Number(raw) : Number.NaN;
  const parsed = SETTING_DEFINITIONS['user_instances.max_per_user'].schema.safeParse(number);
  if (parsed.success) next['user_instances.max_per_user'] = parsed.data;
  else {
    const range = perUserRange();
    fieldErrors.maxPerUser = `Enter a whole number from ${range.min} to ${range.max}.`;
  }

  if (Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors };

  const changed = USER_INSTANCE_SETTING_KEYS.filter((key) => next[key] !== current[key]);
  return { ok: true, values: next as Partial<UserInstanceValues>, changed };
}
