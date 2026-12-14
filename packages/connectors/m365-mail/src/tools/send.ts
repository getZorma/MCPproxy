import { z } from 'zod';
import { messageIdSchema } from '../ids.ts';
import {
  confirmationArg,
  confirmStep,
  enforceDomains,
  formatAddress,
  mailboxArg,
  m365Tool,
  raw,
  toGraphRecipients,
} from '../kit.ts';
import type { Ctx, GraphMessage } from '../kit.ts';
import type { MailboxEntry } from '../config.ts';
import { M365Error } from '../errors.ts';
import { compact } from '../shape.ts';
import {
  bodyArg,
  bodyPreview,
  bodyTypeArg,
  checkRecipients,
  digestOf,
  formatRecipient,
  graphBody,
  importanceArg,
  recipientsArg,
  replyRecipients,
  subjectArg,
} from './compose.ts';

const SEND_NOTE =
  'Two steps: the first call sends nothing and returns a preview and a confirmation token; show the preview to the user and repeat the call with the token once they agree.';

export const messageSend = m365Tool({
  name: 'm365_mail_message_send',
  title: 'Send a new message',
  description: `Sends a new message from the mailbox (for a shared mailbox: as the shared mailbox; the copy goes to its Sent Items). ${SEND_NOTE} Recipient rules of the server (allowed domains, maximum count) apply. Needs the "send" right on the mailbox.`,
  risk: 'destructive',
  requires: 'send',
  input: z.object({
    mailbox: mailboxArg,
    to: recipientsArg.min(1),
    cc: recipientsArg.optional(),
    bcc: recipientsArg.optional(),
    subject: subjectArg,
    body: bodyArg,
    body_type: bodyTypeArg,
    importance: importanceArg,
    confirmation_token: confirmationArg,
  }),
  async run(args, ctx, mailbox) {
    const r = checkRecipients(ctx.client, args);
    const step = confirmStep(
      ctx,
      'm365_mail_message_send',
      args,
      undefined,
      compact({
        action: 'Send new message',
        from: mailbox.address,
        to: r.to.map(formatRecipient),
        cc: r.cc.length ? r.cc.map(formatRecipient) : undefined,
        bcc: r.bcc.length ? r.bcc.map(formatRecipient) : undefined,
        subject: args.subject,
        body_preview: bodyPreview(args.body, args.body_type),
        importance: args.importance,
      }),
    );
    if (!step.proceed) return raw(step.result);
    await ctx.client.mailboxRequest('POST', mailbox, ['sendMail'], {
      json: {
        message: compact({
          subject: args.subject,
          body: graphBody(args.body, args.body_type),
          importance: args.importance,
          toRecipients: toGraphRecipients(r.to),
          ccRecipients: r.cc.length ? toGraphRecipients(r.cc) : undefined,
          bccRecipients: r.bcc.length ? toGraphRecipients(r.bcc) : undefined,
        }),
        saveToSentItems: true,
      },
      signal: ctx.signal,
      log: ctx.log,
    });
    return { sent: true, from: mailbox.address, to: r.to.map((x) => x.address) };
  },
});

async function loadOriginal(ctx: Ctx, mailbox: MailboxEntry, id: string): Promise<GraphMessage> {
  const res = await ctx.client.mailboxRequest<GraphMessage>('GET', mailbox, ['messages', id], {
    query: {
      $select: 'id,subject,from,replyTo,toRecipients,ccRecipients,receivedDateTime,isDraft',
    },
    signal: ctx.signal,
    log: ctx.log,
  });
  if (res.data.isDraft) {
    throw new M365Error(
      'invalid_argument',
      'This message is a draft; send it with m365_mail_draft_send.',
    );
  }
  return res.data;
}

export const messageReply = m365Tool({
  name: 'm365_mail_message_reply',
  title: 'Reply to a message',
  description: `Replies to a message from the mailbox it is in, with the original quoted below the text. \`reply_all\` also addresses the original To and Cc recipients. ${SEND_NOTE} The preview lists exactly who will receive the reply. Recipient rules of the server apply. Needs the "send" right on the mailbox.`,
  risk: 'destructive',
  requires: 'send',
  input: z.object({
    mailbox: mailboxArg,
    message_id: messageIdSchema,
    body: bodyArg.describe('Reply text (written above the quoted original).'),
    reply_all: z.boolean().optional().describe('Reply to all recipients (default false).'),
    confirmation_token: confirmationArg,
  }),
  async run(args, ctx, mailbox) {
    const original = await loadOriginal(ctx, mailbox, args.message_id);
    const rec = replyRecipients(original, mailbox, args.reply_all === true);
    const all = [...rec.to, ...rec.cc];
    if (all.length === 0)
      throw new M365Error('invalid_argument', 'The message has no one to reply to.');
    if (all.length > ctx.client.maxRecipients) {
      throw new M365Error(
        'recipient_not_allowed',
        `The reply would go to ${all.length} recipients; this server allows at most ${ctx.client.maxRecipients}.`,
      );
    }
    enforceDomains(ctx.client, all);
    const step = confirmStep(
      ctx,
      'm365_mail_message_reply',
      args,
      digestOf(rec),
      compact({
        action: args.reply_all ? 'Reply to all' : 'Reply',
        from: mailbox.address,
        to: rec.to,
        cc: rec.cc.length ? rec.cc : undefined,
        in_reply_to: compact({
          subject: original.subject ?? '',
          from: formatAddress(original.from),
          received: original.receivedDateTime,
        }),
        body_preview: bodyPreview(args.body, 'text'),
      }),
    );
    if (!step.proceed) return raw(step.result);
    await ctx.client.mailboxRequest(
      'POST',
      mailbox,
      ['messages', args.message_id, args.reply_all ? 'replyAll' : 'reply'],
      {
        json: { comment: args.body },
        signal: ctx.signal,
        log: ctx.log,
      },
    );
    return {
      sent: true,
      from: mailbox.address,
      to: rec.to,
      ...(rec.cc.length ? { cc: rec.cc } : {}),
    };
  },
});

export const messageForward = m365Tool({
  name: 'm365_mail_message_forward',
  title: 'Forward a message',
  description: `Forwards a message, with its attachments, from the mailbox it is in to new recipients, with an optional comment above it. ${SEND_NOTE} Recipient rules of the server apply. Needs the "send" right on the mailbox.`,
  risk: 'destructive',
  requires: 'send',
  input: z.object({
    mailbox: mailboxArg,
    message_id: messageIdSchema,
    to: recipientsArg.min(1),
    comment: bodyArg.optional().describe('Text written above the forwarded message.'),
    confirmation_token: confirmationArg,
  }),
  async run(args, ctx, mailbox) {
    const r = checkRecipients(ctx.client, { to: args.to });
    const original = await loadOriginal(ctx, mailbox, args.message_id);
    const step = confirmStep(
      ctx,
      'm365_mail_message_forward',
      args,
      undefined,
      compact({
        action: 'Forward',
        from: mailbox.address,
        to: r.to.map(formatRecipient),
        message: compact({
          subject: original.subject ?? '',
          from: formatAddress(original.from),
          received: original.receivedDateTime,
        }),
        comment_preview: args.comment ? bodyPreview(args.comment, 'text') : undefined,
      }),
    );
    if (!step.proceed) return raw(step.result);
    await ctx.client.mailboxRequest('POST', mailbox, ['messages', args.message_id, 'forward'], {
      json: compact({ comment: args.comment, toRecipients: toGraphRecipients(r.to) }),
      signal: ctx.signal,
      log: ctx.log,
    });
    return { sent: true, from: mailbox.address, to: r.to.map((x) => x.address) };
  },
});
