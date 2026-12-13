import {
  defineTool,
  issueConfirmationToken,
  ok,
  verifyConfirmationToken,
} from '@zorma/connector-sdk';
import type { Risk, ToolContext, ToolDefinition, ToolResult } from '@zorma/connector-sdk';
import { z } from 'zod';
import type { PaperlessClient } from './client.ts';
import { errorResult, PaperlessError } from './errors.ts';
import { idSchema } from './ids.ts';
import type { LabelKind } from './ids.ts';
import { compact, fitToBudget } from './shape.ts';

export type Ctx = ToolContext<PaperlessClient>;

/** Marker for results that are already complete `ToolResult`s. */
const RAW = Symbol('raw-tool-result');
export function raw(result: ToolResult): { [RAW]: ToolResult } {
  return { [RAW]: result };
}

/**
 * Declares a Paperless-ngx tool. The handler returns plain data (shaped to the result budget and
 * returned as JSON + structured content) or `raw(result)`; anything thrown becomes a structured
 * error result.
 */
export function paperlessTool<I extends z.ZodType>(def: {
  name: string;
  title: string;
  description: string;
  risk: Risk;
  input: I;
  run(args: z.infer<I>, ctx: Ctx): Promise<unknown>;
}): ToolDefinition<PaperlessClient, I> {
  return defineTool<PaperlessClient, I>({
    name: def.name,
    title: def.title,
    description: def.description,
    risk: def.risk,
    input: def.input,
    async handler(args, ctx) {
      try {
        const data = await def.run(args, ctx);
        if (data && typeof data === 'object' && RAW in data) {
          return (data as { [RAW]: ToolResult })[RAW];
        }
        return ok(fitToBudget(data));
      } catch (err) {
        if (!(err instanceof PaperlessError)) {
          ctx.log.error('paperless tool failed', {
            tool: def.name,
            error: err instanceof Error ? err.name : typeof err,
          });
        }
        return errorResult(err);
      }
    },
  });
}

export const documentIdArg = idSchema.describe(
  'Numeric document id (the `id` from paperless_document_search).',
);

/** Arguments every destructive tool accepts. */
export const confirmationArg = z
  .string()
  .max(200)
  .optional()
  .describe(
    'Leave empty on the first call: you get a preview and a confirmation_token. Show the preview to the user and, once they agree, repeat the call with the same arguments plus this token (valid 120 s, single use).',
  );

/**
 * Two-step confirmation. Without a token, returns `{ proceed: false, result }` holding the preview
 * and a fresh token bound to principal, instance, tool, arguments and `stateDigest`. With a token,
 * verifies it against the same binding and returns `{ proceed: true }` or throws.
 */
export function confirmStep(
  ctx: Ctx,
  tool: string,
  args: Record<string, unknown>,
  stateDigest: string | undefined,
  preview: Record<string, unknown>,
): { proceed: true } | { proceed: false; result: ToolResult } {
  const boundArgs = Object.fromEntries(
    Object.entries(args).filter(([k]) => k !== 'confirmation_token'),
  );
  const binding = {
    principalId: ctx.principal.id,
    instanceId: ctx.instance.id,
    tool,
    args: boundArgs,
    stateDigest,
  };
  const token = args.confirmation_token;
  if (typeof token !== 'string' || token === '') {
    const issued = issueConfirmationToken(binding);
    return {
      proceed: false,
      result: ok(
        fitToBudget({
          confirmation_required: true,
          tool,
          preview,
          confirmation_token: issued.token,
          expires_at: issued.expiresAt,
          next: `Nothing has been changed yet. Show this preview to the user. If they confirm, call ${tool} again with exactly the same arguments plus "confirmation_token" within 120 seconds.`,
        }),
      ),
    };
  }
  const check = verifyConfirmationToken(token, binding);
  if (check.ok) return { proceed: true };
  const why = {
    malformed: 'The confirmation token is malformed.',
    mismatch:
      'The confirmation token does not match this call: the arguments differ from the preview, or the object changed since. Call again without confirmation_token for a new preview.',
    expired:
      'The confirmation token expired. Call again without confirmation_token for a new preview.',
    used: 'The confirmation token was already used. Call again without confirmation_token for a new preview.',
  }[check.reason];
  throw new PaperlessError('confirmation_invalid', why, {
    retryable: true,
    details: { reason: check.reason },
  });
}

// --- documents -------------------------------------------------------------------------------

export interface PaperlessDocument {
  id: number;
  title?: string;
  content?: string;
  correspondent?: number | null;
  document_type?: number | null;
  storage_path?: number | null;
  tags?: number[];
  created?: string;
  modified?: string;
  added?: string;
  archive_serial_number?: number | null;
  original_file_name?: string | null;
  mime_type?: string;
  page_count?: number | null;
  owner?: number | null;
  user_can_change?: boolean;
  notes?: { id: number; note: string; created?: string; user?: unknown }[];
  custom_fields?: { field: number; value: unknown }[];
  __search_hit__?: { score?: number; highlights?: string; rank?: number };
  [key: string]: unknown;
}

export interface Page<T> {
  count: number;
  next: string | null;
  previous: string | null;
  results: T[];
}

export type Names = Partial<Record<LabelKind | 'custom_fields', Map<number, string>>>;

interface Named {
  id: number;
  name: string;
}

/**
 * Looks up the names of labels by id (one request per kind). A kind the token may not read is
 * left out, so callers fall back to bare ids.
 */
export async function loadNames(
  ctx: Ctx,
  wanted: Partial<Record<LabelKind | 'custom_fields', Iterable<number | null | undefined>>>,
): Promise<Names> {
  const out: Names = {};
  await Promise.all(
    Object.entries(wanted).map(async ([kind, ids]) => {
      const unique = [
        ...new Set([...(ids ?? [])].filter((i): i is number => typeof i === 'number')),
      ];
      if (unique.length === 0) return;
      try {
        const page = await ctx.client.get<Page<Named>>(
          { resource: kind as LabelKind | 'custom_fields' },
          { query: { id__in: unique, page_size: unique.length }, signal: ctx.signal },
        );
        out[kind as LabelKind] = new Map(page.results.map((r) => [r.id, r.name]));
      } catch (err) {
        if (
          err instanceof PaperlessError &&
          ['permission_denied', 'not_found'].includes(err.code)
        ) {
          return;
        }
        throw err;
      }
    }),
  );
  return out;
}

export function namesWanted(docs: readonly PaperlessDocument[]) {
  return {
    tags: docs.flatMap((d) => d.tags ?? []),
    correspondents: docs.map((d) => d.correspondent),
    document_types: docs.map((d) => d.document_type),
    storage_paths: docs.map((d) => d.storage_path),
  };
}

const ref = (id: number | null | undefined, map: Map<number, string> | undefined) =>
  id === null || id === undefined ? undefined : compact({ id, name: map?.get(id) });

/** Compact projection of a document (no content). */
export function projectDocument(d: PaperlessDocument, names: Names): Record<string, unknown> {
  return compact({
    id: d.id,
    title: d.title,
    created: d.created?.slice(0, 10),
    added: d.added,
    modified: d.modified,
    correspondent: ref(d.correspondent, names.correspondents),
    document_type: ref(d.document_type, names.document_types),
    storage_path: ref(d.storage_path, names.storage_paths),
    tags: (d.tags ?? []).map((id) => compact({ id, name: names.tags?.get(id) })),
    archive_serial_number: d.archive_serial_number ?? undefined,
    original_file_name: d.original_file_name ?? undefined,
    mime_type: d.mime_type,
    page_count: d.page_count ?? undefined,
    owner_id: d.owner ?? undefined,
  });
}

export const labelKindSchema = z.enum([
  'tags',
  'correspondents',
  'document_types',
  'storage_paths',
]);
