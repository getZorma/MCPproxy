import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { MailboxEntry } from '../config.ts';
import { M365Error } from '../errors.ts';
import { normalizeAddress, recipientSchema } from '../ids.ts';
import type { Recipient } from '../ids.ts';
import { checkRecipients, enforceDomains, recipientsDescription } from '../kit.ts';
import type { Ctx, GraphAddress, GraphMessage } from '../kit.ts';
import { htmlToText, truncate } from '../shape.ts';

/** Shared argument pieces of the composing tools (drafts and sending). */

export const MAX_BODY_CHARS = 200_000;

export const bodyArg = z.string().max(MAX_BODY_CHARS).describe('Message text.');
export const bodyTypeArg = z
  .enum(['text', 'html'])
  .optional()
  .describe(
    '"text" (default) or "html" (simple HTML; scripts, styles, forms and event handlers are removed).',
  );
export const recipientsArg = z.array(recipientSchema).max(100).describe(recipientsDescription);
export const subjectArg = z.string().max(400).describe('Subject line.');
export const importanceArg = z.enum(['low', 'normal', 'high']).optional();

/**
 * Removes active content from model-written HTML: script-like elements, event handler attributes
 * and `javascript:` / `data:` URLs. Mail clients sanitise again; this keeps the gateway from
 * sending anything executable in the first place.
 */
export function sanitizeHtml(html: string): string {
  return html
    .replace(
      /<\s*(script|style|iframe|object|embed|form|frame|frameset|meta|link|base|svg|math)\b[\s\S]*?(?:<\s*\/\s*\1\s*>|$)/gi,
      '',
    )
    .replace(
      /<\s*\/?\s*(script|style|iframe|object|embed|form|frame|frameset|meta|link|base|input|button|textarea|select|svg|math)\b[^>]*>/gi,
      '',
    )
    .replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /\s+(href|src|action|formaction|background)\s*=\s*("\s*(?:javascript|vbscript|data):[^"]*"|'\s*(?:javascript|vbscript|data):[^']*'|(?:javascript|vbscript|data):[^\s>]+)/gi,
      '',
    );
}

export function graphBody(body: string, type: 'text' | 'html' | undefined) {
  return type === 'html'
    ? { contentType: 'html', content: sanitizeHtml(body) }
    : { contentType: 'text', content: body };
}

/** First characters of a body for previews. */
export function bodyPreview(body: string, type: 'text' | 'html' | undefined): string {
  return truncate(type === 'html' ? htmlToText(sanitizeHtml(body)) : body.trim(), 500).text;
}

export const formatRecipient = (r: Recipient) => (r.name ? `${r.name} <${r.address}>` : r.address);

/** Addresses of a Graph recipient list, lower-cased. */
export function addressesOf(list: readonly GraphAddress[] | null | undefined): string[] {
  return (list ?? [])
    .map((a) => normalizeAddress(a.emailAddress?.address ?? ''))
    .filter((a): a is string => a !== undefined);
}

/**
 * Who a reply goes to, as Graph computes it: Reply-To (or From) of the original; for reply-all
 * also To and Cc, without the replying mailbox itself.
 */
export function replyRecipients(original: GraphMessage, mailbox: MailboxEntry, all: boolean) {
  const primary = addressesOf(
    original.replyTo?.length ? original.replyTo : original.from ? [original.from] : [],
  );
  const to = new Set(primary);
  const cc = new Set<string>();
  if (all) {
    for (const a of addressesOf(original.toRecipients)) to.add(a);
    for (const a of addressesOf(original.ccRecipients)) if (!to.has(a)) cc.add(a);
  }
  to.delete(mailbox.address);
  cc.delete(mailbox.address);
  if (to.size === 0 && cc.size === 0) {
    // replying to a message the mailbox sent itself goes back to its recipients
    for (const a of addressesOf(original.toRecipients)) if (a !== mailbox.address) to.add(a);
  }
  return { to: [...to], cc: [...cc] };
}

/** Applies count and domain rules to the actual recipients of a stored message (drafts). */
export function enforceStoredRecipients(ctx: Ctx, m: GraphMessage): string[] {
  const all = [
    ...addressesOf(m.toRecipients),
    ...addressesOf(m.ccRecipients),
    ...addressesOf(m.bccRecipients),
  ];
  if (all.length === 0) {
    throw new M365Error('invalid_argument', 'The draft has no recipients.');
  }
  if (all.length > ctx.client.maxRecipients) {
    throw new M365Error(
      'recipient_not_allowed',
      `Too many recipients (${all.length}); this server allows at most ${ctx.client.maxRecipients} per message.`,
    );
  }
  enforceDomains(ctx.client, all);
  return all;
}

export { checkRecipients };

export const digestOf = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('base64url');

export const DRAFT_SELECT =
  'id,changeKey,isDraft,subject,from,toRecipients,ccRecipients,bccRecipients,body,hasAttachments,parentFolderId';
