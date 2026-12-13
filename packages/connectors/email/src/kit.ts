import { createHash } from 'node:crypto';
import {
  canonicalJson,
  defineTool,
  issueConfirmationToken,
  ok,
  verifyConfirmationToken,
} from '@zorma/connector-sdk';
import type { Risk, ToolContext, ToolDefinition, ToolResult } from '@zorma/connector-sdk';
import { z } from 'zod';
import type { EmailClient } from './client.ts';
import { EmailError, errorResult } from './errors.ts';
import { MAX_FOLDER_PATH_CHARS, RESULT_BUDGET } from './limits.ts';
import { fitToBudget } from './shape.ts';

export type Ctx = ToolContext<EmailClient>;

/** Marker for results that are already complete `ToolResult`s. */
const RAW = Symbol('raw-tool-result');
export function raw(result: ToolResult): { [RAW]: ToolResult } {
  return { [RAW]: result };
}

/**
 * Declares an e-mail tool. The handler returns plain data (shaped to the result budget and
 * returned as JSON + structured content) or `raw(result)`; anything thrown becomes a structured
 * error result. Unexpected errors are logged by class name only: their messages may quote mail
 * content.
 */
export function emailTool<I extends z.ZodType>(def: {
  name: string;
  title: string;
  description: string;
  risk: Risk;
  input: I;
  run(args: z.infer<I>, ctx: Ctx): Promise<unknown>;
}): ToolDefinition<EmailClient, I> {
  return defineTool<EmailClient, I>({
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
        if (!(err instanceof EmailError)) {
          ctx.log.error('email tool failed', {
            tool: def.name,
            error: err instanceof Error ? err.name : typeof err,
          });
        }
        return errorResult(err);
      }
    },
  });
}

/** Folder path without control characters. Written as explicit ranges (= `\p{Cc}`) so that the JSON Schema pattern needs no `u` flag. */
// eslint-disable-next-line no-control-regex
const NO_CONTROL_RE = /^[^\u0000-\u001f\u007f-\u009f]*$/;

const MAX_UID = 4_294_967_295;

export const folderArg = z
  .string()
  .min(1)
  .max(MAX_FOLDER_PATH_CHARS)
  .regex(NO_CONTROL_RE, 'Must not contain control characters')
  .describe(
    'Folder path exactly as returned by email_folder_list, e.g. "INBOX" or "Projects/Alpha".',
  );

export const uidArg = z
  .number()
  .int()
  .min(1)
  .max(MAX_UID)
  .describe('IMAP UID of the message within the folder, from email_message_list.');

/** A non-empty list of distinct UIDs, at most `max`. */
export function uidsArg(max: number) {
  return z
    .array(uidArg)
    .min(1)
    .max(max)
    .refine((uids) => new Set(uids).size === uids.length, {
      message: 'Each UID may be listed only once',
    })
    .describe(`IMAP UIDs of the messages within the folder (1 to ${max}, no duplicates).`);
}

export const uidValidityArg = z
  .string()
  .regex(/^\d{1,20}$/, 'Must be 1 to 20 digits')
  .optional()
  .describe(
    '`uid_validity` from an earlier result. When given, the call fails with `conflict` if the folder was recreated since, because the UIDs would then mean other messages.',
  );

/** Arguments every destructive tool accepts. */
export const confirmationArg = z
  .string()
  .max(200)
  .optional()
  .describe(
    'Leave empty on the first call: you get a preview and a confirmation_token. Show the preview to the user and, once they agree, repeat the call with the same arguments plus this token (valid 120 s, single use).',
  );

/** Fails with `conflict` when the folder's `uid_validity` is not the one the caller listed. */
export function checkUidValidity(
  expected: string | undefined,
  actual: string,
  folder: string,
): void {
  if (expected === undefined || expected === actual) return;
  throw new EmailError(
    'conflict',
    `The folder "${folder}" was recreated since the UIDs were listed; list the messages again.`,
    { details: { folder, expected, actual } },
  );
}

/** SHA-256 (base64url) over the canonical JSON of `parts`: a compact fingerprint of upstream state. */
export function stateDigest(...parts: unknown[]): string {
  return createHash('sha256').update(canonicalJson(parts)).digest('base64url');
}

/**
 * Two-step confirmation. Without a token, returns `{ proceed: false, result }` holding the preview
 * and a fresh token bound to principal, instance, tool, arguments and `digest`. With a token,
 * verifies it against the same binding and returns `{ proceed: true }` or throws. `notice`, when
 * given, leads the result object (e.g. the untrusted-content warning for previews that quote mail).
 */
export function confirmStep(
  ctx: Ctx,
  tool: string,
  args: Record<string, unknown>,
  digest: string | undefined,
  preview: Record<string, unknown>,
  options: { notice?: string } = {},
): { proceed: true } | { proceed: false; result: ToolResult } {
  const { confirmation_token: token, ...boundArgs } = args;
  const binding = {
    principalId: ctx.principal.id,
    instanceId: ctx.instance.id,
    tool,
    args: boundArgs,
    stateDigest: digest,
  };
  if (typeof token !== 'string' || token === '') {
    const issued = issueConfirmationToken(binding);
    const build = (shown: Record<string, unknown>) => ({
      ...(options.notice === undefined ? {} : { notice: options.notice }),
      confirmation_required: true,
      tool,
      preview: shown,
      confirmation_token: issued.token,
      expires_at: issued.expiresAt,
      next: `Nothing has been changed yet. Show this preview to the user. Only after the user has agreed, call ${tool} again with exactly the same arguments plus "confirmation_token", within 120 seconds.`,
    });
    // Only the preview may shrink: halving "the largest string" of the whole result could cut the
    // token. The envelope is measured with an empty preview and the rest of the budget goes to
    // the preview; the loop covers the extra indentation of nested lines.
    const envelope = JSON.stringify(build({}), null, 2).length;
    let budget = RESULT_BUDGET - envelope;
    let result = build(fitToBudget(preview, budget));
    for (let i = 0; i < 8; i++) {
      const excess = JSON.stringify(result, null, 2).length - RESULT_BUDGET;
      if (excess <= 0) break;
      budget = Math.max(200, budget - excess - 64);
      result = build(fitToBudget(preview, budget));
    }
    return { proceed: false, result: ok(result) };
  }
  const check = verifyConfirmationToken(token, binding);
  if (check.ok) return { proceed: true };
  const why = {
    malformed: 'The confirmation token is malformed.',
    mismatch:
      'The confirmation token does not match this call: the arguments differ from the preview, or the mailbox changed since. Call again without confirmation_token for a new preview.',
    expired:
      'The confirmation token expired. Call again without confirmation_token for a new preview.',
    used: 'The confirmation token was already used. Call again without confirmation_token for a new preview.',
  }[check.reason];
  throw new EmailError('confirmation_invalid', why, {
    retryable: true,
    details: { reason: check.reason },
  });
}
