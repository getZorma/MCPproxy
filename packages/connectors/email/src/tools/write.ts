import { z } from 'zod';
import {
  attachmentsArg,
  bodyArg,
  parseRecipientList,
  recipientsArgs,
  resolveAttachments,
  subjectArg,
} from '../addresses.ts';
import { composeMessage, composeReply, replyRecipients } from '../compose.ts';
import { ADDRESS_RE } from '../config.ts';
import { parseMessage, toParsedOriginal, UNTRUSTED_NOTICE } from '../content.ts';
import { EmailError } from '../errors.ts';
import { checkUidValidity, emailTool, folderArg, uidArg, uidsArg, uidValidityArg } from '../kit.ts';
import type { Ctx } from '../kit.ts';
import { MAX_UIDS_PER_CALL } from '../limits.ts';
import { compact } from '../shape.ts';

const call = (ctx: Ctx) => ({ signal: ctx.signal, log: ctx.log });

const uids = uidsArg(MAX_UIDS_PER_CALL);

/** The folder's current `uid_validity`; with `expected` the call fails with `conflict` when it differs. */
async function currentUidValidity(
  ctx: Ctx,
  folder: string,
  expected: string | undefined,
): Promise<string> {
  const status = await ctx.client.folderStatus(folder, call(ctx));
  checkUidValidity(expected, status.uid_validity, folder);
  return status.uid_validity;
}

// --- Flags -----------------------------------------------------------------------------------

const FLAGS = [
  { arg: 'seen', flag: '\\Seen' },
  { arg: 'flagged', flag: '\\Flagged' },
  { arg: 'answered', flag: '\\Answered' },
] as const;

export const messageMark = emailTool({
  name: 'email_message_mark',
  title: 'Mark messages',
  description:
    'Sets or clears the read (seen), starred (flagged) and answered flags on up to 100 messages of one folder; true sets a flag, false clears it, an omitted flag stays as it is. At least one of seen, flagged, answered is required. It can never set or clear the deleted or draft flags: to remove messages use email_message_move to the Trash folder (reversible) or email_message_delete (permanent). Returns { folder, uid_validity, updated, missing?, changes }; UIDs that no longer exist are listed in missing, and not_found is returned when none exists. Get UIDs from email_message_list.',
  risk: 'write',
  input: z.object({
    folder: folderArg,
    uids,
    uid_validity: uidValidityArg,
    seen: z
      .boolean()
      .optional()
      .describe('true marks the messages as read, false as unread. Omit to leave it unchanged.'),
    flagged: z
      .boolean()
      .optional()
      .describe(
        'true stars (flags) the messages, false removes the star. Omit to leave it unchanged.',
      ),
    answered: z
      .boolean()
      .optional()
      .describe(
        'true marks the messages as answered, false clears it. Omit to leave it unchanged. Does not send anything.',
      ),
  }),
  async run(args, ctx) {
    const add: string[] = [];
    const remove: string[] = [];
    const changes: Record<string, boolean> = {};
    for (const { arg, flag } of FLAGS) {
      const value = args[arg];
      if (value === undefined) continue;
      (value ? add : remove).push(flag);
      changes[arg] = value;
    }
    if (add.length + remove.length === 0) {
      throw new EmailError(
        'invalid_argument',
        'Nothing to change: give at least one of seen, flagged, answered.',
        { details: { fields: { seen: 'give at least one of seen, flagged, answered' } } },
      );
    }
    const uidValidity = await currentUidValidity(ctx, args.folder, args.uid_validity);
    const result = await ctx.client.setFlags(args.folder, args.uids, { add, remove }, call(ctx));
    if (result.updated.length === 0) {
      throw new EmailError('not_found', `None of the messages exist in ${args.folder}.`, {
        details: { folder: args.folder, missing: result.missing },
      });
    }
    return {
      folder: args.folder,
      uid_validity: uidValidity,
      updated: result.updated.length,
      ...(result.missing.length > 0 ? { missing: result.missing } : {}),
      changes,
    };
  },
});

// --- Move and copy ---------------------------------------------------------------------------

const destinationArg = folderArg.describe(
  'Path of the destination folder exactly as returned by email_folder_list. It must exist (create it with email_folder_create) and differ from folder.',
);

/** Both folders must exist and differ; checked before anything is moved or copied. */
async function checkTransfer(
  ctx: Ctx,
  args: { folder: string; destination: string; uid_validity?: string | undefined },
): Promise<string> {
  if (
    args.folder === args.destination ||
    (args.folder.toUpperCase() === 'INBOX' && args.destination.toUpperCase() === 'INBOX')
  ) {
    throw new EmailError('invalid_argument', 'The destination must be a different folder.', {
      details: { fields: { destination: 'must differ from folder' } },
    });
  }
  const uidValidity = await currentUidValidity(ctx, args.folder, args.uid_validity);
  try {
    await ctx.client.folderStatus(args.destination, call(ctx));
  } catch (err) {
    if (err instanceof EmailError && err.code === 'not_found') {
      throw new EmailError(
        'not_found',
        `The destination folder "${args.destination}" does not exist. Check the path with email_folder_list or create it with email_folder_create.`,
        { details: { ...err.details, destination: args.destination } },
      );
    }
    throw err;
  }
  return uidValidity;
}

const transferInput = z.object({
  folder: folderArg,
  uids,
  uid_validity: uidValidityArg,
  destination: destinationArg,
});

export const messageMove = emailTool({
  name: 'email_message_move',
  title: 'Move messages',
  description:
    'Moves up to 100 messages from one folder to another (they leave the source folder; the UIDs change, see uid_map). Moving to the Trash folder (special_use "trash" in email_folder_list) is the reversible way to delete; email_message_delete removes messages permanently. Returns { folder, destination, moved, missing?, uid_map? } where uid_map maps each old UID to its new UID in the destination when the server reports it. not_found when the destination folder or all messages are missing. On servers without MOVE and UIDPLUS a move can be refused (failed_precondition) while the folder holds messages already marked as deleted: they would be removed too.',
  risk: 'write',
  input: transferInput,
  async run(args, ctx) {
    const uidValidity = await checkTransfer(ctx, args);
    const result = await ctx.client.moveMessages(
      args.folder,
      args.uids,
      args.destination,
      call(ctx),
    );
    return compact({
      folder: args.folder,
      uid_validity: uidValidity,
      destination: args.destination,
      moved: result.moved,
      missing: result.missing.length > 0 ? result.missing : undefined,
      uid_map: result.uid_map,
    });
  },
});

export const messageCopy = emailTool({
  name: 'email_message_copy',
  title: 'Copy messages',
  description:
    'Copies up to 100 messages from one folder into another; the originals stay where they are (use email_message_move to move them). Returns { folder, destination, copied, missing?, uid_map? } where uid_map maps each source UID to the UID of its copy when the server reports it. not_found when the destination folder or all messages are missing; quota_exceeded when the mailbox is full.',
  risk: 'write',
  input: transferInput,
  async run(args, ctx) {
    const uidValidity = await checkTransfer(ctx, args);
    const result = await ctx.client.copyMessages(
      args.folder,
      args.uids,
      args.destination,
      call(ctx),
    );
    return compact({
      folder: args.folder,
      uid_validity: uidValidity,
      destination: args.destination,
      copied: result.copied,
      missing: result.missing.length > 0 ? result.missing : undefined,
      uid_map: result.uid_map,
    });
  },
});

// --- Drafts ----------------------------------------------------------------------------------

export const draftSave = emailTool({
  name: 'email_draft_save',
  title: 'Save draft',
  description:
    'Composes a message and stores it in the Drafts folder so that the user can review and send it from their mail program. Nothing is sent and this connector cannot send a stored draft. Recipients are optional. From is always the configured mailbox address. Give in_reply_to to draft a reply to an existing message: recipients (reply_all adds the other participants), the Re: subject and the threading headers are derived from it and the original text is quoted. Plain text only; attachments are base64 or text, 10 files and 512 KiB at most. Returns { saved, folder, uid, uid_validity, message_id, draft }. To send for real use email_message_send, email_message_reply or email_message_forward.',
  risk: 'write',
  input: z.object({
    ...recipientsArgs,
    subject: subjectArg
      .optional()
      .describe(
        'Subject line (one line, plain text). Default: empty, or "Re: <original subject>" for a reply.',
      ),
    body: bodyArg,
    attachments: attachmentsArg,
    in_reply_to: z
      .object({
        folder: folderArg.describe('Folder of the message to reply to.'),
        uid: uidArg,
        reply_all: z
          .boolean()
          .optional()
          .describe('Also address the other recipients of the original (default false).'),
        quote: z
          .boolean()
          .optional()
          .describe('Append the original text as a quotation below the body (default true).'),
      })
      .optional()
      .describe(
        'Make the draft a reply to this message. Recipients come from the original (plus any to/cc/bcc you give), the subject defaults to "Re: ...", and In-Reply-To/References are set.',
      ),
  }),
  async run(args, ctx) {
    const { config } = ctx.client;
    const opts = call(ctx);
    // Drafts are never sent by this connector, so the recipient allow-list does not apply: it
    // guards what leaves the mailbox, and a draft only sits in it.
    const given = parseRecipientList(args, { requireOne: false });
    const attachments = resolveAttachments(args.attachments);
    const drafts = await ctx.client.specialFolder('drafts', opts);
    if (drafts === undefined) {
      throw new EmailError(
        'failed_precondition',
        'No Drafts folder was found on the mail server. An administrator has to set "Drafts folder" in the instance settings.',
      );
    }
    const from = {
      address: config.fromAddress,
      ...(config.fromName ? { name: config.fromName } : {}),
    };
    const reply = args.in_reply_to;
    const base = { from, text: args.body, attachments };

    let composed;
    if (reply) {
      const { source } = await ctx.client.fetchSource(reply.folder, reply.uid, opts);
      const original = toParsedOriginal(await parseMessage(source));
      const self = [
        config.fromAddress,
        ...(ADDRESS_RE.test(config.username) ? [config.username] : []),
      ];
      composed = await composeReply({
        ...base,
        recipients: replyRecipients(original, {
          replyAll: reply.reply_all ?? false,
          self,
          extra: given,
        }),
        original,
        quote: reply.quote ?? true,
        subject: args.subject || undefined,
      });
    } else {
      composed = await composeMessage({
        ...base,
        recipients: given,
        subject: args.subject ?? '',
      });
    }
    const draftRaw = composed.rawWithBcc;

    const stored = await ctx.client.appendMessage(
      drafts,
      draftRaw,
      { flags: ['\\Draft', '\\Seen'] },
      opts,
    );
    const { from: sender, to, cc, bcc, subject, body_chars, attachments: files } = composed.summary;
    return {
      // A reply takes its recipients and subject from the original, which a third party wrote.
      ...(reply ? { notice: UNTRUSTED_NOTICE } : {}),
      saved: true,
      folder: drafts,
      ...stored,
      message_id: composed.messageId,
      draft: {
        from: sender,
        to,
        cc,
        bcc,
        subject,
        body_chars,
        attachments: files,
        size_bytes: draftRaw.length,
      },
    };
  },
});
