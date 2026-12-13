import { z } from 'zod';
import { paperlessTool } from '../kit.ts';
import { fetchTasks, projectTask } from '../tasks.ts';

export const statistics = paperlessTool({
  name: 'paperless_statistics',
  title: 'Archive statistics',
  description:
    "Shows overview numbers of the Paperless-ngx archive as the token's user sees them: total documents, documents in the inbox, document counts by file type, total characters of OCR text, the number of tags, correspondents, document types and storage paths, and the highest archive serial number in use (`current_asn`; the next free one is current_asn + 1). Use it to get a feeling for the size of the archive before searching.",
  risk: 'read',
  input: z.object({}),
  async run(_args, ctx) {
    const s = await ctx.client.get<Record<string, unknown>>(
      { resource: 'statistics' },
      { signal: ctx.signal },
    );
    return {
      documents_total: s.documents_total,
      documents_inbox: s.documents_inbox,
      file_types: s.document_file_type_counts,
      character_count: s.character_count,
      tag_count: s.tag_count,
      correspondent_count: s.correspondent_count,
      document_type_count: s.document_type_count,
      storage_path_count: s.storage_path_count,
      current_asn: s.current_asn,
    };
  },
});

export const taskList = paperlessTool({
  name: 'paperless_task_list',
  title: 'Document processing tasks',
  description:
    'Lists the recent document processing tasks of Paperless-ngx (consuming uploads and mail, OCR), newest first, with status (PENDING, STARTED, SUCCESS, FAILURE, RETRY, REVOKED), file name, result text and, when finished, the id of the resulting document. Use it to follow up on paperless_document_upload when the file was still processing, or to see why a file was not imported (for example as a duplicate). Filter by task_id or status.',
  risk: 'read',
  input: z.object({
    task_id: z
      .string()
      .regex(/^[0-9a-fA-F-]{8,64}$/, 'Expected a task id (UUID)')
      .optional()
      .describe('Only this task (the task_id returned by paperless_document_upload).'),
    status: z
      .enum(['PENDING', 'STARTED', 'SUCCESS', 'FAILURE', 'RETRY', 'REVOKED'])
      .optional()
      .describe('Only tasks in this state.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe('Maximum number of tasks to return (default 25, max 100).'),
  }),
  async run(args, ctx) {
    const all = await fetchTasks(ctx, { task_id: args.task_id, status: args.status });
    const sorted = [...all].sort((a, b) =>
      String(b.date_created ?? '').localeCompare(String(a.date_created ?? '')),
    );
    const limit = args.limit ?? 25;
    return {
      items: sorted.slice(0, limit).map(projectTask),
      count: Math.min(sorted.length, limit),
      total: sorted.length,
    };
  },
});
