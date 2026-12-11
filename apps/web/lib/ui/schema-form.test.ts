import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  fieldsFromZodObject,
  initialValues,
  toPayload,
  validateValues,
  type FieldSpec,
} from './schema-form.ts';

const fields: FieldSpec[] = [
  { name: 'baseUrl', kind: 'url', label: 'Base URL', required: true, secret: false },
  {
    name: 'timeout',
    kind: 'number',
    label: 'Timeout',
    required: false,
    secret: false,
    default: 30,
  },
  {
    name: 'realm',
    kind: 'enum',
    label: 'Realm',
    required: true,
    secret: false,
    options: [
      { value: 'pam', label: 'pam' },
      { value: 'pve', label: 'pve' },
    ],
    default: 'pam',
  },
  { name: 'verbose', kind: 'boolean', label: 'Verbose', required: false, secret: false },
  { name: 'token', kind: 'string', label: 'API token', required: true, secret: true },
];

describe('initialValues', () => {
  it('uses defaults, existing values and never prefills secrets', () => {
    expect(initialValues(fields, { baseUrl: 'https://x.test', token: 'leak' })).toEqual({
      baseUrl: 'https://x.test',
      timeout: '30',
      realm: 'pam',
      verbose: false,
      token: '',
    });
  });
});

describe('validateValues', () => {
  const valid = {
    baseUrl: 'https://pve.test:8006',
    timeout: '10',
    realm: 'pve',
    verbose: false,
    token: 's3cret',
  };

  it('accepts valid values', () => {
    expect(validateValues(fields, valid)).toEqual({});
  });

  it('reports required, url, number and enum errors by field', () => {
    const errors = validateValues(fields, {
      ...valid,
      baseUrl: 'http://x.test',
      timeout: 'abc',
      realm: 'zzz',
      token: '',
    });
    expect(Object.keys(errors).sort()).toEqual(['baseUrl', 'realm', 'timeout', 'token']);
    expect(validateValues(fields, { ...valid, baseUrl: '' }).baseUrl).toBe('Base URL is required.');
  });

  it('lets a stored secret stay empty', () => {
    expect(validateValues(fields, { ...valid, token: '' }, { secretsSet: ['token'] })).toEqual({});
  });
});

describe('toPayload', () => {
  it('splits config from secrets, coerces numbers and drops untouched secrets', () => {
    const values = {
      baseUrl: ' https://pve.test ',
      timeout: '15',
      realm: 'pve',
      verbose: true,
      token: 'abc',
    };
    expect(toPayload(fields, values)).toEqual({
      config: { baseUrl: 'https://pve.test', timeout: 15, realm: 'pve', verbose: true },
      secrets: { token: 'abc' },
    });
    expect(toPayload(fields, { ...values, token: '' }).secrets).toEqual({});
  });
});

describe('fieldsFromZodObject', () => {
  it('maps schema types, wrappers and metadata', () => {
    const schema = z.object({
      baseUrl: z
        .url()
        .meta({
          label: 'Base URL',
          description: 'API root',
          placeholder: 'https://pve.example.test:8006',
        }),
      verifyTasks: z.boolean().default(true),
      realm: z.enum(['pam', 'pve']).default('pam'),
      timeoutSeconds: z.number().optional(),
      nodeName: z.string().meta({ description: 'Node' }),
    });
    const result = fieldsFromZodObject(schema);
    const byName = Object.fromEntries(result.map((f) => [f.name, f]));
    expect(byName.baseUrl).toMatchObject({
      kind: 'url',
      label: 'Base URL',
      required: true,
      secret: false,
      placeholder: 'https://pve.example.test:8006',
    });
    expect(byName.verifyTasks).toMatchObject({ kind: 'boolean', default: true, required: false });
    expect(byName.realm).toMatchObject({
      kind: 'enum',
      default: 'pam',
      options: [
        { value: 'pam', label: 'pam' },
        { value: 'pve', label: 'pve' },
      ],
    });
    expect(byName.timeoutSeconds).toMatchObject({
      kind: 'number',
      label: 'Timeout seconds',
      required: false,
    });
    expect(byName.nodeName).toMatchObject({ kind: 'string', description: 'Node', required: true });
  });

  it('marks every field of a secret schema as secret and rejects unsupported types', () => {
    const secrets = fieldsFromZodObject(z.object({ apiToken: z.string() }), { secret: true });
    expect(secrets[0]).toMatchObject({ name: 'apiToken', secret: true, required: true });
    expect(() => fieldsFromZodObject(z.object({ x: z.array(z.string()) }))).toThrow(/unsupported/);
  });
});
