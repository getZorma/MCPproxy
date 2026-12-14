import { z } from 'zod';
import { folderRefSchema } from '../ids.ts';
import { mailboxArg, m365Tool, raw } from '../kit.ts';
import type { Ctx } from '../kit.ts';
import type { MailboxEntry } from '../config.ts';
import { compact } from '../shape.ts';
import { ok } from '@zorma/connector-sdk';

interface GraphFolder {
  id: string;
  displayName?: string;
  parentFolderId?: string;
  childFolderCount?: number;
  totalItemCount?: number;
  unreadItemCount?: number;
  wellKnownName?: string;
}

interface FolderPage {
  value?: GraphFolder[];
  '@odata.nextLink'?: string;
}

const FOLDER_SELECT =
  'id,displayName,parentFolderId,childFolderCount,totalItemCount,unreadItemCount';
const MAX_FOLDERS = 500;

export const mailboxList = m365Tool({
  name: 'm365_mail_mailbox_list',
  title: 'List mailboxes',
  description:
    'Lists the Microsoft 365 mailboxes this server gives access to (user and shared mailboxes), with their label and the rights the server allows on each: "read" always, "modify" (flags, categories, move, folders, drafts), "send" (send, reply, forward, send drafts) and "delete" (permanent delete). Call this first to pick the `mailbox` argument of the other tools.',
  risk: 'read',
  requires: null,
  mailboxless: true,
  input: z.object({ mailbox: mailboxArg.describe('Ignored.') }),
  async run(_args, ctx) {
    return raw(
      ok({
        mailboxes: ctx.client.mailboxes.map((m) =>
          compact({ address: m.address, label: m.label, rights: ['read', ...m.rights] }),
        ),
      }),
    );
  },
});

async function listLevel(
  ctx: Ctx,
  mailbox: MailboxEntry,
  parent: string | undefined,
  out: GraphFolder[],
): Promise<boolean> {
  const segments = parent ? ['mailFolders', parent, 'childFolders'] : ['mailFolders'];
  let skip = 0;
  for (;;) {
    const page = await ctx.client.mailboxRequest<FolderPage>('GET', mailbox, segments, {
      query: { $select: FOLDER_SELECT, $top: 100, ...(skip ? { $skip: skip } : {}) },
      signal: ctx.signal,
      log: ctx.log,
    });
    const items = page.data.value ?? [];
    out.push(...items);
    if (out.length >= MAX_FOLDERS) return false;
    if (!page.data['@odata.nextLink'] || items.length === 0) return true;
    skip += items.length;
  }
}

export const folderList = m365Tool({
  name: 'm365_mail_folder_list',
  title: 'List mail folders',
  description:
    'Lists the mail folders of a mailbox with id, name, parent, total and unread counts, down to `depth` levels (default 2). Well-known folders (inbox, drafts, sentitems, deleteditems, archive, junkemail) can also be addressed by these names in other tools.',
  risk: 'read',
  requires: null,
  input: z.object({
    mailbox: mailboxArg,
    parent: folderRefSchema.optional().describe('List below this folder instead of the top level.'),
    depth: z.number().int().min(1).max(3).optional().describe('Levels to list (default 2, max 3).'),
  }),
  async run(args, ctx, mailbox) {
    const depth = args.depth ?? 2;
    const all: GraphFolder[] = [];
    let complete = await listLevel(ctx, mailbox, args.parent, all);
    let level = all.slice();
    for (let d = 1; d < depth && complete; d++) {
      const next: GraphFolder[] = [];
      for (const f of level) {
        if (!f.childFolderCount) continue;
        const before = all.length;
        complete = await listLevel(ctx, mailbox, f.id, all);
        next.push(...all.slice(before));
        if (!complete) break;
      }
      level = next;
    }
    return {
      mailbox: mailbox.address,
      folders: all.slice(0, MAX_FOLDERS).map((f) =>
        compact({
          id: f.id,
          name: f.displayName,
          parent_id: f.parentFolderId,
          total: f.totalItemCount,
          unread: f.unreadItemCount,
          has_children: f.childFolderCount ? true : undefined,
        }),
      ),
      ...(complete
        ? {}
        : {
            truncated: true,
            hint: `Only the first ${MAX_FOLDERS} folders are shown; use "parent" to list a subtree.`,
          }),
    };
  },
});

export const folderCreate = m365Tool({
  name: 'm365_mail_folder_create',
  title: 'Create a mail folder',
  description:
    'Creates a mail folder at the top level of the mailbox or below `parent`. Needs the "modify" right on the mailbox.',
  risk: 'write',
  requires: 'modify',
  input: z.object({
    mailbox: mailboxArg,
    name: z.string().trim().min(1).max(255).describe('Display name of the new folder.'),
    parent: folderRefSchema.optional().describe('Parent folder; omit for the top level.'),
  }),
  async run(args, ctx, mailbox) {
    const segments = args.parent ? ['mailFolders', args.parent, 'childFolders'] : ['mailFolders'];
    const res = await ctx.client.mailboxRequest<GraphFolder>('POST', mailbox, segments, {
      json: { displayName: args.name },
      signal: ctx.signal,
      log: ctx.log,
    });
    return {
      created: true,
      mailbox: mailbox.address,
      folder: compact({
        id: res.data.id,
        name: res.data.displayName,
        parent_id: res.data.parentFolderId,
      }),
    };
  },
});
