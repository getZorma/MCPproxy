import { z } from 'zod';
import type { FolderInfo } from '../client.ts';
import { cleanHeader } from '../content.ts';
import { EmailError } from '../errors.ts';
import { emailTool, folderArg } from '../kit.ts';
import { compact, pageArgs, paginate } from '../shape.ts';

const MAX_FOLDER_NAME_CHARS = 200;

/** Position of a special-use folder in the list; the rest follow by path. */
const SPECIAL_ORDER = ['drafts', 'sent', 'archive', 'junk', 'trash'];

function rank(folder: FolderInfo): number {
  if (folder.path.toUpperCase() === 'INBOX') return 0;
  if (folder.special_use === 'inbox') return 0;
  if (folder.special_use === null) return SPECIAL_ORDER.length + 2;
  const index = SPECIAL_ORDER.indexOf(folder.special_use);
  return index >= 0 ? index + 1 : SPECIAL_ORDER.length + 1;
}

/** Code-unit order of the lower-cased path: independent of the server's and the host's locale. */
function byPath(a: FolderInfo, b: FolderInfo): number {
  const x = a.path.toLowerCase();
  const y = b.path.toLowerCase();
  if (x !== y) return x < y ? -1 : 1;
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

export function sortFolders(folders: readonly FolderInfo[]): FolderInfo[] {
  return [...folders].sort((a, b) => rank(a) - rank(b) || byPath(a, b));
}

export const folderList = emailTool({
  name: 'email_folder_list',
  title: 'List folders',
  description:
    'Lists the mailbox folders. Call this first to discover the exact folder paths every other e-mail tool needs, and which folder is the Sent, Drafts, Trash, Junk or Archive folder (special_use). Returns INBOX first, then the special folders, then the rest by path; each item has path (use it verbatim as the folder argument), name, parent, special_use, selectable (false: only a container, messages cannot be listed in it), has_children, subscribed and, with with_counts, messages and unseen. Paged: pass next_cursor as cursor to continue.',
  risk: 'read',
  input: z.object({
    with_counts: z
      .boolean()
      .optional()
      .describe(
        'Include the number of messages and unread messages per folder (default true). Set false for a faster answer on mailboxes with many folders.',
      ),
    ...pageArgs,
  }),
  async run(args, ctx) {
    const withCounts = args.with_counts ?? true;
    const folders = sortFolders(
      await ctx.client.listFolders({ withCounts, signal: ctx.signal, log: ctx.log }),
    );
    const items = folders.map((f) =>
      compact({
        path: f.path,
        name: cleanHeader(f.name, MAX_FOLDER_NAME_CHARS),
        parent: f.parent_path ?? undefined,
        special_use: f.special_use ?? undefined,
        selectable: !f.no_select,
        has_children: f.has_children,
        subscribed: f.subscribed,
        messages: withCounts ? f.messages : undefined,
        unseen: withCounts ? f.unseen : undefined,
      }),
    );
    const delimiters = new Set(folders.map((f) => f.delimiter).filter(Boolean));
    const [delimiter] = delimiters.size === 1 ? delimiters : [];
    return paginate(items, args, compact({ delimiter }));
  },
});

const WILDCARD_RE = /[*%]/;

function refuse(problem: string): never {
  throw new EmailError('invalid_argument', `Invalid folder name: ${problem}.`, {
    details: { fields: { folder: problem } },
  });
}

/** Checks a new folder path against the delimiter the server uses (`email_folder_list`). */
export function checkNewFolderPath(path: string, delimiter: string | undefined): void {
  if (path !== path.trim()) refuse('it must not start or end with whitespace');
  if (path.toUpperCase() === 'INBOX') refuse('INBOX always exists and cannot be created');
  if (WILDCARD_RE.test(path)) refuse('the characters * and % are IMAP wildcards and not allowed');
  if (!delimiter) return;
  if (path.startsWith(delimiter) || path.endsWith(delimiter)) {
    refuse(`it must not start or end with the hierarchy delimiter "${delimiter}"`);
  }
  if (path.split(delimiter).some((segment) => segment.trim() === '')) {
    refuse(`it contains an empty segment between two "${delimiter}"`);
  }
}

export const folderCreate = emailTool({
  name: 'email_folder_create',
  title: 'Create folder',
  description:
    'Creates a new mailbox folder. Give the full path; a subfolder is written with the server\'s hierarchy delimiter (usually "/" or ".", visible in the paths from email_folder_list), e.g. "Projects/Beta". Fails with conflict when the folder already exists and with invalid_argument for INBOX, empty segments, leading/trailing whitespace or the wildcards * and %. Returns { folder, created: true }. Use email_message_move or email_message_copy to put messages into it.',
  risk: 'write',
  input: z.object({
    folder: folderArg.describe(
      'Full path of the new folder. Parent folders are separated by the delimiter the server uses, as seen in the paths from email_folder_list (usually "/" or "."), e.g. "Projects/Beta". No leading or trailing delimiter or whitespace, no empty segment, not INBOX, no * or %.',
    ),
  }),
  async run(args, ctx) {
    const opts = { signal: ctx.signal, log: ctx.log };
    const existing = await ctx.client.listFolders({ withCounts: false, ...opts });
    checkNewFolderPath(args.folder, existing.find((f) => f.delimiter)?.delimiter);
    const created = await ctx.client.createFolder(args.folder, opts);
    return { folder: created.path, created: created.created };
  },
});
