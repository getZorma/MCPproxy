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

/** On/off settings; the form sends `'true'` or `'false'`. */
export interface SettingToggle {
  name: SettingToggleName;
  key: SettingKey;
  label: string;
  help: string;
}

export type SettingToggleName = 'serviceTokensNoExpiry' | 'recordToolArguments';

export const SETTING_TOGGLES: SettingToggle[] = [
  {
    name: 'serviceTokensNoExpiry',
    key: 'token.service_account_no_expiry',
    label: 'Allow service-account tokens that never expire',
    help: 'Administrators may then choose "Never expires" when they create a token for a service account. Personal tokens always expire. Turning it on asks you to confirm again; existing tokens keep their expiry when you turn it off.',
  },
  {
    name: 'recordToolArguments',
    key: 'audit.record_tool_arguments',
    label: 'Record tool arguments',
    help: 'Stores the arguments of every tool call (secrets redacted) in the audit log, shows them in the audit log, the activity pages and the CSV export, and sends them to the syslog server. They can hold personal data, such as recipients, subject and text of an e-mail. When off, new calls keep only a SHA-256 of their arguments, and the arguments of older calls are hidden everywhere (they stay stored until the retention period removes them). Turning it back on shows them again and asks you to confirm again.',
  },
];

export type SettingsFormInput = Record<SettingFieldName | SettingToggleName, string>;

export function settingsToForm(settings: Settings): SettingsFormInput {
  return Object.fromEntries([
    ...SETTING_FIELDS.map((f) => [f.name, String(settings[f.key])]),
    ...SETTING_TOGGLES.map((f) => [f.name, settings[f.key] === true ? 'true' : 'false']),
  ]) as SettingsFormInput;
}
