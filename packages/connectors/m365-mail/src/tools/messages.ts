import { ok } from '@zorma/connector-sdk';
import type { ToolContent } from '@zorma/connector-sdk';
import { z } from 'zod';
import { M365Error } from '../errors.ts';
import { extractAttachmentText } from '../extract/index.ts';
import {
  addressSchema,
  dateTimeSchema,
  folderRefSchema,
  graphIdSchema,
  messageIdSchema,
  toGraphDateTime,
} from '../ids.ts';
import {
  attachmentKind,
  confirmationArg,
  confirmStep,
  formatAddress,
  LIST_SELECT,
  mailboxArg,
  m365Tool,
  projectFullMessage,
  projectListMessage,
  raw,
  UNTRUSTED_NOTE,
} from '../kit.ts';
import type { GraphAttachment, GraphMessage } from '../kit.ts';
import { compact, cursorFromNextLink, cursorQuery, fitToBudget, truncate } from '../shape.ts';

interface MessagePage {
  value?: GraphMessage[];
  '@odata.nextLink'?: string;
}

const FULL_SELECT =
  'id,changeKey,conversationId,internetMessageId,subject,from,sender,toRecipients,ccRecipients,bccRecipients,replyTo,sentDateTime,receivedDateTime,isRead,isDraft,importance,categories,flag,parentFolderId,webLink,body';

export const DEFAULT_MAX_CHARS = 20_000;
export const maxCharsArg = z
  .number()
  .int()
  .min(500)
  .max(100_000)
  .optional()
  .describe(`Maximum characters of text to return (default ${DEFAULT_MAX_CHARS}).`);

/** OData string literal. */
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** KQL search term for `$search`, quoted as Graph expects. */
const searchTerm = (q: string) => `"${q.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

const FILTER_KEYS = [
  'from',
  'received_after',
  'received_before',
  'is_read',
  'has_attachments',
  'importance',
  'flagged',
  'category',
] as const;

export const messageSearch = m365Tool({
  name: 'm365_mail_message_search',
  title: 'Search messages',
  description: `Searches or lists messages in a mailbox, newest first. Either \`query\`, a keyword search in KQL syntax (words, "exact phrases", from:, to:, subject:, body:, hasattachments:true, received>=2026-12-01, AND/OR), or the exact filters (from, received_after/before, is_read, has_attachments, importance, flagged, category); the two cannot be combined, except with \`folder\`. Without \`folder\` all folders are searched. Each result has id, conversation id, subject, sender, first recipients, date, read state and a 255-character preview, but not the body: use m365_mail_message_get or m365_mail_thread_get to read. Pass \`cursor\` from a previous result with the same arguments for the next page. ${UNTRUSTED_NOTE}`,
  risk: 'read',
  requires: null,
  input: z
    .object({
      mailbox: mailboxArg,
      query: z.string().trim().min(1).max(500).optional().describe('KQL keyword search.'),
      folder: folderRefSchema.optional(),
      from: addressSchema.optional().describe('Only messages from this address.'),
      received_after: dateTimeSchema
        .optional()
        .describe('Only messages received at or after this date/time.'),
      received_before: dateTimeSchema
        .optional()
        .describe('Only messages received before this date/time.'),
      is_read: z.boolean().optional(),
      has_attachments: z.boolean().optional(),
      importance: z.enum(['low', 'normal', 'high']).optional(),
      flagged: z
        .boolean()
        .optional()
        .describe('true: only flagged messages; false: only unflagged ones.'),
      category: z.string().min(1).max(255).optional().describe('Only messages with this category.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe('Messages per page (default 20, max 50).'),
      cursor: z.string().max(4096).optional().describe('`next_cursor` of the previous page.'),
    })
    .refine((a) => !(a.query && FILTER_KEYS.some((k) => a[k] !== undefined)), {
      message:
        '`query` cannot be combined with the filters; put the conditions into the query instead (e.g. from:alice@contoso.com)',
    }),
  async run(args, ctx, mailbox) {
    const top = args.limit ?? 20;
    const segments = args.folder ? ['mailFolders', args.folder, 'messages'] : ['messages'];
    const query: Record<string, string | number | undefined> = {
      $select: LIST_SELECT,
      $top: top,
      ...cursorQuery(args.cursor),
    };
    if (args.query) {
      query.$search = searchTerm(args.query);
    } else {
      // Graph requires the $orderby property to come first in $filter.
      const clauses = [
        `receivedDateTime ge ${args.received_after ? toGraphDateTime(args.received_after) : '1900-01-01T00:00:00Z'}`,
      ];
      if (args.received_before)
        clauses.push(`receivedDateTime lt ${toGraphDateTime(args.received_before)}`);
      if (args.from) clauses.push(`from/emailAddress/address eq ${lit(args.from)}`);
      if (args.is_read !== undefined) clauses.push(`isRead eq ${args.is_read}`);
      if (args.has_attachments !== undefined)
        clauses.push(`hasAttachments eq ${args.has_attachments}`);
      if (args.importance) clauses.push(`importance eq ${lit(args.importance)}`);
      if (args.flagged !== undefined) {
        clauses.push(
          args.flagged ? `flag/flagStatus eq 'flagged'` : `flag/flagStatus ne 'flagged'`,
        );
      }
      if (args.category) clauses.push(`categories/any(c:c eq ${lit(args.category)})`);
      query.$filter = clauses.join(' and ');
      query.$orderby = 'receivedDateTime desc';
    }
    const res = await ctx.client.mailboxRequest<MessagePage>('GET', mailbox, segments, {
      query,
      signal: ctx.signal,
      log: ctx.log,
    });
    const items = (res.data.value ?? []).map(projectListMessage);
    const next = cursorFromNextLink(res.data['@odata.nextLink']);
    return {
      mailbox: mailbox.address,
      count: items.length,
      messages: items,
      ...(next ? { next_cursor: next } : {}),
    };
  },
});

export const messageGet = m365Tool({
  name: 'm365_mail_message_get',
  title: 'Read a message',
  description: `Reads one message: sender, recipients, dates, flags, the body as plain text (cut at \`max_chars\`) and the list of attachments (id, name, type, size; read them with m365_mail_attachment_get). Does not mark the message as read. \`include_headers\` adds the internet headers (for questions about spam, phishing or delivery). ${UNTRUSTED_NOTE}`,
  risk: 'read',
  requires: null,
  input: z.object({
    mailbox: mailboxArg,
    message_id: messageIdSchema,
    max_chars: maxCharsArg,
    include_headers: z.boolean().optional().describe('Also return the internet message headers.'),
  }),
  async run(args, ctx, mailbox) {
    const res = await ctx.client.mailboxRequest<GraphMessage>(
      'GET',
      mailbox,
      ['messages', args.message_id],
      {
        query: {
          $select: args.include_headers ? `${FULL_SELECT},internetMessageHeaders` : FULL_SELECT,
          $expand: 'attachments($select=id,name,contentType,size,isInline)',
        },
        textBodies: true,
        signal: ctx.signal,
        log: ctx.log,
      },
    );
    const m = res.data;
    const out = projectFullMessage(m, { maxChars: args.max_chars ?? DEFAULT_MAX_CHARS });
    if (args.include_headers && m.internetMessageHeaders) {
      out.headers = m.internetMessageHeaders
        .slice(0, 200)
        .map((h) => `${h.name ?? ''}: ${truncate(h.value ?? '', 2000).text}`);
    }
    return { mailbox: mailbox.address, message: out };
  },
});

export const threadGet = m365Tool({
  name: 'm365_mail_thread_get',
  title: 'Read a conversation',
  description: `Reads all messages of one conversation in the mailbox (all folders), oldest first. Each message carries only its own new text (quoted history removed where Graph can tell), so whole threads fit into one result. ${UNTRUSTED_NOTE}`,
  risk: 'read',
  requires: null,
  input: z.object({
    mailbox: mailboxArg,
    conversation_id: graphIdSchema.describe('`conversation_id` from a search result or message.'),
    max_chars: maxCharsArg.describe(`Maximum characters per message (default 8000).`),
  }),
  async run(args, ctx, mailbox) {
    const res = await ctx.client.mailboxRequest<MessagePage>('GET', mailbox, ['messages'], {
      query: {
        $filter: `conversationId eq ${lit(args.conversation_id)}`,
        $select: `${FULL_SELECT.replace(',body', '')},uniqueBody,hasAttachments`,
        $top: 50,
      },
      textBodies: true,
      signal: ctx.signal,
      log: ctx.log,
    });
    const msgs = (res.data.value ?? []).sort((a, b) =>
      (a.receivedDateTime ?? a.sentDateTime ?? '').localeCompare(
        b.receivedDateTime ?? b.sentDateTime ?? '',
      ),
    );
    return {
      mailbox: mailbox.address,
      count: msgs.length,
      messages: msgs.map((m) =>
        compact({
          ...projectFullMessage(m, { maxChars: args.max_chars ?? 8_000, useUniqueBody: true }),
          has_attachments: m.hasAttachments || undefined,
        }),
      ),
      ...(res.data['@odata.nextLink']
        ? { truncated: true, hint: 'Only the first 50 messages of the conversation are shown.' }
        : {}),
    };
  },
});

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

export const attachmentGet = m365Tool({
  name: 'm365_mail_attachment_get',
  title: 'Read an attachment',
  description: `Reads one attachment of a message. Text files (txt, csv, json, xml, html, …), PDF and Word (.docx) documents are returned as extracted text (cut at \`max_chars\`); images up to 3 MB as an image; attached e-mails as a message. Other formats, encrypted or scanned PDFs (no text layer) and files over 10 MB come back with metadata and a reason only. ${UNTRUSTED_NOTE}`,
  risk: 'read',
  requires: null,
  input: z.object({
    mailbox: mailboxArg,
    message_id: messageIdSchema,
    attachment_id: graphIdSchema.describe('Attachment id from m365_mail_message_get.'),
    max_chars: maxCharsArg,
  }),
  async run(args, ctx, mailbox) {
    const segments = ['messages', args.message_id, 'attachments', args.attachment_id];
    const meta = await ctx.client.mailboxRequest<GraphAttachment>('GET', mailbox, segments, {
      query: { $select: 'id,name,contentType,size,isInline' },
      signal: ctx.signal,
      log: ctx.log,
    });
    const a = meta.data;
    const kind = attachmentKind(a);
    const info = compact({
      id: a.id,
      name: a.name,
      content_type: a.contentType ?? undefined,
      size: a.size,
      kind,
    });
    const maxChars = args.max_chars ?? DEFAULT_MAX_CHARS;

    if (kind === 'reference') {
      return {
        mailbox: mailbox.address,
        attachment: info,
        extracted: false,
        reason: 'link_attachment',
      };
    }
    if (kind === 'item') {
      const full = await ctx.client.mailboxRequest<GraphAttachment>('GET', mailbox, segments, {
        query: { $expand: 'microsoft.graph.itemattachment/item' },
        textBodies: true,
        signal: ctx.signal,
        log: ctx.log,
      });
      const item = full.data.item;
      return {
        mailbox: mailbox.address,
        attachment: info,
        ...(item
          ? { message: projectFullMessage({ ...item, id: item.id ?? a.id }, { maxChars }) }
          : { extracted: false, reason: 'unsupported_format' }),
      };
    }
    if ((a.size ?? 0) > MAX_ATTACHMENT_BYTES * 1.05) {
      return { mailbox: mailbox.address, attachment: info, extracted: false, reason: 'too_large' };
    }
    const full = await ctx.client.mailboxRequest<GraphAttachment>('GET', mailbox, segments, {
      signal: ctx.signal,
      log: ctx.log,
      // base64 grows by a third; plus the JSON envelope
      maxResponseBytes: Math.ceil(MAX_ATTACHMENT_BYTES * 1.4) + 64 * 1024,
      timeoutMs: 60_000,
    });
    const b64 = full.data.contentBytes;
    if (typeof b64 !== 'string') {
      throw new M365Error(
        'upstream_error',
        'Microsoft Graph returned the attachment without content.',
      );
    }
    const bytes = Buffer.from(b64, 'base64');
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      return { mailbox: mailbox.address, attachment: info, extracted: false, reason: 'too_large' };
    }
    const type = (a.contentType ?? '').toLowerCase();
    if (/^image\/(png|jpeg|gif|webp)$/.test(type)) {
      if (bytes.byteLength > MAX_IMAGE_BYTES) {
        return {
          mailbox: mailbox.address,
          attachment: info,
          extracted: false,
          reason: 'too_large',
        };
      }
      const content: ToolContent[] = [
        {
          type: 'text',
          text: JSON.stringify({ mailbox: mailbox.address, attachment: info }, null, 2),
        },
        { type: 'image', data: bytes.toString('base64'), mimeType: type },
      ];
      return raw({ content, structuredContent: { mailbox: mailbox.address, attachment: info } });
    }
    const extracted = await extractAttachmentText(bytes, {
      name: a.name ?? '',
      contentType: type,
      maxChars,
      signal: ctx.signal,
    });
    return raw(ok(fitToBudget({ mailbox: mailbox.address, attachment: info, ...extracted })));
  },
});

export const messageUpdate = m365Tool({
  name: 'm365_mail_message_update',
  title: 'Mark, flag or categorise a message',
  description:
    'Changes the read state, follow-up flag, categories (replaces the whole list) or importance of a message. Needs the "modify" right on the mailbox.',
  risk: 'write',
  requires: 'modify',
  input: z
    .object({
      mailbox: mailboxArg,
      message_id: messageIdSchema,
      is_read: z.boolean().optional(),
      flag: z.enum(['notFlagged', 'flagged', 'complete']).optional(),
      categories: z
        .array(z.string().min(1).max(255))
        .max(25)
        .optional()
        .describe('New list of categories; [] removes all.'),
      importance: z.enum(['low', 'normal', 'high']).optional(),
    })
    .refine((a) => a.is_read !== undefined || a.flag || a.categories || a.importance, {
      message: 'Pass at least one of is_read, flag, categories, importance',
    }),
  async run(args, ctx, mailbox) {
    const patch = compact({
      isRead: args.is_read,
      flag: args.flag ? { flagStatus: args.flag } : undefined,
      categories: args.categories,
      importance: args.importance,
    });
    const res = await ctx.client.mailboxRequest<GraphMessage>(
      'PATCH',
      mailbox,
      ['messages', args.message_id],
      {
        json: patch,
        query: { $select: LIST_SELECT },
        signal: ctx.signal,
        log: ctx.log,
      },
    );
    return { updated: true, mailbox: mailbox.address, message: projectListMessage(res.data) };
  },
});

export const messageMove = m365Tool({
  name: 'm365_mail_message_move',
  title: 'Move a message',
  description:
    'Moves a message to another folder of the same mailbox. Moving to "deleteditems" is the normal (recoverable) delete; "archive" archives. The message id stays the same. Needs the "modify" right on the mailbox.',
  risk: 'write',
  requires: 'modify',
  input: z.object({
    mailbox: mailboxArg,
    message_id: messageIdSchema,
    destination: folderRefSchema,
  }),
  async run(args, ctx, mailbox) {
    const res = await ctx.client.mailboxRequest<GraphMessage>(
      'POST',
      mailbox,
      ['messages', args.message_id, 'move'],
      {
        json: { destinationId: args.destination },
        signal: ctx.signal,
        log: ctx.log,
      },
    );
    return {
      moved: true,
      mailbox: mailbox.address,
      message_id: res.data.id,
      folder_id: res.data.parentFolderId,
    };
  },
});

export const messageDelete = m365Tool({
  name: 'm365_mail_message_delete',
  title: 'Delete a message permanently',
  description:
    'Deletes a message permanently (it cannot be restored from Deleted Items; only an administrator may still recover it for a limited time). For a normal, recoverable delete use m365_mail_message_move with destination "deleteditems". Two steps: the first call returns a preview and a confirmation token. Needs the "delete" right on the mailbox.',
  risk: 'destructive',
  requires: 'delete',
  input: z.object({
    mailbox: mailboxArg,
    message_id: messageIdSchema,
    confirmation_token: confirmationArg,
  }),
  async run(args, ctx, mailbox) {
    const current = await ctx.client.mailboxRequest<GraphMessage>(
      'GET',
      mailbox,
      ['messages', args.message_id],
      {
        query: { $select: 'id,changeKey,subject,from,receivedDateTime,parentFolderId' },
        signal: ctx.signal,
        log: ctx.log,
      },
    );
    const m = current.data;
    const step = confirmStep(ctx, 'm365_mail_message_delete', args, m.changeKey, {
      action: 'Delete permanently',
      mailbox: mailbox.address,
      subject: m.subject ?? '',
      from: formatAddress(m.from),
      received: m.receivedDateTime,
    });
    if (!step.proceed) return raw(step.result);
    await ctx.client.mailboxRequest(
      'POST',
      mailbox,
      ['messages', args.message_id, 'permanentDelete'],
      {
        signal: ctx.signal,
        log: ctx.log,
      },
    );
    return { deleted: true, mailbox: mailbox.address, message_id: args.message_id };
  },
});
