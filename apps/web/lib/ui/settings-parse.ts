import { SETTING_DEFINITIONS, checkConsistency, type SettingKey, type Settings } from '@zorma/core';
import { SETTING_FIELDS, SETTING_TOGGLES, type SettingsFormInput } from './settings-fields';

export type ParsedSettings =
  | { ok: true; values: Partial<Settings>; changed: SettingKey[] }
  | { ok: false; fieldErrors: Record<string, string> };

/**
 * Validates the form: a whole number in range per field (the service's own schemas decide), then
 * the rules that span several settings. `current` gives the values to compare against, so the
 * result lists only what actually changes.
 */
export function parseSettingsForm(input: SettingsFormInput, current: Settings): ParsedSettings {
  const fieldErrors: Record<string, string> = {};
  const next: Record<string, number | boolean> = {};

  for (const field of SETTING_FIELDS) {
    const raw = input[field.name].trim();
    const value = /^\d{1,6}$/.test(raw) ? Number(raw) : Number.NaN;
    const parsed = SETTING_DEFINITIONS[field.key].schema.safeParse(value);
    if (parsed.success) next[field.key] = parsed.data as number;
    else fieldErrors[field.name] = `Enter a whole number from ${field.min} to ${field.max}.`;
  }
  for (const toggle of SETTING_TOGGLES) {
    const raw = input[toggle.name];
    if (raw === 'true' || raw === 'false') next[toggle.key] = raw === 'true';
    else fieldErrors[toggle.name] = 'Choose on or off.';
  }
  if (Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors };

  const merged = { ...current, ...next } as Settings;
  const inconsistent = checkConsistency(merged);
  if (inconsistent) {
    const field = inconsistent.includes('token') ? 'tokenDefaultDays' : 'sessionIdleMinutes';
    return { ok: false, fieldErrors: { [field]: inconsistent } };
  }

  const changed = [...SETTING_FIELDS, ...SETTING_TOGGLES]
    .filter((f) => next[f.key] !== current[f.key])
    .map((f) => f.key);
  return { ok: true, values: next as Partial<Settings>, changed };
}
