import { z } from 'zod';
import { formatAddress } from '../addresses.ts';
import type { FolderInfo, MessageSummary, SpecialUse } from '../client.ts';
import { capText, describeSummary, UNTRUSTED_NOTICE } from '../content.ts';
import { EmailError } from '../errors.ts';
import {
  checkUidValidity,
  confirmationArg,
  confirmStep,
  emailTool,
  folderArg,
  raw,
  stateDigest,
  uidsArg,
  uidValidityArg,
} from '../kit.ts';
import type { Ctx } from '../kit.ts';
import { MAX_DELETE_UIDS_PER_CALL } from '../limits.ts';
import { previewFits, strictArgs } from './send.ts';

function opts(ctx: Ctx) {
  return { signal: ctx.signal, log: ctx.log };
}

// --- email_message_delete --------------------------------------------------------------------

/**
 * Length caps (subject, from) for the message list of a delete preview, tried in order until the
 * preview fits: every message must be listed, so the texts shrink instead of the list.
 */
const LIST_CAPS: [number, number][] = [
  [200, 120],
  [120, 80],
  [80, 50],
  [40, 30],
];

function listEntries(messages: MessageSummary[], caps: [number, number]) {
  return messages.map((m) => {
    const item = describeSummary(m);
    const sender = item.from[0];
    return {
      uid: item.uid,
      ...(item.date ? { date: item.date } : {}),
      from: sender ? capText(formatAddress(sender), caps[1]) : '',
      subject: capText(item.subject, caps[0]),
    };
  });
}

/**
 * Without UIDPLUS the client expunges with a plain EXPUNGE and refuses when other messages are
 * already flagged `\Deleted`. Checking that before the preview avoids asking the user to agree
 * to something that cannot run; the client repeats the check right before expunging.
 */
async function refusePlainExpunge(ctx: Ctx, folder: string, uids: number[]): Promise<void> {
  const info = await ctx.client.imapInfo(opts(ctx));
  if (info.uidplus) return;
  const flagged = await ctx.client.search(folder, { deleted: true }, opts(ctx));
  const mine = new Set(uids);
  const others = flagged.uids.filter((u) => !mine.has(u));
  if (others.length > 0) {
    throw new EmailError(
      'failed_precondition',
      `The folder contains ${others.length} other message(s) already marked as deleted, and the server lacks UIDPLUS: removing the requested messages would remove those too. Clean up the folder in a mail program first.`,
      { protocol: 'imap', details: { other_deleted: others.length } },
    );
  }
}

const deleteInput = z.object({
  folder: folderArg,
  uids: uidsArg(MAX_DELETE_UIDS_PER_CALL),
  uid_validity: uidValidityArg,
  confirmation_token: confirmationArg,
});

export const messageDelete = emailTool({
  name: 'email_message_delete',
  title: 'Delete e-mails permanently',
  description: `Permanently deletes up to ${MAX_DELETE_UIDS_PER_CALL} messages from one folder (flag \\Deleted + expunge). They are NOT moved to Trash and cannot be restored through this server; to delete reversibly, move them to the Trash folder with email_message_move instead. Every UID must exist (see email_message_list), otherwise nothing is deleted and the error lists the missing ones. Two-step: the first call (without confirmation_token) deletes nothing and returns a preview listing each message (date, sender, subject) plus a confirmation_token; show it to the user and, after they agree, call again with the same arguments and the token (valid 120 s, single use). Returns the number deleted and uid_validity.`,
  risk: 'destructive',
  input: deleteInput,
  async run(input, ctx) {
    const args = strictArgs(deleteInput, input);
    const { folder, uids } = args;
    const fetched = await ctx.client.fetchSummaries(folder, uids, opts(ctx));
    checkUidValidity(args.uid_validity, fetched.uid_validity, folder);
    const found = new Set(fetched.messages.map((m) => m.uid));
    const missing = uids.filter((u) => !found.has(u)).sort((a, b) => a - b);
    if (missing.length > 0) {
      throw new EmailError(
        'not_found',
        `${missing.length} of the messages do not exist in ${folder}: ${missing.join(', ')}. Nothing was deleted; list the folder again.`,
        { details: { folder, missing } },
      );
    }
    await refusePlainExpunge(ctx, folder, uids);
    const count = fetched.messages.length;
    let preview: Record<string, unknown> | undefined;
    for (const caps of LIST_CAPS) {
      preview = {
        action: `Permanently delete ${count} message${count === 1 ? '' : 's'} from ${folder}`,
        folder,
        uid_validity: fetched.uid_validity,
        count,
        messages: listEntries(fetched.messages, caps),
        effect:
          'The messages are removed permanently. They are NOT moved to Trash and cannot be restored through this server.',
        alternative:
          'To delete reversibly, move the messages to the Trash folder with email_message_move instead.',
      };
      if (previewFits(preview, UNTRUSTED_NOTICE)) break;
    }
    const digest = stateDigest(
      'email_message_delete',
      folder,
      fetched.uid_validity,
      [...fetched.messages]
        .sort((a, b) => a.uid - b.uid)
        .map((m) => `${m.uid}:${m.message_id ?? ''}:${m.size}`),
    );
    const step = confirmStep(ctx, 'email_message_delete', args, digest, preview!, {
      notice: UNTRUSTED_NOTICE,
    });
    if (!step.proceed) return raw(step.result);
    const result = await ctx.client.deleteMessages(folder, uids, {
      ...opts(ctx),
      uidValidity: fetched.uid_validity,
    });
    return {
      deleted: result.deleted,
      folder,
      uid_validity: fetched.uid_validity,
      ...(result.missing.length > 0 ? { missing: result.missing } : {}),
    };
  },
});

// --- email_folder_delete ---------------------------------------------------------------------

const SPECIAL_USES: SpecialUse[] = ['sent', 'drafts', 'trash', 'junk', 'archive'];
const MAX_CHILDREN_LISTED = 50;

function refuse(message: string, details: Record<string, unknown>): never {
  throw new EmailError('failed_precondition', message, { details });
}

const samePath = (a: string, b: string) => a === b || a.toLowerCase() === b.toLowerCase();

/** The special folders this account relies on: resolved by the client and configured. */
async function protectedFolders(ctx: Ctx): Promise<string[]> {
  const paths: string[] = [];
  for (const use of SPECIAL_USES) {
    try {
      const path = await ctx.client.specialFolder(use, opts(ctx));
      if (path !== undefined) paths.push(path);
    } catch (err) {
      if (!(err instanceof EmailError && err.code === 'failed_precondition')) throw err;
    }
  }
  const { sentFolder, draftsFolder } = ctx.client.config;
  for (const path of [sentFolder, draftsFolder]) if (path !== undefined) paths.push(path);
  return paths;
}

function childrenOf(target: FolderInfo, folders: FolderInfo[]): string[] {
  return folders
    .filter(
      (f) =>
        f.path !== target.path &&
        (f.parent_path === target.path ||
          (f.delimiter !== '' && f.path.startsWith(target.path + f.delimiter))),
    )
    .map((f) => f.path);
}

/** Finds the folder and refuses the ones that must not be deleted. */
async function deletableFolder(ctx: Ctx, path: string): Promise<FolderInfo> {
  if (path.toUpperCase() === 'INBOX') refuse('INBOX cannot be deleted.', { folder: path });
  const folders = await ctx.client.listFolders({ withCounts: false, fresh: true, ...opts(ctx) });
  const target = folders.find((f) => f.path === path);
  if (!target) {
    throw new EmailError(
      'not_found',
      `The folder "${path}" does not exist. Use the exact path from email_folder_list.`,
      { details: { folder: path } },
    );
  }
  if (target.path.toUpperCase() === 'INBOX' || target.special_use === 'inbox') {
    refuse('INBOX cannot be deleted.', { folder: target.path });
  }
  if (target.special_use !== null) {
    refuse(
      `"${target.path}" is the ${target.special_use} folder of this mailbox and cannot be deleted. Delete or move the messages in it instead.`,
      { folder: target.path, special_use: target.special_use },
    );
  }
  if ((await protectedFolders(ctx)).some((p) => samePath(p, target.path))) {
    refuse(
      `"${target.path}" is used as a special folder (Sent, Drafts, Trash, Junk or Archive) and cannot be deleted.`,
      { folder: target.path },
    );
  }
  const children = childrenOf(target, folders);
  if (children.length > 0 || target.has_children) {
    refuse(
      `"${target.path}" has subfolders; delete the subfolders first${children.length ? `: ${children.slice(0, MAX_CHILDREN_LISTED).join(', ')}` : ''}.`,
      {
        folder: target.path,
        children: children.slice(0, MAX_CHILDREN_LISTED),
        ...(children.length > MAX_CHILDREN_LISTED
          ? { children_more: children.length - MAX_CHILDREN_LISTED }
          : {}),
      },
    );
  }
  return target;
}

const folderDeleteInput = z.object({
  folder: folderArg,
  expected_message_count: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .describe(
      'Number of messages currently in the folder, as shown by email_folder_list (with_counts); must match exactly, otherwise nothing is deleted.',
    ),
  confirmation_token: confirmationArg,
});

export const folderDelete = emailTool({
  name: 'email_folder_delete',
  title: 'Delete a folder permanently',
  description:
    'Permanently deletes a folder together with every message in it; nothing goes to Trash. Refused for INBOX, the special folders (Sent, Drafts, Trash, Junk, Archive, All, Flagged and the configured Sent/Drafts folders) and folders that still have subfolders (delete those first). expected_message_count must equal the current number of messages (from email_folder_list with with_counts), so that a folder that changed is not deleted by mistake. Two-step: the first call (without confirmation_token) deletes nothing and returns a preview (message and unread counts) plus a confirmation_token; show it to the user and, after they agree, call again with the same arguments and the token (valid 120 s, single use). To delete only some messages use email_message_delete.',
  risk: 'destructive',
  input: folderDeleteInput,
  async run(input, ctx) {
    const args = strictArgs(folderDeleteInput, input);
    const target = await deletableFolder(ctx, args.folder);
    // A non-selectable container has no messages and cannot be asked for a status.
    const status = target.no_select
      ? { messages: 0, unseen: 0, uid_next: 0, uid_validity: '' }
      : await ctx.client.folderStatus(target.path, opts(ctx));
    if (status.messages !== args.expected_message_count) {
      throw new EmailError(
        'invalid_argument',
        `The folder "${target.path}" contains ${status.messages} messages, not ${args.expected_message_count}. Check its content with email_message_list and confirm the current count.`,
        {
          details: {
            fields: {
              expected_message_count: `the folder currently contains ${status.messages} messages`,
            },
            messages: status.messages,
          },
        },
      );
    }
    const preview = {
      action: `Permanently delete the folder ${target.path}`,
      folder: target.path,
      messages: status.messages,
      unseen: status.unseen,
      effect: `The folder and all ${status.messages} messages in it are removed permanently. Nothing is moved to Trash and it cannot be restored through this server.`,
    };
    const digest = stateDigest(
      'email_folder_delete',
      target.path,
      `${status.uid_validity}:${status.messages}:${status.uid_next}`,
    );
    const step = confirmStep(ctx, 'email_folder_delete', args, digest, preview);
    if (!step.proceed) return raw(step.result);
    await ctx.client.deleteFolder(target.path, opts(ctx));
    return { deleted: true, folder: target.path, messages_deleted: status.messages };
  },
});
