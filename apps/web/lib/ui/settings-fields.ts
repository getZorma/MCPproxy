// Client-safe: only types are imported from the services. The validation lives in settings-parse.ts.
import type { SettingKey, Settings } from '@zorma/core';

/** The settings the dashboard edits. Ranges mirror `SETTING_DEFINITIONS`; a test keeps them equal. */
export interface SettingField {
  /** Form field name. */
  name: SettingFieldName;
  key: SettingKey;
  label: string;
  unit: string;
  min: number;
  max: number;
  help: string;
}

export type SettingFieldName =
  | 'sessionIdleMinutes'
  | 'sessionAbsoluteHours'
  | 'tokenDefaultDays'
  | 'tokenMaxDays'
  | 'auditRetentionDays';

export const SETTING_FIELDS: SettingField[] = [
  {
    name: 'sessionIdleMinutes',
    key: 'session.idle_timeout_minutes',
    label: 'Idle session timeout',
    unit: 'minutes',
    min: 1,
    max: 1440,
    help: 'A dashboard session ends after this long without activity. Takes effect from the next request.',
  },
  {
    name: 'sessionAbsoluteHours',
    key: 'session.absolute_timeout_hours',
    label: 'Maximum session length',
    unit: 'hours',
    min: 1,
    max: 720,
    help: 'A session ends this long after sign-in, however active it is. Must not be shorter than the idle timeout.',
  },
  {
    name: 'tokenDefaultDays',
    key: 'token.default_lifetime_days',
    label: 'Default token lifetime',
    unit: 'days',
    min: 1,
    max: 3650,
    help: 'Preselected when someone creates a personal access token. Must not exceed the maximum.',
  },
  {
    name: 'tokenMaxDays',
    key: 'token.max_lifetime_days',
    label: 'Maximum token lifetime',
    unit: 'days',
    min: 1,
    max: 3650,
    help: 'No token can live longer than this. Existing tokens keep their expiry.',
  },
  {
    name: 'auditRetentionDays',
    key: 'audit.retention_days',
    label: 'Audit log retention',
    unit: 'days',
    min: 30,
    max: 3650,
    help: 'Audit rows older than this are deleted permanently by a daily job. Lowering it deletes history that cannot be recovered.',
  },
];

export type SettingsFormInput = Record<SettingFieldName, string>;

export function settingsToForm(settings: Settings): SettingsFormInput {
  return Object.fromEntries(
    SETTING_FIELDS.map((f) => [f.name, String(settings[f.key])]),
  ) as SettingsFormInput;
}
