import { z } from 'zod';
import type { MailboxEntry } from '../config.ts';
import { M365Error } from '../errors.ts';
import { messageIdSchema } from '../ids.ts';
import {
  bodyText,
  confirmationArg,
  confirmStep,
  mailboxArg,
  m365Tool,
  raw,
  toGraphRecipients,
} from '../kit.ts';
import type { Ctx, GraphAttachment, GraphMessage } from '../kit.ts';
import { compact, truncate } from '../shape.ts';
import {
  addressesOf,
  bodyArg,
  bodyTypeArg,
  checkRecipients,
  DRAFT_SELECT,
  enforceStoredRecipients,
  graphBody,
  importanceArg,
  recipientsArg,
  subjectArg,
} from './compose.ts';

async function loadDraft(ctx: Ctx, mailbox: MailboxEntry, id: string): Promise<GraphMessage> {
  const res = await ctx.client.mailboxRequest<GraphMessage>('GET', mailbox, ['messages', id], {
    query: { $select: DRAFT_SELECT },
    textBodies: true,
    signal: ctx.signal,
    log: ctx.log,
  });
  if (!res.data.isDraft) {
    throw new M365Error(
      'invalid_argument',
      'This message is not a draft; only drafts can be changed or sent.',
    );
  }
  return res.data;
}

function projectDraft(m: GraphMessage, mailbox: MailboxEntry) {
  return compact({
    id: m.id,
    mailbox: mailbox.address,
    subject: m.subject ?? '',
    to: addressesOf(m.toRecipients),
    cc: addressesOf(m.ccRecipients).length ? addressesOf(m.ccRecipients) : undefined,
    bcc: addressesOf(m.bccRecipients).length ? addressesOf(m.bccRecipients) : undefined,
    body_preview: truncate(bodyText(m.body), 500).text,
    has_attachments: m.hasAttachments || undefined,
  });
}

export const draftCreate = m365Tool({
  name: 'm365_mail_draft_create',
  title: 'Create a draft',
  description:
    'Creates a draft in the Drafts folder of the mailbox, as a new message or, with `reply_to_message_id`, as a reply, reply-all or forward of an existing message (the original is quoted below the text). Nothing is sent: a person can review and send it in Outlook, or it can be sent with m365_mail_draft_send. Recipient rules of the server (allowed domains, maximum count) apply. Needs the "modify" right on the mailbox.',
  risk: 'write',
  requires: 'modify',
  input: z
    .object({
      mailbox: mailboxArg,
      reply_to_message_id: messageIdSchema
        .optional()
        .describe('Create the draft as a reply to / forward of this message.'),
      mode: z
        .enum(['reply', 'reply_all', 'forward'])
        .optional()
        .describe('With reply_to_message_id: reply (default), reply_all or forward.'),
      subject: subjectArg
        .optional()
        .describe(
          'Subject; for replies and forwards Graph sets "RE:"/"FW:" automatically when omitted.',
        ),
      body: bodyArg,
      body_type: bodyTypeArg,
      to: recipientsArg.optional(),
      cc: recipientsArg.optional(),
      bcc: recipientsArg.optional(),
      importance: importanceArg,
    })
    .refine((a) => a.reply_to_message_id || (a.to && a.to.length > 0), {
      message: 'A new draft needs at least one "to" recipient',
    })
    .refine((a) => !a.mode || a.reply_to_message_id, {
      message: '"mode" needs reply_to_message_id',
    })
    .refine((a) => a.mode !== 'forward' || (a.to && a.to.length > 0), {
      message: 'A forward needs at least one "to" recipient',
    }),
  async run(args, ctx, mailbox) {
    const r = checkRecipients(ctx.client, args);
    const recipients = compact({
      toRecipients: r.to.length ? toGraphRecipients(r.to) : undefined,
      ccRecipients: r.cc.length ? toGraphRecipients(r.cc) : undefined,
      bccRecipients: r.bcc.length ? toGraphRecipients(r.bcc) : undefined,
    });
    let draft: GraphMessage;
    if (args.reply_to_message_id) {
      const action = {
        reply: 'createReply',
        reply_all: 'createReplyAll',
        forward: 'createForward',
      }[args.mode ?? 'reply'];
      const created = await ctx.client.mailboxRequest<GraphMessage>(
        'POST',
        mailbox,
        ['messages', args.reply_to_message_id, action],
        {
          json: compact({
            comment: args.body,
            message:
              Object.keys(recipients).length || args.importance || args.subject
                ? compact({ ...recipients, importance: args.importance, subject: args.subject })
                : undefined,
          }),
          signal: ctx.signal,
          log: ctx.log,
        },
      );
      draft = created.data;
    } else {
      const created = await ctx.client.mailboxRequest<GraphMessage>('POST', mailbox, ['messages'], {
        json: compact({
          subject: args.subject ?? '',
          body: graphBody(args.body, args.body_type),
          importance: args.importance,
          ...recipients,
        }),
        signal: ctx.signal,
        log: ctx.log,
      });
      draft = created.data;
    }
    return { created: true, draft: projectDraft(draft, mailbox) };
  },
});

export const draftUpdate = m365Tool({
  name: 'm365_mail_draft_update',
  title: 'Change a draft',
  description:
    'Changes subject, text, recipients or importance of a draft. Recipient lists are replaced as a whole. Needs the "modify" right on the mailbox.',
  risk: 'write',
  requires: 'modify',
  input: z.object({
    mailbox: mailboxArg,
    draft_id: messageIdSchema.describe(
      'Id of the draft (from m365_mail_draft_create or a search in "drafts").',
    ),
    subject: subjectArg.optional(),
    body: bodyArg.optional(),
    body_type: bodyTypeArg,
    to: recipientsArg.optional(),
    cc: recipientsArg.optional(),
    bcc: recipientsArg.optional(),
    importance: importanceArg,
  }),
  async run(args, ctx, mailbox) {
    await loadDraft(ctx, mailbox, args.draft_id);
    const r = checkRecipients(ctx.client, args);
    const patch = compact({
      subject: args.subject,
      body: args.body !== undefined ? graphBody(args.body, args.body_type) : undefined,
      importance: args.importance,
      toRecipients: args.to ? toGraphRecipients(r.to) : undefined,
      ccRecipients: args.cc ? toGraphRecipients(r.cc) : undefined,
      bccRecipients: args.bcc ? toGraphRecipients(r.bcc) : undefined,
    });
    if (Object.keys(patch).length === 0) {
      throw new M365Error('invalid_argument', 'Nothing to change.');
    }
    const res = await ctx.client.mailboxRequest<GraphMessage>(
      'PATCH',
      mailbox,
      ['messages', args.draft_id],
      {
        json: patch,
        query: { $select: DRAFT_SELECT },
        textBodies: true,
        signal: ctx.signal,
        log: ctx.log,
      },
    );
    return { updated: true, draft: projectDraft(res.data, mailbox) };
  },
});

export const MAX_UPLOAD_BYTES = 700 * 1024;

export const draftAttachmentAdd = m365Tool({
  name: 'm365_mail_draft_attachment_add',
  title: 'Attach a file to a draft',
  description: `Adds a file attachment (up to ${MAX_UPLOAD_BYTES / 1024} KB) to a draft. Needs the "modify" right on the mailbox.`,
  risk: 'write',
  requires: 'modify',
  input: z.object({
    mailbox: mailboxArg,
    draft_id: messageIdSchema,
    file_name: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .regex(/^[^\\/:*?"<>|\r\n]+$/, 'Not a valid file name'),
    content_type: z
      .string()
      .regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i)
      .max(127)
      .optional()
      .describe('MIME type (default application/octet-stream).'),
    content_base64: z
      .string()
      .max(Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 4)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/, 'Must be base64')
      .describe('File content, base64-encoded.'),
  }),
  async run(args, ctx, mailbox) {
    await loadDraft(ctx, mailbox, args.draft_id);
    const size = Buffer.from(args.content_base64, 'base64').byteLength;
    if (size === 0) throw new M365Error('invalid_argument', 'The file is empty.');
    const res = await ctx.client.mailboxRequest<GraphAttachment>(
      'POST',
      mailbox,
      ['messages', args.draft_id, 'attachments'],
      {
        json: {
          '@odata.type': '#microsoft.graph.fileAttachment',
          name: args.file_name,
          contentType: args.content_type ?? 'application/octet-stream',
          contentBytes: args.content_base64,
        },
        signal: ctx.signal,
        log: ctx.log,
        timeoutMs: 60_000,
      },
    );
    return {
      attached: true,
      mailbox: mailbox.address,
      draft_id: args.draft_id,
      attachment: compact({ id: res.data.id, name: res.data.name, size: res.data.size ?? size }),
    };
  },
});

export const draftSend = m365Tool({
  name: 'm365_mail_draft_send',
  title: 'Send a draft',
  description:
    'Sends an existing draft from the mailbox it is in. Two steps: the first call returns a preview (recipients, subject, text, attachments) and a confirmation token; a draft changed after the preview needs a new one. Recipient rules of the server apply to the actual recipients of the draft. Needs the "send" right on the mailbox.',
  risk: 'destructive',
  requires: 'send',
  input: z.object({
    mailbox: mailboxArg,
    draft_id: messageIdSchema,
    confirmation_token: confirmationArg,
  }),
  async run(args, ctx, mailbox) {
    const draft = await loadDraft(ctx, mailbox, args.draft_id);
    enforceStoredRecipients(ctx, draft);
    let attachments: string[] | undefined;
    if (draft.hasAttachments) {
      const list = await ctx.client.mailboxRequest<{ value?: GraphAttachment[] }>(
        'GET',
        mailbox,
        ['messages', args.draft_id, 'attachments'],
        { query: { $select: 'id,name,size' }, signal: ctx.signal, log: ctx.log },
      );
      attachments = (list.data.value ?? []).map(
        (a) => `${a.name ?? 'unnamed'} (${a.size ?? '?'} bytes)`,
      );
    }
    const step = confirmStep(ctx, 'm365_mail_draft_send', args, draft.changeKey, {
      action: 'Send draft',
      from: mailbox.address,
      ...projectDraft(draft, mailbox),
      ...(attachments ? { attachments } : {}),
    });
    if (!step.proceed) return raw(step.result);
    await ctx.client.mailboxRequest('POST', mailbox, ['messages', args.draft_id, 'send'], {
      signal: ctx.signal,
      log: ctx.log,
    });
    return { sent: true, from: mailbox.address, draft_id: args.draft_id };
  },
});
