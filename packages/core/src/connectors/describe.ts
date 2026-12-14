import { connectorEndpointKeys, type AnyConnectorDefinition } from '@zorma/connector-sdk';
import { z } from 'zod';

export type FieldKind = 'string' | 'url' | 'number' | 'boolean' | 'enum';

/** One form field, derived from a connector's zod schemas. Serialisable (plain JSON). */
export interface FieldDescriptor {
  /** Key in the config or secrets object. */
  name: string;
  kind: FieldKind;
  required: boolean;
  /** True for fields of `secretSchema`: write-only, never shown again. */
  secret: boolean;
  /** Label; falls back to the field name. */
  title: string;
  description?: string;
  placeholder?: string;
  defaultValue?: string | number | boolean;
  /** `enum` only. */
  options?: string[];
  /** `string` only: render a multi-line input (`.meta({ multiline: true })`). */
  multiline?: boolean;
  /** `number` only. */
  integer?: boolean;
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  /** Regular expression source the value must match (`string` only). */
  pattern?: string;
}

export interface ConnectorDescription {
  type: string;
  displayName: string;
  version: string;
  /**
   * Config keys that decide where the stored secrets are sent; changing one needs re-authentication
   * and the secrets again (`['baseUrl']` unless the connector declares otherwise).
   */
  endpointKeys: string[];
  /**
   * True for a passthrough connector (`ConnectorDefinition.passthrough`): the upstream is an MCP
   * server that the gateway forwards to; there is no tool catalogue and access is all-or-nothing.
   */
  passthrough: boolean;
  /** Config fields first, then secret fields, each in schema order. */
  fields: FieldDescriptor[];
}

type JsonSchemaProperty = {
  type?: string;
  format?: string;
  enum?: unknown[];
  default?: unknown;
  title?: unknown;
  description?: unknown;
  placeholder?: unknown;
  multiline?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
};

type JsonSchemaObject = {
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
};

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function describeFields(
  schema: z.ZodObject,
  secret: boolean,
  connectorType: string,
): FieldDescriptor[] {
  const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as JsonSchemaObject;
  const required = new Set(json.required ?? []);
  const fields: FieldDescriptor[] = [];
  for (const [name, prop] of Object.entries(json.properties ?? {})) {
    const where = `${connectorType}.${name}`;
    let kind: FieldKind;
    if (Array.isArray(prop.enum) && prop.enum.every((v) => typeof v === 'string')) kind = 'enum';
    else if (prop.type === 'string') kind = prop.format === 'uri' ? 'url' : 'string';
    else if (prop.type === 'number' || prop.type === 'integer') kind = 'number';
    else if (prop.type === 'boolean') kind = 'boolean';
    else throw new Error(`Unsupported form field type for ${where}`);

    const field: FieldDescriptor = {
      name,
      kind,
      required: required.has(name),
      secret,
      title: str(prop.title) ?? name,
    };
    const description = str(prop.description);
    if (description) field.description = description;
    const placeholder = str(prop.placeholder);
    if (placeholder) field.placeholder = placeholder;
    if (
      typeof prop.default === 'string' ||
      typeof prop.default === 'number' ||
      typeof prop.default === 'boolean'
    ) {
      field.defaultValue = prop.default;
    }
    if (kind === 'enum') field.options = prop.enum as string[];
    if (kind === 'string') {
      if (prop.multiline === true) field.multiline = true;
      if (prop.minLength !== undefined) field.minLength = prop.minLength;
      if (prop.maxLength !== undefined) field.maxLength = prop.maxLength;
      if (prop.pattern !== undefined) field.pattern = prop.pattern;
    }
    if (kind === 'number') {
      if (prop.type === 'integer') field.integer = true;
      if (prop.minimum !== undefined) field.min = prop.minimum;
      if (prop.maximum !== undefined) field.max = prop.maximum;
    }
    fields.push(field);
  }
  return fields;
}

/** Turns a connector's `configSchema` and `secretSchema` into a form the dashboard can render. */
export function describeConnector(def: AnyConnectorDefinition): ConnectorDescription {
  return {
    type: def.type,
    displayName: def.displayName,
    version: def.version,
    endpointKeys: [...connectorEndpointKeys(def)],
    passthrough: def.passthrough === true,
    fields: [
      ...describeFields(def.configSchema, false, def.type),
      ...describeFields(def.secretSchema, true, def.type),
    ],
  };
}
