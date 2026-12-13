import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FolderInfo } from './client.ts';
import type { EmailClient } from './client.ts';
import { RESULT_BUDGET } from './limits.ts';
import { createFakeClient, SEED_FOLDERS, startFakeMail } from './testing.ts';
import type { FakeMail } from './testing.ts';
import { callTool, failTool, okTool } from './testing/harness.ts';
import { checkNewFolderPath, folderCreate, folderList, sortFolders } from './tools/folders.ts';

let fake: FakeMail;
let client: EmailClient;

beforeEach(async () => {
  fake = await startFakeMail();
  client = createFakeClient(fake);
});
afterEach(async () => {
  await client.close();
  await fake.close();
});

const paths = (items: { path: string }[]) => items.map((i) => i.path);

describe('email_folder_list', () => {
  it('lists INBOX first, then special folders, then the rest by path', async () => {
    const data = await okTool(folderList, client);
    expect(paths(data.items)).toEqual([
      'INBOX',
      'Drafts',
      'Sent',
      'Archive',
      'Junk',
      'Trash',
      'Empty',
      'Projects',
      'Projects/Alpha',
    ]);
    expect(data.total).toBe(SEED_FOLDERS.length);
    expect(data.delimiter).toBe('/');
    expect(data).not.toHaveProperty('notice');
  });

  it('describes each folder and reports counts from the store', async () => {
    const data = await okTool(folderList, client);
    const byPath = Object.fromEntries(data.items.map((i: { path: string }) => [i.path, i]));
    expect(byPath.INBOX).toMatchObject({
      name: 'INBOX',
      selectable: true,
      subscribed: true,
      messages: fake.store.messages('INBOX').length,
      unseen: fake.store.messages('INBOX').filter((m) => !m.flags.has('\\Seen')).length,
    });
    expect(byPath.Sent).toMatchObject({ special_use: 'sent', name: 'Sent' });
    expect(byPath.Drafts.special_use).toBe('drafts');
    expect(byPath.Trash.special_use).toBe('trash');
    expect(byPath.Empty).toMatchObject({ messages: 0, unseen: 0, has_children: false });
    expect(byPath.Projects).toMatchObject({ has_children: true, messages: 3 });
    expect(byPath['Projects/Alpha']).toMatchObject({ name: 'Alpha', parent: 'Projects' });
    expect(byPath.INBOX).not.toHaveProperty('parent');
    expect(byPath.Empty).not.toHaveProperty('special_use');
  });

  it('leaves out the counts with with_counts false', async () => {
    const data = await okTool(folderList, client, { with_counts: false });
    expect(data.items).toHaveLength(SEED_FOLDERS.length);
    for (const item of data.items) {
      expect(item).not.toHaveProperty('messages');
      expect(item).not.toHaveProperty('unseen');
    }
  });

  it('pages with limit and cursor and rejects a cursor of another query', async () => {
    const first = await okTool(folderList, client, { limit: 4 });
    expect(first.count).toBe(4);
    expect(first.next_cursor).toBeTypeOf('string');
    const second = await okTool(folderList, client, { limit: 4, cursor: first.next_cursor });
    const third = await okTool(folderList, client, { limit: 4, cursor: second.next_cursor });
    expect(third.next_cursor).toBeUndefined();
    expect([...paths(first.items), ...paths(second.items), ...paths(third.items)]).toEqual(
      paths((await okTool(folderList, client)).items),
    );
    const err = await failTool(folderList, client, {
      limit: 4,
      with_counts: false,
      cursor: first.next_cursor,
    });
    expect(err.code).toBe('invalid_argument');
  });

  it('returns folder names with control characters removed and paths unchanged', async () => {
    fake.store.createFolder('Odd\u202Ename\u200B');
    const data = await okTool(folderList, client);
    const odd = data.items.find((i: { path: string }) => i.path.startsWith('Odd'));
    expect(odd.path).toBe('Odd\u202Ename\u200B');
    expect(odd.name).toBe('Oddname');
    for (const item of data.items) {
      // eslint-disable-next-line no-control-regex
      expect(item.name).not.toMatch(/[\u0000-\u001f\u202A-\u202E\u200B]/u);
    }
  });

  it('does not touch the mailbox', async () => {
    const before = SEED_FOLDERS.map((f) => fake.store.messages(f).map((m) => [...m.flags]));
    await okTool(folderList, client);
    expect(SEED_FOLDERS.map((f) => fake.store.messages(f).map((m) => [...m.flags]))).toEqual(
      before,
    );
  });

  it('keeps many folders within the result budget and pages through them', async () => {
    for (let i = 0; i < 120; i++) fake.store.createFolder(`Bulk/${'x'.repeat(150)}-${i}`);
    const call = await callTool(folderList, client, { limit: 50 });
    expect(call.isError).toBe(false);
    expect(JSON.stringify(call.data, null, 2).length).toBeLessThanOrEqual(RESULT_BUDGET);
    expect(call.data.next_cursor).toBeTypeOf('string');
  });

  it('rejects bad arguments at the schema', () => {
    expect(() => folderList.input.parse({ limit: 0 })).toThrow();
    expect(() => folderList.input.parse({ limit: 51 })).toThrow();
    expect(() => folderList.input.parse({ with_counts: 'yes' })).toThrow();
  });
});

describe('sortFolders', () => {
  const folder = (path: string, special_use: FolderInfo['special_use'] = null): FolderInfo => ({
    path,
    name: path,
    delimiter: '/',
    parent_path: null,
    special_use,
    flags: [],
    subscribed: true,
    no_select: false,
    has_children: false,
  });

  it('orders by special use, then path, case-insensitively and independent of the locale', () => {
    const sorted = sortFolders([
      folder('zeta'),
      folder('Éclair'),
      folder('alpha'),
      folder('Beta'),
      folder('Mail/Trash', 'trash'),
      folder('Mail/Sent', 'sent'),
      folder('All Mail', 'all'),
      folder('Mail/Drafts', 'drafts'),
      folder('inbox', 'inbox'),
      folder('Mail/Spam', 'junk'),
      folder('Mail/Archive', 'archive'),
    ]);
    expect(paths(sorted)).toEqual([
      'inbox',
      'Mail/Drafts',
      'Mail/Sent',
      'Mail/Archive',
      'Mail/Spam',
      'Mail/Trash',
      'All Mail',
      'alpha',
      'Beta',
      'zeta',
      'Éclair',
    ]);
  });

  it('does not change its input', () => {
    const input = [folder('b'), folder('a')];
    sortFolders(input);
    expect(paths(input)).toEqual(['b', 'a']);
  });
});

describe('email_folder_create', () => {
  it('creates a folder and returns its path', async () => {
    const data = await okTool(folderCreate, client, { folder: 'Receipts' });
    expect(data).toEqual({ folder: 'Receipts', created: true });
    expect(fake.store.folder('Receipts')).toBeDefined();
    const listed = await okTool(folderList, client);
    expect(paths(listed.items)).toContain('Receipts');
  });

  it('creates a subfolder below an existing folder', async () => {
    const data = await okTool(folderCreate, client, { folder: 'Projects/Beta' });
    expect(data.folder).toBe('Projects/Beta');
    expect(fake.store.folder('Projects/Beta')).toBeDefined();
    expect(fake.store.messages('Projects')).toHaveLength(3);
  });

  it('creates folders with non-ASCII names', async () => {
    const data = await okTool(folderCreate, client, { folder: 'Rechnungen/Übersicht 日本語' });
    expect(data.folder).toBe('Rechnungen/Übersicht 日本語');
    expect(fake.store.folder('Rechnungen/Übersicht 日本語')).toBeDefined();
    const listed = await okTool(folderList, client);
    expect(paths(listed.items)).toContain('Rechnungen/Übersicht 日本語');
  });

  it('reports an existing folder as conflict and creates nothing', async () => {
    const before = fake.store.folders().length;
    const err = await failTool(folderCreate, client, { folder: 'Projects' });
    expect(err.code).toBe('conflict');
    expect(fake.store.folders()).toHaveLength(before);
  });

  it.each([
    ['leading whitespace', ' Receipts'],
    ['trailing whitespace', 'Receipts '],
    ['leading delimiter', '/Receipts'],
    ['trailing delimiter', 'Receipts/'],
    ['empty segment', 'Projects//Beta'],
    ['blank segment', 'Projects/ /Beta'],
    ['INBOX', 'INBOX'],
    ['inbox in lower case', 'inbox'],
    ['star', 'Rec*'],
    ['percent', 'Rec%'],
  ])('refuses %s', async (_name, folder) => {
    const before = fake.store.folders().map((f) => f.path);
    const err = await failTool(folderCreate, client, { folder });
    expect(err.code).toBe('invalid_argument');
    expect(err.details.fields).toHaveProperty('folder');
    expect(fake.store.folders().map((f) => f.path)).toEqual(before);
  });

  it('rejects empty, overlong and control-character paths at the schema', () => {
    expect(() => folderCreate.input.parse({ folder: '' })).toThrow();
    expect(() => folderCreate.input.parse({ folder: 'a'.repeat(256) })).toThrow();
    expect(() => folderCreate.input.parse({ folder: 'a\r\nb' })).toThrow();
    expect(() => folderCreate.input.parse({})).toThrow();
  });

  it('uses the delimiter of the server for the structural checks', () => {
    expect(() => checkNewFolderPath('a.b', '.')).not.toThrow();
    expect(() => checkNewFolderPath('a/b', '.')).not.toThrow();
    expect(() => checkNewFolderPath('a..b', '.')).toThrow(/empty segment/);
    expect(() => checkNewFolderPath('.a', '.')).toThrow(/delimiter/);
    expect(() => checkNewFolderPath('a.', '.')).toThrow(/delimiter/);
    expect(() => checkNewFolderPath('a//b', undefined)).not.toThrow();
  });

  it('passes a server refusal through (over quota)', async () => {
    fake.inject({
      protocol: 'imap',
      command: 'CREATE',
      respond: { status: 'NO', code: 'OVERQUOTA', text: 'Quota exceeded' },
    });
    const err = await failTool(folderCreate, client, { folder: 'Receipts' });
    expect(err.code).toBe('quota_exceeded');
    expect(fake.store.folder('Receipts')).toBeUndefined();
  });
});
