import { z } from 'zod';

/**
 * Validators for every value that ends up in a URL path. Paperless-ngx object ids are positive
 * integers; nothing else may reach a path, so no value can change the path structure.
 */

export const ID_MAX = 2_147_483_647;

/** Path segments the client may use for resources (`/api/<resource>/`). */
export const RESOURCES = [
  'documents',
  'tags',
  'correspondents',
  'document_types',
  'storage_paths',
  'custom_fields',
  'tasks',
  'statistics',
  'ui_settings',
] as const;
export type Resource = (typeof RESOURCES)[number];

/** Resources that hold labels for documents. */
export const LABEL_KINDS = ['tags', 'correspondents', 'document_types', 'storage_paths'] as const;
export type LabelKind = (typeof LABEL_KINDS)[number];

export const idSchema = z.number().int().min(1).max(ID_MAX);

export function isValidId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= ID_MAX;
}

/** `YYYY-MM-DD`, a real calendar date. */
export const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected a date as YYYY-MM-DD')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
  }, 'Not a valid calendar date');

export function singular(kind: LabelKind): string {
  return {
    tags: 'tag',
    correspondents: 'correspondent',
    document_types: 'document type',
    storage_paths: 'storage path',
  }[kind];
}
