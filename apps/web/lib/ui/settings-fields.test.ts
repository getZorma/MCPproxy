import { SETTING_DEFINITIONS, defaultSettings } from '@zorma/core';
import { describe, expect, it } from 'vitest';
import { SETTING_FIELDS, settingsToForm, type SettingsFormInput } from './settings-fields.ts';
import { parseSettingsForm } from './settings-parse.ts';

describe('SETTING_FIELDS', () => {
  it.each(SETTING_FIELDS)('$name mirrors the service range for $key', (field) => {
    const schema = SETTING_DEFINITIONS[field.key].schema;
    expect(schema.safeParse(field.min).success).toBe(true);
    expect(schema.safeParse(field.max).success).toBe(true);
    expect(schema.safeParse(field.min - 1).success).toBe(false);
    expect(schema.safeParse(field.max + 1).success).toBe(false);
  });
});

describe('parseSettingsForm', () => {
  const current = defaultSettings();
  const form = (patch: Partial<SettingsFormInput> = {}): SettingsFormInput => ({
    ...settingsToForm(current),
    ...patch,
  });

  it('reports no changes for the current values', () => {
    expect(parseSettingsForm(form(), current)).toMatchObject({ ok: true, changed: [] });
  });

  it('lists exactly what changes', () => {
    const result = parseSettingsForm(form({ auditRetentionDays: '30' }), current);
    expect(result).toMatchObject({
      ok: true,
      changed: ['audit.retention_days'],
      values: { 'audit.retention_days': 30 },
    });
  });

  it('flags every invalid field', () => {
    const result = parseSettingsForm(
      form({ sessionIdleMinutes: '0', tokenMaxDays: '12.5', auditRetentionDays: 'abc' }),
      current,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(Object.keys(result.fieldErrors).sort()).toEqual([
        'auditRetentionDays',
        'sessionIdleMinutes',
        'tokenMaxDays',
      ]);
    }
  });

  it('rejects out-of-range numbers', () => {
    const result = parseSettingsForm(form({ sessionAbsoluteHours: '721' }), current);
    expect(result).toEqual({
      ok: false,
      fieldErrors: { sessionAbsoluteHours: 'Enter a whole number from 1 to 720.' },
    });
  });

  it('checks the rules that span several settings', () => {
    const tokens = parseSettingsForm(form({ tokenDefaultDays: '400' }), current);
    expect(tokens).toMatchObject({
      ok: false,
      fieldErrors: { tokenDefaultDays: expect.any(String) },
    });
    const session = parseSettingsForm(form({ sessionIdleMinutes: '1000' }), current);
    expect(session).toMatchObject({
      ok: false,
      fieldErrors: { sessionIdleMinutes: expect.any(String) },
    });
  });

  it('accepts a change of both ends of a rule together', () => {
    const result = parseSettingsForm(
      form({ tokenDefaultDays: '400', tokenMaxDays: '500' }),
      current,
    );
    expect(result).toMatchObject({
      ok: true,
      changed: ['token.default_lifetime_days', 'token.max_lifetime_days'],
    });
  });

  it('parses the on/off settings and lists them when they change', () => {
    expect(parseSettingsForm(form({ serviceTokensNoExpiry: 'true' }), current)).toMatchObject({
      ok: true,
      changed: ['token.service_account_no_expiry'],
      values: { 'token.service_account_no_expiry': true },
    });
    expect(parseSettingsForm(form({ serviceTokensNoExpiry: 'maybe' }), current)).toMatchObject({
      ok: false,
      fieldErrors: { serviceTokensNoExpiry: expect.any(String) },
    });
  });
});
