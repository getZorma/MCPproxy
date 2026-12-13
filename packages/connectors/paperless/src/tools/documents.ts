import { z } from 'zod';
import { PaperlessError } from '../errors.ts';
import { dateSchema, idSchema } from '../ids.ts';
import {
  confirmationArg,
  confirmStep,
  documentIdArg,
  loadNames,
  namesWanted,
  paperlessTool,
  projectDocument,
  raw,
} from '../kit.ts';
import type { Page, PaperlessDocument } from '../kit.ts';
import { compact, pageArgs, pageResult, stripMarkup, DEFAULT_PAGE_SIZE } from '../shape.ts';
import { waitForConsumption, WAIT_MAX_SECONDS } from '../tasks.ts';

const ORDERINGS = [
  'created',
  '-created',
  'added',
  '-added',
  'modified',
  '-modified',
  'title',
  '-title',
  'archive_serial_number',
  '-archive_serial_number',
] as const;

const nullableId = idSchema.nullable();

export const documentSearch = paperlessTool({
  name: 'paperless_document_search',
  title: 'Search documents',
  description:
    'Searches and lists documents in Paperless-ngx. `query` is a full-text search over title, OCR content, correspondent, tags and notes (Tantivy syntax: words, "exact phrases", AND/OR/NOT, field filters such as correspondent:acme or tag:invoice, wildcards like inv*); matching documents come with `match`, the matching text snippet with the hits in **bold**, and are ordered by relevance unless `ordering` is set. All other arguments are exact filters that combine with AND. Use `more_like_id` to find documents similar to one you already have. Each result has id, title, created date, correspondent, document type, storage path and tags (id and name), but not the text: call paperless_document_get with the id to read a document. Only documents the token\'s user may view are found. Use paperless_metadata_list to find the ids of tags, correspondents and document types.',
  risk: 'read',
  input: z.object({
    query: z
      .string()
      .min(1)
      .max(500)
      .optional()
      .describe('Full-text search query (Tantivy syntax). Omit to list by filters only.'),
    more_like_id: idSchema
      .optional()
      .describe('Find documents similar to this document id. Cannot be combined with `query`.'),
    title_contains: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('Case-insensitive substring of the title.'),
    content_contains: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        'Case-insensitive substring of the OCR text. Slower than `query` on large archives.',
      ),
    correspondent_id: idSchema.optional().describe('Only documents from this correspondent.'),
    document_type_id: idSchema.optional().describe('Only documents of this document type.'),
    storage_path_id: idSchema.optional().describe('Only documents with this storage path.'),
    tag_ids: z
      .array(idSchema)
      .min(1)
      .max(20)
      .optional()
      .describe('Only documents that carry ALL of these tags.'),
    exclude_tag_ids: z
      .array(idSchema)
      .min(1)
      .max(20)
      .optional()
      .describe('Only documents that carry NONE of these tags.'),
    in_inbox: z
      .boolean()
      .optional()
      .describe('true: only documents with an inbox tag (not yet sorted); false: only the others.'),
    created_after: dateSchema
      .optional()
      .describe('Only documents created on or after this date (YYYY-MM-DD).'),
    created_before: dateSchema
      .optional()
      .describe('Only documents created on or before this date (YYYY-MM-DD).'),
    added_after: dateSchema
      .optional()
      .describe('Only documents added to Paperless on or after this date (YYYY-MM-DD).'),
    added_before: dateSchema
      .optional()
      .describe('Only documents added to Paperless on or before this date (YYYY-MM-DD).'),
    ordering: z
      .enum(ORDERINGS)
      .optional()
      .describe(
        'Sort order; a leading "-" means descending. Default: relevance for `query`, otherwise newest created first.',
      ),
    ...pageArgs,
  }),
  async run(args, ctx) {
    if (args.query && args.more_like_id) {
      throw new PaperlessError(
        'invalid_argument',
        '`query` and `more_like_id` cannot be combined.',
        {
          details: { fields: { more_like_id: 'cannot be combined with query' } },
        },
      );
    }
    const pageSize = args.page_size ?? DEFAULT_PAGE_SIZE;
    const page = args.page ?? 1;
    const res = await ctx.client.get<Page<PaperlessDocument>>(
      { resource: 'documents' },
      {
        query: {
          query: args.query,
          more_like_id: args.more_like_id,
          title__icontains: args.title_contains,
          content__icontains: args.content_contains,
          correspondent__id: args.correspondent_id,
          document_type__id: args.document_type_id,
          storage_path__id: args.storage_path_id,
          tags__id__all: args.tag_ids,
          tags__id__none: args.exclude_tag_ids,
          is_in_inbox: args.in_inbox,
          created__date__gte: args.created_after,
          created__date__lte: args.created_before,
          added__date__gte: args.added_after,
          added__date__lte: args.added_before,
          ordering: args.ordering ?? (args.query || args.more_like_id ? undefined : '-created'),
          page,
          page_size: pageSize,
          truncate_content: true,
        },
        signal: ctx.signal,
      },
    );
    const names = await loadNames(ctx, namesWanted(res.results));
    const items = res.results.map((d) => {
      const base = projectDocument(d, names);
      const match = stripMarkup(d.__search_hit__?.highlights);
      return match ? { ...base, match } : base;
    });
    return pageResult(items, {
      page,
      total: res.count,
      pageSize,
      hasNext: res.next !== null && res.next !== undefined,
    });
  },
});

const CONTENT_DEFAULT = 8_000;
const CONTENT_MAX = 20_000;

export const documentGet = paperlessTool({
  name: 'paperless_document_get',
  title: 'Read a document',
  description:
    'Returns one document: its metadata (title, dates, correspondent, document type, storage path, tags, archive serial number, file name, page count, custom fields with their names and values, notes) and its OCR text. The text comes in chunks of `content_max_chars` characters (default 8000, max 20000) starting at `content_offset`; when `content_next_offset` is present, call again with that offset to read on. Set `include_content` to false to get only the metadata. The text is what the OCR recognised and can contain errors. Select-type custom field values are option ids.',
  risk: 'read',
  input: z.object({
    id: documentIdArg,
    include_content: z
      .boolean()
      .optional()
      .describe('Include the OCR text (default true). false returns metadata only.'),
    content_offset: z
      .number()
      .int()
      .min(0)
      .max(100_000_000)
      .optional()
      .describe('Character offset to start reading the text at (default 0).'),
    content_max_chars: z
      .number()
      .int()
      .min(100)
      .max(CONTENT_MAX)
      .optional()
      .describe(
        `Maximum characters of text to return (default ${CONTENT_DEFAULT}, max ${CONTENT_MAX}).`,
      ),
  }),
  async run(args, ctx) {
    const d = await ctx.client.get<PaperlessDocument>(
      { resource: 'documents', id: args.id },
      { signal: ctx.signal },
    );
    const names = await loadNames(ctx, {
      ...namesWanted([d]),
      custom_fields: (d.custom_fields ?? []).map((f) => f.field),
    });
    const out: Record<string, unknown> = {
      ...projectDocument(d, names),
      user_can_change: d.user_can_change,
      custom_fields: (d.custom_fields ?? []).map((f) =>
        compact({ id: f.field, name: names.custom_fields?.get(f.field), value: f.value }),
      ),
      notes: (d.notes ?? []).map((n) => compact({ id: n.id, created: n.created, note: n.note })),
    };
    if (args.include_content !== false) {
      const text = d.content ?? '';
      const offset = Math.min(args.content_offset ?? 0, text.length);
      const end = Math.min(text.length, offset + (args.content_max_chars ?? CONTENT_DEFAULT));
      out.content = text.slice(offset, end);
      out.content_length = text.length;
      out.content_offset = offset;
      if (end < text.length) out.content_next_offset = end;
    }
    return out;
  },
});

interface Suggestions {
  correspondents?: number[];
  tags?: number[];
  document_types?: number[];
  storage_paths?: number[];
  dates?: string[];
}

export const documentSuggestions = paperlessTool({
  name: 'paperless_document_suggestions',
  title: 'Suggest metadata for a document',
  description:
    "Returns Paperless-ngx's own suggestions for the correspondent, tags, document type, storage path and dates of one document, as computed by its trained classifier from the document text (ids with names; empty lists mean no suggestion). Use it to file a document, then apply what fits with paperless_document_update. Needs permission to change the document.",
  risk: 'read',
  input: z.object({ id: documentIdArg }),
  async run(args, ctx) {
    const s = await ctx.client.get<Suggestions>(
      { resource: 'documents', id: args.id, sub: 'suggestions' },
      { signal: ctx.signal },
    );
    const names = await loadNames(ctx, {
      tags: s.tags,
      correspondents: s.correspondents,
      document_types: s.document_types,
      storage_paths: s.storage_paths,
    });
    const refs = (ids: number[] | undefined, map: Map<number, string> | undefined) =>
      (ids ?? []).map((id) => compact({ id, name: map?.get(id) }));
    return {
      document_id: args.id,
      correspondents: refs(s.correspondents, names.correspondents),
      tags: refs(s.tags, names.tags),
      document_types: refs(s.document_types, names.document_types),
      storage_paths: refs(s.storage_paths, names.storage_paths),
      dates: s.dates ?? [],
    };
  },
});

const customFieldValue = z.union([
  z.string().max(5_000),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.number().int()).max(200),
]);

export const documentUpdate = paperlessTool({
  name: 'paperless_document_update',
  title: 'Update document metadata',
  description:
    'Changes the metadata of one document: title, created date, correspondent, document type, storage path, archive serial number, tags and custom fields. Only the arguments you give are changed. Tags: `tag_ids` replaces the whole tag list, or use `add_tag_ids` / `remove_tag_ids` to change single tags (not together with `tag_ids`). `correspondent_id`, `document_type_id`, `storage_path_id` and `archive_serial_number` take null to clear the value. Custom fields: `set_custom_fields` sets the value of fields (the document gets the field if it has none), `remove_custom_field_ids` removes fields; other fields stay. The document text and file cannot be changed. Returns the new metadata and `previous`, the values before the change. Find ids with paperless_metadata_list. Needs permission to change the document.',
  risk: 'write',
  input: z.object({
    id: documentIdArg,
    title: z.string().min(1).max(128).optional().describe('New title (max 128 characters).'),
    created: dateSchema.optional().describe('New creation date of the document (YYYY-MM-DD).'),
    correspondent_id: nullableId
      .optional()
      .describe('Correspondent id, or null to remove the correspondent.'),
    document_type_id: nullableId
      .optional()
      .describe('Document type id, or null to remove the document type.'),
    storage_path_id: nullableId
      .optional()
      .describe('Storage path id, or null to remove the storage path.'),
    archive_serial_number: z
      .number()
      .int()
      .min(0)
      .max(4_294_967_295)
      .nullable()
      .optional()
      .describe('Archive serial number (unique), or null to clear it.'),
    tag_ids: z
      .array(idSchema)
      .max(100)
      .optional()
      .describe('Replaces all tags of the document with exactly these tag ids ([] removes all).'),
    add_tag_ids: z
      .array(idSchema)
      .min(1)
      .max(100)
      .optional()
      .describe("Tag ids to add, keeping the document's other tags."),
    remove_tag_ids: z
      .array(idSchema)
      .min(1)
      .max(100)
      .optional()
      .describe("Tag ids to remove, keeping the document's other tags."),
    set_custom_fields: z
      .array(
        z.object({
          field_id: idSchema.describe('Id of the custom field (see paperless_metadata_list).'),
          value: customFieldValue.describe(
            'Value matching the field type: text, number, boolean, date as YYYY-MM-DD, select option id, or a list of document ids; null clears the value.',
          ),
        }),
      )
      .min(1)
      .max(50)
      .optional()
      .describe('Custom field values to set.'),
    remove_custom_field_ids: z
      .array(idSchema)
      .min(1)
      .max(50)
      .optional()
      .describe('Ids of custom fields to remove from the document.'),
  }),
  async run(args, ctx) {
    if (args.tag_ids && (args.add_tag_ids || args.remove_tag_ids)) {
      throw new PaperlessError(
        'invalid_argument',
        'Use either tag_ids (replace) or add_tag_ids / remove_tag_ids, not both.',
        { details: { fields: { tag_ids: 'cannot be combined with add_tag_ids/remove_tag_ids' } } },
      );
    }
    const { id: _id, ...changes } = args;
    if (Object.values(changes).every((v) => v === undefined)) {
      throw new PaperlessError('invalid_argument', 'Nothing to change: give at least one field.');
    }
    const current = await ctx.client.get<PaperlessDocument>(
      { resource: 'documents', id: args.id },
      { signal: ctx.signal },
    );
    const body: Record<string, unknown> = {};
    const previous: Record<string, unknown> = {};
    const set = (key: string, prev: unknown, next: unknown) => {
      body[key] = next;
      previous[key] = prev ?? null;
    };
    if (args.title !== undefined) set('title', current.title, args.title);
    if (args.created !== undefined) set('created', current.created?.slice(0, 10), args.created);
    if (args.correspondent_id !== undefined)
      set('correspondent', current.correspondent, args.correspondent_id);
    if (args.document_type_id !== undefined)
      set('document_type', current.document_type, args.document_type_id);
    if (args.storage_path_id !== undefined)
      set('storage_path', current.storage_path, args.storage_path_id);
    if (args.archive_serial_number !== undefined)
      set('archive_serial_number', current.archive_serial_number, args.archive_serial_number);

    const tagsNow = current.tags ?? [];
    let tagsNext: number[] | undefined;
    if (args.tag_ids) tagsNext = [...new Set(args.tag_ids)];
    else if (args.add_tag_ids || args.remove_tag_ids) {
      const remove = new Set(args.remove_tag_ids ?? []);
      tagsNext = [...new Set([...tagsNow, ...(args.add_tag_ids ?? [])])].filter(
        (t) => !remove.has(t),
      );
    }
    if (tagsNext) set('tags', tagsNow, tagsNext);

    if (args.set_custom_fields || args.remove_custom_field_ids) {
      const fields = new Map((current.custom_fields ?? []).map((f) => [f.field, f.value]));
      for (const id of args.remove_custom_field_ids ?? []) fields.delete(id);
      for (const f of args.set_custom_fields ?? []) fields.set(f.field_id, f.value);
      set(
        'custom_fields',
        current.custom_fields ?? [],
        [...fields].map(([field, value]) => ({ field, value })),
      );
    }

    const updated = await ctx.client.call<PaperlessDocument>(
      'PATCH',
      { resource: 'documents', id: args.id },
      { json: body, signal: ctx.signal, log: ctx.log },
    );
    const names = await loadNames(ctx, {
      ...namesWanted([updated]),
      custom_fields: (updated.custom_fields ?? []).map((f) => f.field),
    });
    return {
      id: updated.id,
      changed: Object.keys(body),
      previous,
      document: {
        ...projectDocument(updated, names),
        custom_fields: (updated.custom_fields ?? []).map((f) =>
          compact({ id: f.field, name: names.custom_fields?.get(f.field), value: f.value }),
        ),
      },
    };
  },
});

export const documentNoteAdd = paperlessTool({
  name: 'paperless_document_note_add',
  title: 'Add a note to a document',
  description:
    'Adds a note to a document (shown under "Notes" in the Paperless-ngx web interface, written as the API token\'s user). Existing notes stay. Use it to record findings, follow-ups or why a document was filed a certain way. Notes cannot be edited or removed through this gateway. Needs permission to add notes and to change the document.',
  risk: 'write',
  input: z.object({
    id: documentIdArg,
    note: z.string().min(1).max(5_000).describe('The note text (plain text, max 5000 characters).'),
  }),
  async run(args, ctx) {
    type Note = { id: number; note: string; created?: string };
    const target = { resource: 'documents', id: args.id, sub: 'notes' } as const;
    const posted = await ctx.client.call<Note[]>('POST', target, {
      json: { note: args.note },
      signal: ctx.signal,
      log: ctx.log,
    });
    // Paperless-ngx answers the POST with the notes as they were *before* the new one was added,
    // so read the list again. Without permission to view notes, fall back to the POST answer.
    let notes = posted;
    try {
      notes = await ctx.client.get<Note[]>(target, { signal: ctx.signal });
    } catch (err) {
      if (!(err instanceof PaperlessError) || err.code !== 'permission_denied') throw err;
    }
    const mine = [...notes].reverse().find((n) => n.note === args.note);
    return compact({
      document_id: args.id,
      note_id: mine?.id,
      created: mine?.created,
      notes_total: notes.length,
    });
  },
});

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  webp: 'image/webp',
  txt: 'text/plain',
  csv: 'text/csv',
  md: 'text/markdown',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  rtf: 'application/rtf',
  eml: 'message/rfc822',
};

/** A file name without path parts or characters that could break the multipart header. */
export function safeFilename(input: string): string | undefined {
  const base = input.split(/[\\/]/).pop() ?? '';
  const name = [...base]
    .filter((ch) => ch.charCodeAt(0) > 0x1f && ch.charCodeAt(0) !== 0x7f && ch !== '"')
    .join('')
    .trim()
    .slice(-200);
  return /^[^.].*\.[A-Za-z0-9]{1,8}$/.test(name) ? name : undefined;
}

export const documentUpload = paperlessTool({
  name: 'paperless_document_upload',
  title: 'Upload a document',
  description:
    'Adds a new document to Paperless-ngx. Give the file as base64 (`content_base64`, up to 10 MB decoded) with a `filename` that has the right extension (pdf, png, jpg, tiff, txt, docx, odt, …). Paperless then runs OCR, applies its matching rules and files it; this takes seconds to minutes. The tool waits up to `wait_seconds` for the result and returns the new document id when it is ready, otherwise a `task_id` you can look up with paperless_task_list. A file that is already in the archive is refused as a duplicate. Optional title, created date, correspondent, document type, storage path, tags and archive serial number override what Paperless would assign itself. Needs permission to add documents.',
  risk: 'write',
  input: z.object({
    filename: z
      .string()
      .min(3)
      .max(255)
      .describe(
        'File name with extension, e.g. invoice-2026-03.pdf. Paperless detects the type from the content.',
      ),
    content_base64: z
      .string()
      .min(4)
      .max(Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 16)
      .describe('The file content, base64-encoded (standard alphabet). Max 10 MB decoded.'),
    title: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe('Title (default: derived from the file).'),
    created: dateSchema.optional().describe('Creation date of the document (YYYY-MM-DD).'),
    correspondent_id: idSchema.optional().describe('Correspondent id.'),
    document_type_id: idSchema.optional().describe('Document type id.'),
    storage_path_id: idSchema.optional().describe('Storage path id.'),
    tag_ids: z.array(idSchema).max(50).optional().describe('Ids of tags to assign.'),
    archive_serial_number: z
      .number()
      .int()
      .min(0)
      .max(4_294_967_295)
      .optional()
      .describe('Archive serial number (must be unique).'),
    wait_seconds: z
      .number()
      .int()
      .min(0)
      .max(WAIT_MAX_SECONDS)
      .optional()
      .describe(
        `Seconds to wait for Paperless to finish consuming the file (default 15, 0 = do not wait, max ${WAIT_MAX_SECONDS}).`,
      ),
  }),
  async run(args, ctx) {
    const filename = safeFilename(args.filename);
    if (!filename) {
      throw new PaperlessError(
        'invalid_argument',
        'filename must be a plain file name with an extension, e.g. scan.pdf.',
        { details: { fields: { filename: 'invalid' } } },
      );
    }
    const b64 = args.content_base64.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
      throw new PaperlessError('invalid_argument', 'content_base64 is not valid base64.', {
        details: { fields: { content_base64: 'invalid base64' } },
      });
    }
    const data = Buffer.from(b64, 'base64');
    if (data.length === 0 || data.length > MAX_UPLOAD_BYTES) {
      throw new PaperlessError(
        'invalid_argument',
        `The file must be between 1 byte and ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`,
        { details: { fields: { content_base64: 'size out of range' } } },
      );
    }
    const ext = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
    const fields: [string, string][] = [];
    if (args.title !== undefined) fields.push(['title', args.title]);
    if (args.created !== undefined) fields.push(['created', args.created]);
    if (args.correspondent_id !== undefined)
      fields.push(['correspondent', String(args.correspondent_id)]);
    if (args.document_type_id !== undefined)
      fields.push(['document_type', String(args.document_type_id)]);
    if (args.storage_path_id !== undefined)
      fields.push(['storage_path', String(args.storage_path_id)]);
    for (const t of new Set(args.tag_ids ?? [])) fields.push(['tags', String(t)]);
    if (args.archive_serial_number !== undefined)
      fields.push(['archive_serial_number', String(args.archive_serial_number)]);

    const taskId = await ctx.client.call<unknown>(
      'POST',
      { resource: 'documents', sub: 'post_document' },
      {
        multipart: {
          fields,
          file: {
            field: 'document',
            filename,
            contentType: MIME_BY_EXTENSION[ext] ?? 'application/octet-stream',
            data,
          },
        },
        signal: ctx.signal,
        log: ctx.log,
      },
    );
    if (typeof taskId !== 'string' || !/^[0-9a-fA-F-]{8,64}$/.test(taskId)) {
      throw new PaperlessError('upstream_error', 'Paperless-ngx did not return a task id.');
    }
    const outcome = await waitForConsumption(ctx, taskId, args.wait_seconds ?? 15);
    return { filename, bytes: data.length, ...outcome };
  },
});

const BULK_OPERATIONS = [
  'add_tag',
  'remove_tag',
  'set_correspondent',
  'set_document_type',
  'set_storage_path',
] as const;

export const documentsBulkUpdate = paperlessTool({
  name: 'paperless_documents_bulk_update',
  title: 'Update many documents at once',
  description:
    "Applies one change to up to 100 documents in a single call: add a tag, remove a tag, or set (or clear) the correspondent, document type or storage path. `target_id` is the id of the tag, correspondent, document type or storage path; for the three set_* operations null clears the value. The change is all-or-nothing as far as Paperless-ngx checks permissions: if the token's user may not change one of the documents, nothing is changed. Use paperless_document_search to collect the ids first, and check a few results afterwards. To change several properties of one document, use paperless_document_update instead.",
  risk: 'write',
  input: z.object({
    document_ids: z
      .array(documentIdArg)
      .min(1)
      .max(100)
      .describe('Ids of the documents to change (1-100).'),
    operation: z
      .enum(BULK_OPERATIONS)
      .describe('add_tag, remove_tag, set_correspondent, set_document_type or set_storage_path.'),
    target_id: nullableId.describe(
      'Id of the tag / correspondent / document type / storage path. null is allowed only for the set_* operations and clears the value.',
    ),
  }),
  async run(args, ctx) {
    const clears = args.target_id === null;
    if (clears && (args.operation === 'add_tag' || args.operation === 'remove_tag')) {
      throw new PaperlessError('invalid_argument', `${args.operation} needs a tag id, not null.`, {
        details: { fields: { target_id: 'required for tag operations' } },
      });
    }
    const parameter = {
      add_tag: 'tag',
      remove_tag: 'tag',
      set_correspondent: 'correspondent',
      set_document_type: 'document_type',
      set_storage_path: 'storage_path',
    }[args.operation];
    const documents = [...new Set(args.document_ids)];
    await ctx.client.call(
      'POST',
      { resource: 'documents', sub: 'bulk_edit' },
      {
        json: { documents, method: args.operation, parameters: { [parameter]: args.target_id } },
        signal: ctx.signal,
        log: ctx.log,
      },
    );
    return {
      operation: args.operation,
      target_id: args.target_id,
      documents: documents.length,
      message: `Applied ${args.operation} to ${documents.length} document(s).`,
    };
  },
});

export const documentDelete = paperlessTool({
  name: 'paperless_document_delete',
  title: 'Delete a document',
  description:
    'Deletes one document from Paperless-ngx, including its file and OCR text. Depending on the Paperless-ngx version and settings it goes to the trash (where it can be restored in the web interface) or is removed for good; assume it cannot be undone. Two-step: the first call (without confirmation_token) changes nothing and returns a preview (id, title, dates, correspondent, tags) plus a confirmation_token; after the user agrees, call again with the same arguments and the token. The token is only valid while the document is unchanged. Needs permission to delete the document.',
  risk: 'destructive',
  input: z.object({ id: documentIdArg, confirmation_token: confirmationArg }),
  async run(args, ctx) {
    const d = await ctx.client.get<PaperlessDocument>(
      { resource: 'documents', id: args.id },
      { signal: ctx.signal },
    );
    const names = await loadNames(ctx, namesWanted([d]));
    const step = confirmStep(
      ctx,
      'paperless_document_delete',
      args,
      `${d.modified ?? ''}|${d.title ?? ''}`,
      {
        action: `Delete document ${d.id}`,
        ...projectDocument(d, names),
        notes: d.notes?.length ?? 0,
        effect:
          'The document, its file and its OCR text are deleted. It may be restorable from the trash, depending on the server.',
      },
    );
    if (!step.proceed) return raw(step.result);
    await ctx.client.call(
      'DELETE',
      { resource: 'documents', id: args.id },
      { signal: ctx.signal, log: ctx.log },
    );
    return { id: args.id, title: d.title, deleted: true };
  },
});
