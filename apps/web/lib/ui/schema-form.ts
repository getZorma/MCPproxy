import type { z } from 'zod';

/** Serialisable description of one form field; safe to pass from Server to Client Components. */
export type FieldKind = 'string' | 'url' | 'number' | 'boolean' | 'enum';

export interface FieldOption {
  value: string;
  label: string;
}

export interface FieldSpec {
  name: string;
  kind: FieldKind;
  label: string;
  description?: string;
  placeholder?: string;
  required: boolean;
  /** Secret fields are write-only: their stored value is never sent to the browser. */
  secret: boolean;
  options?: FieldOption[];
  default?: string | number | boolean;
  /** `string` only: a multi-line input (lists, PEM blocks). Line breaks are kept. */
  multiline?: boolean;
}

/** Browser-side value of a field. Numbers are kept as text until submission. */
export type FieldValue = string | boolean;
export type FieldValues = Record<string, FieldValue>;
export type FieldErrors = Record<string, string>;

export interface FormState {
  /** Names of secret fields that already have a stored value ("Set · Replace"). */
  secretsSet?: readonly string[];
}

/** Initial state for a form. Secret fields start empty, even when editing. */
export function initialValues(
  fields: readonly FieldSpec[],
  existing: Readonly<Record<string, unknown>> = {},
): FieldValues {
  const values: FieldValues = {};
  for (const field of fields) {
    const stored = field.secret ? undefined : existing[field.name];
    const fallback = field.default;
    const source = stored ?? fallback;
    if (field.kind === 'boolean') values[field.name] = source === true;
    else values[field.name] = source === undefined || source === null ? '' : String(source);
  }
  return values;
}

function isHttpsUrl(text: string): boolean {
  try {
    return new URL(text).protocol === 'https:';
  } catch {
    return false;
  }
}

function isBlank(value: FieldValue | undefined): boolean {
  return value === undefined || (typeof value === 'string' && value.trim() === '');
}

/** Client-side check that mirrors what the server will verify again with zod. */
export function validateValues(
  fields: readonly FieldSpec[],
  values: Readonly<FieldValues>,
  state: FormState = {},
): FieldErrors {
  const errors: FieldErrors = {};
  for (const field of fields) {
    const value = values[field.name];
    const alreadySet = field.secret && state.secretsSet?.includes(field.name) === true;

    if (field.kind === 'boolean') continue;
    if (isBlank(value)) {
      if (field.required && !alreadySet) errors[field.name] = `${field.label} is required.`;
      continue;
    }
    const text = String(value).trim();
    if (field.kind === 'number' && !Number.isFinite(Number(text))) {
      errors[field.name] = `${field.label} must be a number.`;
    } else if (field.kind === 'url') {
      if (!isHttpsUrl(text)) errors[field.name] = `${field.label} must be a valid https:// URL.`;
    } else if (field.kind === 'enum' && !field.options?.some((o) => o.value === text)) {
      errors[field.name] = `Choose one of the listed values for ${field.label}.`;
    }
  }
  return errors;
}

export interface FormPayload {
  /** Non-secret values, typed (numbers are numbers). */
  config: Record<string, string | number | boolean>;
  /** Secret values the user typed. Untouched secrets are absent, so the stored value is kept. */
  secrets: Record<string, string>;
}

/** Converts validated form values into typed payloads, splitting secrets from config. */
export function toPayload(
  fields: readonly FieldSpec[],
  values: Readonly<FieldValues>,
): FormPayload {
  const payload: FormPayload = { config: {}, secrets: {} };
  for (const field of fields) {
    const value = values[field.name];
    if (field.kind === 'boolean') {
      if (!field.secret) payload.config[field.name] = value === true;
      continue;
    }
    if (isBlank(value)) continue;
    const text = String(value).trim();
    if (field.secret) payload.secrets[field.name] = String(value);
    else payload.config[field.name] = field.kind === 'number' ? Number(text) : text;
  }
  return payload;
}

// --- Deriving field lists from zod object schemas (connector config and secret schemas) --------

/** Metadata a schema author attaches with `.meta({...})`. */
export interface FieldMeta {
  label?: string;
  description?: string;
  placeholder?: string;
  secret?: boolean;
}

function humanize(name: string): string {
  const spaced = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

interface Unwrapped {
  schema: z.ZodType;
  required: boolean;
  default?: unknown;
  meta: FieldMeta;
}

function readMeta(schema: z.ZodType): FieldMeta {
  const meta = schema.meta() as (FieldMeta & { title?: string }) | undefined;
  if (!meta) return {};
  const out: FieldMeta = {};
  const label = meta.label ?? meta.title;
  if (label !== undefined) out.label = label;
  const description = meta.description ?? schema.description;
  if (description !== undefined) out.description = description;
  if (meta.placeholder !== undefined) out.placeholder = meta.placeholder;
  if (meta.secret !== undefined) out.secret = meta.secret;
  return out;
}

function unwrap(schema: z.ZodType): Unwrapped {
  let current = schema;
  let required = true;
  let defaultValue: unknown;
  let meta: FieldMeta = readMeta(current);
  for (;;) {
    const def = (current as unknown as { _zod: { def: Record<string, unknown> } })._zod.def;
    const type = def.type;
    if (type === 'optional' || type === 'nullable' || type === 'default' || type === 'prefault') {
      if (type === 'optional' || type === 'nullable') required = false;
      if (type === 'default' || type === 'prefault') {
        required = false;
        const raw = def.defaultValue;
        defaultValue = typeof raw === 'function' ? (raw as () => unknown)() : raw;
      }
      current = def.innerType as z.ZodType;
      meta = { ...readMeta(current), ...meta };
      continue;
    }
    break;
  }
  const result: Unwrapped = { schema: current, required, meta };
  if (defaultValue !== undefined) result.default = defaultValue;
  return result;
}

/**
 * Derives the field list from a zod object schema. Supports string, `z.url()`, number, boolean
 * and enum fields, with `optional()` / `default()` wrappers. Unsupported field types throw so a
 * connector author notices at development time instead of getting a silently missing field.
 */
export function fieldsFromZodObject(
  schema: z.ZodObject,
  options: { secret?: boolean } = {},
): FieldSpec[] {
  return Object.entries(schema.shape).map(([name, raw]) => {
    const { schema: inner, required, default: dflt, meta } = unwrap(raw as z.ZodType);
    const def = (inner as unknown as { _zod: { def: Record<string, unknown> } })._zod.def;
    let kind: FieldKind;
    let fieldOptions: FieldOption[] | undefined;
    if (def.type === 'string') kind = def.format === 'url' ? 'url' : 'string';
    else if (def.type === 'number') kind = 'number';
    else if (def.type === 'boolean') kind = 'boolean';
    else if (def.type === 'enum') {
      kind = 'enum';
      fieldOptions = Object.values(def.entries as Record<string, string>).map((value) => ({
        value,
        label: value,
      }));
    } else {
      throw new Error(`Field "${name}": unsupported schema type "${String(def.type)}"`);
    }

    const spec: FieldSpec = {
      name,
      kind,
      label: meta.label ?? humanize(name),
      required: kind === 'boolean' ? false : required,
      secret: options.secret === true || meta.secret === true,
    };
    if (meta.description !== undefined) spec.description = meta.description;
    if (meta.placeholder !== undefined) spec.placeholder = meta.placeholder;
    if (fieldOptions) spec.options = fieldOptions;
    if (typeof dflt === 'string' || typeof dflt === 'number' || typeof dflt === 'boolean') {
      spec.default = dflt;
    }
    return spec;
  });
}
