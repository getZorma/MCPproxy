import type { FieldDescriptor } from '@zorma/core';
import type { FieldSpec } from './schema-form';

/** Form field for one connector field (`services.connectors.describe(type).fields`). */
export function toFieldSpec(field: FieldDescriptor): FieldSpec {
  const spec: FieldSpec = {
    name: field.name,
    kind: field.kind,
    label: field.title,
    required: field.required && field.kind !== 'boolean',
    secret: field.secret,
  };
  if (field.description !== undefined) spec.description = field.description;
  if (field.placeholder !== undefined) spec.placeholder = field.placeholder;
  if (field.defaultValue !== undefined) spec.default = field.defaultValue;
  if (field.multiline) spec.multiline = true;
  if (field.options) spec.options = field.options.map((value) => ({ value, label: value }));
  return spec;
}

export interface ConnectorFields {
  config: FieldSpec[];
  secrets: FieldSpec[];
}

export function splitFields(fields: readonly FieldDescriptor[]): ConnectorFields {
  const specs = fields.map(toFieldSpec);
  return { config: specs.filter((f) => !f.secret), secrets: specs.filter((f) => f.secret) };
}
