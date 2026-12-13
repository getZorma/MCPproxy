import { SETTING_DEFINITIONS, defaultSettings } from '@zorma/core';
import { describe, expect, it } from 'vitest';
import type { UserInstancesFormInput } from './user-instances-form-types.ts';
import {
  USER_INSTANCE_SETTING_KEYS,
  parseUserInstancesForm,
  perUserRange,
  userInstancesToForm,
} from './user-instances-parse.ts';

describe('user-owned server settings form', () => {
  const current = defaultSettings();
  const form = (patch: Partial<UserInstancesFormInput> = {}): UserInstancesFormInput => ({
    ...userInstancesToForm(current),
    ...patch,
  });

  it('edits settings the service knows', () => {
    for (const key of USER_INSTANCE_SETTING_KEYS) expect(SETTING_DEFINITIONS).toHaveProperty(key);
  });

  it('shows the documented defaults', () => {
    expect(userInstancesToForm(current)).toEqual({
      enabled: 'true',
      maxPerUser: '10',
      allowPrivateTargets: 'false',
    });
  });

  it('reads the per-user range from the service schema', () => {
    const { min, max } = perUserRange();
    const schema = SETTING_DEFINITIONS['user_instances.max_per_user'].schema;
    expect(schema.safeParse(min).success).toBe(true);
    expect(schema.safeParse(max).success).toBe(true);
    expect(schema.safeParse(min - 1).success).toBe(false);
    expect(schema.safeParse(max + 1).success).toBe(false);
  });

  it('reports no changes for the current values', () => {
    expect(parseUserInstancesForm(form(), current)).toEqual({
      ok: true,
      values: {
        'user_instances.enabled': true,
        'user_instances.max_per_user': 10,
        'user_instances.allow_private_targets': false,
      },
      changed: [],
    });
  });

  it('lists exactly what changes', () => {
    const result = parseUserInstancesForm(
      form({ enabled: 'false', allowPrivateTargets: 'true' }),
      current,
    );
    expect(result).toMatchObject({
      ok: true,
      changed: ['user_instances.enabled', 'user_instances.allow_private_targets'],
    });
  });

  it('flags invalid input per field', () => {
    const { max } = perUserRange();
    const result = parseUserInstancesForm(
      form({ enabled: 'yes', maxPerUser: String(max + 1), allowPrivateTargets: '' }),
      current,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(Object.keys(result.fieldErrors).sort()).toEqual([
        'allowPrivateTargets',
        'enabled',
        'maxPerUser',
      ]);
    }
  });

  it('refuses fractions and text for the limit', () => {
    for (const maxPerUser of ['2.5', 'ten', '-1']) {
      expect(parseUserInstancesForm(form({ maxPerUser }), current).ok).toBe(false);
    }
  });
});
