import type { FieldDescriptor } from '@zorma/core';
import { describe, expect, it } from 'vitest';
import { splitFields, toFieldSpec } from './connector-form.ts';

const url: FieldDescriptor = {
  name: 'baseUrl',
  kind: 'url',
  required: true,
  secret: false,
  title: 'Base URL',
  placeholder: 'https://pve.example.test:8006',
};
const secret: FieldDescriptor = {
  name: 'tokenSecret',
  kind: 'string',
  required: true,
  secret: true,
  title: 'API token secret',
};

describe('toFieldSpec', () => {
  it('renames title, default and options', () => {
    expect(
      toFieldSpec({
        name: 'realm',
        kind: 'enum',
        required: false,
        secret: false,
        title: 'Realm',
        defaultValue: 'pam',
        options: ['pam', 'pve'],
      }),
    ).toEqual({
      name: 'realm',
      kind: 'enum',
      label: 'Realm',
      required: false,
      secret: false,
      default: 'pam',
      options: [
        { value: 'pam', label: 'pam' },
        { value: 'pve', label: 'pve' },
      ],
    });
  });
  it('never marks a switch as required', () => {
    expect(
      toFieldSpec({ name: 'x', kind: 'boolean', required: true, secret: false, title: 'X' })
        .required,
    ).toBe(false);
  });
});

describe('splitFields', () => {
  it('separates config from secret fields', () => {
    const { config, secrets } = splitFields([url, secret]);
    expect(config.map((f) => f.name)).toEqual(['baseUrl']);
    expect(secrets.map((f) => f.name)).toEqual(['tokenSecret']);
  });
});
