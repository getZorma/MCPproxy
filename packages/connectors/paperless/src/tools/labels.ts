import { z } from 'zod';
import { PaperlessError } from '../errors.ts';
import { idSchema, singular } from '../ids.ts';
import type { LabelKind } from '../ids.ts';
import { confirmationArg, confirmStep, labelKindSchema, paperlessTool, raw } from '../kit.ts';
import type { Page } from '../kit.ts';
import { compact, DEFAULT_PAGE_SIZE, pageArgs, pageResult } from '../shape.ts';

const KIND_ARG = labelKindSchema.describe('tags, correspondents, document_types or storage_paths.');

const ALGORITHMS = ['none', 'any', 'all', 'literal', 'regex', 'fuzzy', 'auto'] as const;

interface Label {
  id: number;
  name: string;
  slug?: string;
  document_count?: number;
  matching_algorithm?: number;
  match?: string;
  is_insensitive?: boolean;
  color?: string;
  is_inbox_tag?: boolean;
  parent?: number | null;
  path?: string;
  data_type?: string;
  extra_data?: unknown;
  owner?: number | null;
  [key: string]: unknown;
}

function projectLabel(kind: LabelKind | 'custom_fields', l: Label): Record<string, unknown> {
  const algorithm =
    typeof l.matching_algorithm === 'number' ? ALGORITHMS[l.matching_algorithm] : undefined;
  return compact({
    id: l.id,
    name: l.name,
    document_count: l.document_count,
    ...(kind === 'tags'
      ? {
          color: l.color,
          is_inbox_tag: l.is_inbox_tag || undefined,
          parent_id: l.parent ?? undefined,
        }
      : {}),
    ...(kind === 'storage_paths' ? { path: l.path } : {}),
    ...(kind === 'custom_fields' ? { data_type: l.data_type, extra_data: l.extra_data } : {}),
    ...(kind !== 'custom_fields'
      ? {
          matching: algorithm && algorithm !== 'none' ? algorithm : undefined,
          match: l.match || undefined,
        }
      : {}),
    owner_id: l.owner ?? undefined,
  });
}

export const metadataList = paperlessTool({
  name: 'paperless_metadata_list',
  title: 'List tags, correspondents, document types, storage paths or custom fields',
  description:
    "Lists the labels that documents are filed with: `tags`, `correspondents`, `document_types`, `storage_paths` or `custom_fields` (choose with `kind`), with id, name and the number of documents each has, sorted by name. Tags also show colour, inbox flag and parent; storage paths their path template; custom fields their data type and options (select options are listed with their ids). `matching` shows how Paperless-ngx assigns the label automatically (any, all, literal, regex, fuzzy, auto) and the `match` pattern. Use it to find the ids that paperless_document_search, paperless_document_update and the other tools need. Only labels the token's user may view are listed.",
  risk: 'read',
  input: z.object({
    kind: z
      .enum(['tags', 'correspondents', 'document_types', 'storage_paths', 'custom_fields'])
      .describe(
        'What to list: tags, correspondents, document_types, storage_paths or custom_fields.',
      ),
    name_contains: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe('Case-insensitive substring of the name.'),
    ...pageArgs,
  }),
  async run(args, ctx) {
    const page = args.page ?? 1;
    const pageSize = args.page_size ?? DEFAULT_PAGE_SIZE;
    const res = await ctx.client.get<Page<Label>>(
      { resource: args.kind },
      {
        query: { name__icontains: args.name_contains, ordering: 'name', page, page_size: pageSize },
        signal: ctx.signal,
      },
    );
    return pageResult(
      res.results.map((l) => projectLabel(args.kind, l)),
      { page, total: res.count, pageSize, hasNext: Boolean(res.next) },
      { kind: args.kind },
    );
  },
});

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export const metadataCreate = paperlessTool({
  name: 'paperless_metadata_create',
  title: 'Create a tag, correspondent, document type or storage path',
  description:
    'Creates a new `tag`, `correspondent`, `document_type` or `storage_path` (choose with `kind`, plural form: tags, correspondents, document_types, storage_paths) and returns its id. The new label has no automatic matching: Paperless-ngx never assigns it by itself; assign it with paperless_document_update or paperless_documents_bulk_update. Names must be unique per kind. Tags can have a `color`; storage paths need `path`, the folder/file name template (for example "{{ created_year }}/{{ correspondent }}/{{ title }}"). Check with paperless_metadata_list that the label does not exist yet. Needs permission to add that kind of label.',
  risk: 'write',
  input: z.object({
    kind: KIND_ARG,
    name: z.string().min(1).max(128).describe('Name of the new label (unique within its kind).'),
    color: z
      .string()
      .regex(COLOR_RE, 'Expected a colour like #1e90ff')
      .optional()
      .describe('Tags only: colour as #RRGGBB (default: chosen by Paperless-ngx).'),
    path: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe('Storage paths only (required there): the path template.'),
  }),
  async run(args, ctx) {
    if (args.kind === 'storage_paths' && !args.path) {
      throw new PaperlessError('invalid_argument', 'A storage path needs `path`, its template.', {
        details: { fields: { path: 'required for storage_paths' } },
      });
    }
    if (args.color && args.kind !== 'tags') {
      throw new PaperlessError('invalid_argument', '`color` is only valid for tags.', {
        details: { fields: { color: 'only for tags' } },
      });
    }
    if (args.path && args.kind !== 'storage_paths') {
      throw new PaperlessError('invalid_argument', '`path` is only valid for storage paths.', {
        details: { fields: { path: 'only for storage_paths' } },
      });
    }
    const created = await ctx.client.call<Label>(
      'POST',
      { resource: args.kind },
      {
        json: {
          name: args.name,
          matching_algorithm: 0,
          ...(args.color ? { color: args.color } : {}),
          ...(args.path ? { path: args.path } : {}),
        },
        signal: ctx.signal,
        log: ctx.log,
      },
    );
    return { created: true, kind: args.kind, ...projectLabel(args.kind, created) };
  },
});

export const metadataDelete = paperlessTool({
  name: 'paperless_metadata_delete',
  title: 'Delete a tag, correspondent, document type or storage path',
  description:
    "Deletes one tag, correspondent, document type or storage path (choose with `kind`; custom fields cannot be deleted here). The documents that used it stay but lose that label; deleting a tag also affects its child tags' hierarchy. This cannot be undone. Two-step: the first call (without confirmation_token) changes nothing and returns a preview (name and how many documents carry the label) plus a confirmation_token; after the user agrees, call again with the same arguments and the token. Needs permission to delete that kind of label.",
  risk: 'destructive',
  input: z.object({
    kind: KIND_ARG,
    id: idSchema.describe('Id of the label (see paperless_metadata_list).'),
    confirmation_token: confirmationArg,
  }),
  async run(args, ctx) {
    const label = await ctx.client.get<Label>(
      { resource: args.kind, id: args.id },
      { signal: ctx.signal },
    );
    const step = confirmStep(
      ctx,
      'paperless_metadata_delete',
      args,
      `${label.name}|${label.document_count ?? ''}`,
      {
        action: `Delete ${singular(args.kind)} "${label.name}"`,
        kind: args.kind,
        id: label.id,
        name: label.name,
        document_count: label.document_count,
        effect: `The ${singular(args.kind)} is deleted${
          label.document_count ? ` and removed from ${label.document_count} document(s)` : ''
        }. The documents themselves are kept.`,
      },
    );
    if (!step.proceed) return raw(step.result);
    await ctx.client.call(
      'DELETE',
      { resource: args.kind, id: args.id },
      { signal: ctx.signal, log: ctx.log },
    );
    return { kind: args.kind, id: args.id, name: label.name, deleted: true };
  },
});
