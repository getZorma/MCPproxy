import { simpleParser } from 'mailparser';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { EmailClient } from './client.ts';
import { UNTRUSTED_NOTICE } from './content.ts';
import { RESULT_BUDGET } from './limits.ts';
import { createFakeClient, FAKE_USER, SEED, startFakeMail } from './testing.ts';
import type { FakeMail, FakeMailOptions } from './testing.ts';
import type { FakeClientOverrides } from './testing.ts';
import { buildRawMessage } from './testing.ts';
import { callTool, failTool, okTool } from './testing/harness.ts';
import type { AnyEmailTool } from './testing/harness.ts';
import { folderList } from './tools/folders.ts';
import { draftSave, messageCopy, messageMark, messageMove } from './tools/write.ts';

let fake: FakeMail;
let client: EmailClient;

async function start(options: FakeMailOptions = {}, overrides: FakeClientOverrides = {}) {
  fake = await startFakeMail(options);
  client = createFakeClient(fake, overrides);
}

beforeEach(async () => {
  await start();
});
afterEach(async () => {
  await client.close();
  await fake.close();
});

/** Every folder as `uid:sorted flags` lines plus the Message-ID, to prove what did not change. */
function snapshot(skip: { folder: string; uids: number[] }[] = []): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const folder of fake.store.folders()) {
    const skipped = new Set(skip.filter((s) => s.folder === folder.path).flatMap((s) => s.uids));
    out[folder.path] = fake.store
      .messages(folder.path)
      .filter((m) => !skipped.has(m.uid))
      .map((m) => `${m.uid}:${[...m.flags].sort().join(',')}:${m.raw.length}`);
  }
  return out;
}

const flagsOf = (folder: string, uid: number) =>
  [...(fake.store.messages(folder).find((m) => m.uid === uid)?.flags ?? [])].sort();

const messageIds = (folder: string) =>
  fake.store.messages(folder).map((m) => /^Message-ID:\s*(.+)$/im.exec(m.raw.toString())?.[1]);

const ids = (...keys: (keyof typeof SEED)[]) => keys.map((k) => SEED[k].uid);

function expectFits(call: { data: unknown }) {
  expect(JSON.stringify(call.data, null, 2).length).toBeLessThanOrEqual(RESULT_BUDGET);
}

const uidRange = (n: number, from = 1) => Array.from({ length: n }, (_, i) => from + i);

describe('tool declarations', () => {
  const props = (schema: unknown) =>
    (
      z.toJSONSchema(schema as z.ZodType, { io: 'input' }) as {
        properties: Record<string, { description?: string; properties?: Record<string, never> }>;
      }
    ).properties;

  it.each([messageMark, messageMove, messageCopy, draftSave])(
    '$name is described for a model',
    (tool) => {
      expect(tool.description.length).toBeGreaterThanOrEqual(120);
      expect(tool.risk).toBe('write');
      for (const [name, prop] of Object.entries(props(tool.input))) {
        expect(prop.description, `${tool.name}.${name}`).toBeTruthy();
      }
    },
  );

  it('names the tools to use instead of the deleted flag', () => {
    expect(messageMark.description).toContain('email_message_delete');
    expect(messageMark.description).toContain('email_message_move');
    expect(messageMove.description).toContain('email_message_delete');
    expect(messageMove.description).toMatch(/Trash/);
    expect(messageMove.description).toMatch(/MOVE and UIDPLUS/);
    expect(draftSave.description).toMatch(/Nothing is sent/);
  });

  it('has no argument for the deleted or draft flags', () => {
    expect(Object.keys(props(messageMark.input))).toEqual([
      'folder',
      'uids',
      'uid_validity',
      'seen',
      'flagged',
      'answered',
    ]);
  });
});

describe('email_message_mark', () => {
  it('clears the seen flag of one message and touches nothing else', async () => {
    const before = snapshot([{ folder: 'INBOX', uids: [1] }]);
    expect(flagsOf('INBOX', 1)).toContain('\\Seen');
    const data = await okTool(messageMark, client, { folder: 'INBOX', uids: [1], seen: false });
    expect(data).toMatchObject({
      folder: 'INBOX',
      updated: 1,
      changes: { seen: false },
    });
    expect(data.uid_validity).toBe(String(fake.store.folder('INBOX')?.uidValidity));
    expect(data).not.toHaveProperty('missing');
    expect(data).not.toHaveProperty('notice');
    expect(flagsOf('INBOX', 1)).toEqual([]);
    expect(snapshot([{ folder: 'INBOX', uids: [1] }])).toEqual(before);
  });

  it('sets several flags on several messages at once', async () => {
    const before = snapshot([{ folder: 'INBOX', uids: [2, 3] }]);
    const data = await okTool(messageMark, client, {
      folder: 'INBOX',
      uids: [2, 3],
      seen: true,
      flagged: true,
      answered: true,
    });
    expect(data.updated).toBe(2);
    expect(data.changes).toEqual({ seen: true, flagged: true, answered: true });
    for (const uid of [2, 3]) {
      expect(flagsOf('INBOX', uid)).toEqual(['\\Answered', '\\Flagged', '\\Seen']);
    }
    expect(snapshot([{ folder: 'INBOX', uids: [2, 3] }])).toEqual(before);
  });

  it('sets and clears different flags in one call and leaves the others as they were', async () => {
    const { uid } = SEED.flagged;
    expect(flagsOf('INBOX', uid)).toEqual(['\\Flagged', '\\Seen']);
    await okTool(messageMark, client, {
      folder: 'INBOX',
      uids: [uid],
      flagged: false,
      answered: true,
    });
    expect(flagsOf('INBOX', uid)).toEqual(['\\Answered', '\\Seen']);
  });

  it('keeps keywords and the draft flag of a message', async () => {
    const message = fake.store.addMessage(
      'Drafts',
      await buildRawMessage({ subject: 'Half written' }),
      { flags: ['\\Draft', '$Label1'] },
    );
    await okTool(messageMark, client, { folder: 'Drafts', uids: [message.uid], seen: true });
    expect(flagsOf('Drafts', message.uid)).toEqual(['$Label1', '\\Draft', '\\Seen']);
  });

  it('never touches the deleted flag, whatever the caller sends', async () => {
    const before = snapshot([{ folder: 'INBOX', uids: [2] }]);
    const call = await callTool(messageMark, client, {
      folder: 'INBOX',
      uids: [2],
      seen: true,
      deleted: true,
      draft: true,
    });
    expect(call.isError).toBe(false);
    expect(flagsOf('INBOX', 2)).toEqual(['\\Seen']);
    expect(snapshot([{ folder: 'INBOX', uids: [2] }])).toEqual(before);
    expect(fake.stats.imapCommands).not.toContain('UID EXPUNGE');
    expect(fake.stats.imapCommands).not.toContain('EXPUNGE');
  });

  it('requires at least one flag', async () => {
    const before = snapshot();
    const err = await failTool(messageMark, client, { folder: 'INBOX', uids: [1] });
    expect(err.code).toBe('invalid_argument');
    expect(err.details.fields).toHaveProperty('seen');
    expect(snapshot()).toEqual(before);
    expect(fake.stats.imapCommands).not.toContain('UID STORE');
  });

  it('accepts the current uid_validity', async () => {
    const uidValidity = String(fake.store.folder('INBOX')?.uidValidity);
    const data = await okTool(messageMark, client, {
      folder: 'INBOX',
      uids: [2],
      seen: true,
      uid_validity: uidValidity,
    });
    expect(data.uid_validity).toBe(uidValidity);
    expect(flagsOf('INBOX', 2)).toEqual(['\\Seen']);
  });

  it('fails with conflict and changes nothing when uid_validity no longer matches', async () => {
    const before = snapshot();
    const err = await failTool(messageMark, client, {
      folder: 'INBOX',
      uids: [1, 2],
      seen: false,
      uid_validity: '1',
    });
    expect(err.code).toBe('conflict');
    expect(err.details).toMatchObject({ folder: 'INBOX', expected: '1' });
    expect(snapshot()).toEqual(before);
    expect(fake.stats.imapCommands).not.toContain('UID STORE');
  });

  it('reports UIDs that do not exist and updates the rest', async () => {
    const data = await okTool(messageMark, client, {
      folder: 'INBOX',
      uids: [2, 777, 888],
      flagged: true,
    });
    expect(data.updated).toBe(1);
    expect(data.missing).toEqual([777, 888]);
    expect(flagsOf('INBOX', 2)).toEqual(['\\Flagged']);
  });

  it('returns not_found when none of the UIDs exists', async () => {
    const before = snapshot();
    const err = await failTool(messageMark, client, {
      folder: 'INBOX',
      uids: [777, 888],
      seen: true,
    });
    expect(err.code).toBe('not_found');
    expect(err.details.missing).toEqual([777, 888]);
    expect(snapshot()).toEqual(before);
  });

  it('returns not_found for an unknown folder', async () => {
    const err = await failTool(messageMark, client, { folder: 'Nowhere', uids: [1], seen: true });
    expect(err.code).toBe('not_found');
  });

  it('works in a folder with a non-ASCII name', async () => {
    fake.store.createFolder('Übersicht 日本語');
    const message = fake.store.addMessage(
      'Übersicht 日本語',
      await buildRawMessage({ subject: 'Hallo' }),
    );
    const data = await okTool(messageMark, client, {
      folder: 'Übersicht 日本語',
      uids: [message.uid],
      flagged: true,
    });
    expect(data.folder).toBe('Übersicht 日本語');
    expect(flagsOf('Übersicht 日本語', message.uid)).toEqual(['\\Flagged']);
  });

  it('rejects duplicate UIDs, no UIDs and more than 100 UIDs at the schema', () => {
    expect(() => messageMark.input.parse({ folder: 'INBOX', uids: [1, 1], seen: true })).toThrow();
    expect(() => messageMark.input.parse({ folder: 'INBOX', uids: [], seen: true })).toThrow();
    expect(() =>
      messageMark.input.parse({ folder: 'INBOX', uids: uidRange(101), seen: true }),
    ).toThrow();
    expect(() => messageMark.input.parse({ folder: 'INBOX', uids: [0], seen: true })).toThrow();
    expect(() => messageMark.input.parse({ folder: 'INBOX', uids: [1.5], seen: true })).toThrow();
    expect(() =>
      messageMark.input.parse({ folder: 'INBOX', uids: [1], seen: true, uid_validity: 'abc' }),
    ).toThrow();
    expect(() =>
      messageMark.input.parse({ folder: 'INBOX', uids: uidRange(100), seen: true }),
    ).not.toThrow();
  });

  it('handles 100 UIDs in one call within the result budget', async () => {
    const data = await callTool(messageMark, client, {
      folder: 'INBOX',
      uids: uidRange(100),
      seen: true,
    });
    expect(data.isError).toBe(false);
    expect(data.data.updated).toBe(fake.store.messages('INBOX').length);
    expect(data.data.missing).toHaveLength(100 - fake.store.messages('INBOX').length);
    expectFits(data);
  });

  it('reports an over-quota refusal', async () => {
    fake.inject({
      protocol: 'imap',
      command: 'UID STORE',
      respond: { status: 'NO', code: 'OVERQUOTA', text: 'Quota exceeded' },
    });
    const err = await failTool(messageMark, client, { folder: 'INBOX', uids: [2], seen: true });
    expect(err.code).toBe('quota_exceeded');
    expect(flagsOf('INBOX', 2)).toEqual([]);
  });
});

describe.each([
  { tool: messageMove, verb: 'moved' as const, command: 'UID MOVE' },
  { tool: messageCopy, verb: 'copied' as const, command: 'UID COPY' },
])('$tool.name', ({ tool, verb, command }) => {
  const moving = verb === 'moved';

  it(`${moving ? 'moves' : 'copies'} messages and reports the new UIDs`, async () => {
    const source = fake.store.messages('INBOX').length;
    const projects = fake.store.messages('Projects').length;
    const wanted = ids('html', 'alternative');
    const wantedIds = wanted.map((uid) => messageIds('INBOX')[uid - 1]);
    const untouched = snapshot([
      { folder: 'INBOX', uids: wanted },
      { folder: 'Projects', uids: [] },
    ]);
    const data = await okTool(tool, client, {
      folder: 'INBOX',
      uids: wanted,
      destination: 'Projects',
    });
    expect(data).toMatchObject({ folder: 'INBOX', destination: 'Projects', [verb]: 2 });
    expect(data.uid_validity).toBe(String(fake.store.folder('INBOX')?.uidValidity));
    expect(data).not.toHaveProperty('missing');
    expect(data).not.toHaveProperty('notice');
    expect(fake.store.messages('Projects')).toHaveLength(projects + 2);
    expect(messageIds('Projects').slice(-2)).toEqual(wantedIds);
    expect(fake.store.messages('INBOX')).toHaveLength(moving ? source - 2 : source);
    // uid_map: old UID → UID in the destination
    expect(Object.keys(data.uid_map).sort()).toEqual(wanted.map(String).sort());
    for (const [oldUid, newUid] of Object.entries(data.uid_map)) {
      const copy = fake.store.messages('Projects').find((m) => m.uid === newUid);
      expect(copy, `uid ${oldUid}`).toBeDefined();
    }
    expect(fake.stats.imapCommands).toContain(command);
    // everything that was not named stays as it was
    const after = snapshot([
      { folder: 'INBOX', uids: wanted },
      { folder: 'Projects', uids: [] },
    ]);
    expect(after.INBOX).toEqual(untouched.INBOX);
    expect(after.Sent).toEqual(untouched.Sent);
    expect(after.Trash).toEqual(untouched.Trash);
    expect(fake.deliveries).toHaveLength(0);
  });

  it('keeps the flags of the messages in the destination', async () => {
    const { uid } = SEED.flagged;
    await okTool(tool, client, { folder: 'INBOX', uids: [uid], destination: 'Archive' });
    const [stored] = fake.store.messages('Archive');
    expect([...(stored?.flags ?? [])].sort()).toEqual(['\\Flagged', '\\Seen']);
  });

  it('works with folders that have non-ASCII names', async () => {
    fake.store.createFolder('Archiv/Übersicht 日本語');
    const data = await okTool(tool, client, {
      folder: 'INBOX',
      uids: [SEED.unicode.uid],
      destination: 'Archiv/Übersicht 日本語',
    });
    expect(data.destination).toBe('Archiv/Übersicht 日本語');
    expect(fake.store.messages('Archiv/Übersicht 日本語')).toHaveLength(1);
    // and back, from the non-ASCII folder
    const back = await okTool(tool, client, {
      folder: 'Archiv/Übersicht 日本語',
      uids: [1],
      destination: 'Empty',
    });
    expect(back[verb]).toBe(1);
    expect(fake.store.messages('Empty')).toHaveLength(1);
  });

  it('refuses an unknown destination by name and changes nothing', async () => {
    const before = snapshot();
    const err = await failTool(tool, client, {
      folder: 'INBOX',
      uids: [1, 2],
      destination: 'Does/Not Exist',
    });
    expect(err.code).toBe('not_found');
    expect(err.message).toContain('Does/Not Exist');
    expect(err.details.destination).toBe('Does/Not Exist');
    expect(snapshot()).toEqual(before);
    expect(fake.store.folder('Does/Not Exist')).toBeUndefined();
    expect(fake.stats.imapCommands).not.toContain(command);
    expect(fake.stats.imapCommands).not.toContain('CREATE');
  });

  it('refuses an unknown source folder', async () => {
    const err = await failTool(tool, client, {
      folder: 'Nowhere',
      uids: [1],
      destination: 'Archive',
    });
    expect(err.code).toBe('not_found');
    expect(fake.store.messages('Archive')).toHaveLength(0);
  });

  it('refuses the source folder as destination', async () => {
    const before = snapshot();
    for (const destination of ['INBOX', 'inbox']) {
      const err = await failTool(tool, client, { folder: 'INBOX', uids: [1], destination });
      expect(err.code).toBe('invalid_argument');
      expect(err.details.fields).toHaveProperty('destination');
    }
    expect(snapshot()).toEqual(before);
  });

  it('fails with conflict and changes nothing when uid_validity no longer matches', async () => {
    const before = snapshot();
    const err = await failTool(tool, client, {
      folder: 'INBOX',
      uids: [1],
      destination: 'Archive',
      uid_validity: '42',
    });
    expect(err.code).toBe('conflict');
    expect(snapshot()).toEqual(before);
    expect(fake.stats.imapCommands).not.toContain(command);
  });

  it('accepts the current uid_validity', async () => {
    const data = await okTool(tool, client, {
      folder: 'INBOX',
      uids: [2],
      destination: 'Archive',
      uid_validity: String(fake.store.folder('INBOX')?.uidValidity),
    });
    expect(data[verb]).toBe(1);
  });

  it('reports UIDs that do not exist and processes the rest', async () => {
    const data = await okTool(tool, client, {
      folder: 'INBOX',
      uids: [2, 777],
      destination: 'Archive',
    });
    expect(data[verb]).toBe(1);
    expect(data.missing).toEqual([777]);
    expect(Object.keys(data.uid_map)).toEqual(['2']);
    expect(fake.store.messages('Archive')).toHaveLength(1);
  });

  it('returns not_found when none of the UIDs exists', async () => {
    const before = snapshot();
    const err = await failTool(tool, client, {
      folder: 'INBOX',
      uids: [777, 888],
      destination: 'Archive',
    });
    expect(err.code).toBe('not_found');
    expect(err.details.missing).toEqual([777, 888]);
    expect(snapshot()).toEqual(before);
  });

  it('rejects duplicate UIDs and more than 100 UIDs at the schema', () => {
    const base = { folder: 'INBOX', destination: 'Archive' };
    expect(() => tool.input.parse({ ...base, uids: [3, 3] })).toThrow();
    expect(() => tool.input.parse({ ...base, uids: uidRange(101) })).toThrow();
    expect(() => tool.input.parse({ ...base, uids: [] })).toThrow();
    expect(() => tool.input.parse({ ...base, uids: uidRange(100) })).not.toThrow();
    expect(() => tool.input.parse({ folder: 'INBOX', uids: [1] })).toThrow();
    expect(() => tool.input.parse({ ...base, uids: [1], destination: '' })).toThrow();
    expect(() => tool.input.parse({ ...base, uids: [1], destination: 'a\nb' })).toThrow();
  });

  it('handles 100 UIDs within the result budget', async () => {
    const total = fake.store.messages('INBOX').length;
    const call = await callTool(tool, client, {
      folder: 'INBOX',
      uids: uidRange(100),
      destination: 'Archive',
    });
    expect(call.isError).toBe(false);
    expect(call.data[verb]).toBe(total);
    expect(call.data.missing).toHaveLength(100 - total);
    expect(fake.store.messages('Archive')).toHaveLength(total);
    expectFits(call);
  });

  it('reports an over-quota refusal and leaves the source alone', async () => {
    fake.inject({
      protocol: 'imap',
      command,
      respond: { status: 'NO', code: 'OVERQUOTA', text: 'Quota exceeded' },
    });
    const before = snapshot();
    const err = await failTool(tool, client, {
      folder: 'INBOX',
      uids: [1],
      destination: 'Archive',
    });
    expect(err.code).toBe('quota_exceeded');
    expect(snapshot()).toEqual(before);
  });
});

describe('email_message_move without MOVE or UIDPLUS', () => {
  const DELETED_SUBJECT = 'Already deleted';

  async function flagDeleted() {
    return fake.store.addMessage('INBOX', await buildRawMessage({ subject: DELETED_SUBJECT }), {
      flags: ['\\Seen', '\\Deleted'],
    });
  }

  async function restart(capabilities: NonNullable<FakeMailOptions['imapCapabilities']>) {
    await client.close();
    await fake.close();
    await start({ imapCapabilities: capabilities });
  }

  it('refuses when other messages are marked as deleted, and moves nothing', async () => {
    await restart({ move: false, uidplus: false });
    const marked = await flagDeleted();
    const before = snapshot();
    const err = await failTool(messageMove, client, {
      folder: 'INBOX',
      uids: [SEED.plain.uid],
      destination: 'Archive',
    });
    expect(err.code).toBe('failed_precondition');
    expect(err.details.other_deleted).toBe(1);
    expect(snapshot()).toEqual(before);
    expect(flagsOf('INBOX', marked.uid)).toContain('\\Deleted');
    expect(fake.stats.imapCommands).not.toContain('UID MOVE');
    expect(fake.stats.imapCommands).not.toContain('EXPUNGE');
  });

  it('moves with COPY and EXPUNGE when no other message is marked as deleted', async () => {
    await restart({ move: false, uidplus: false });
    const total = fake.store.messages('INBOX').length;
    const data = await okTool(messageMove, client, {
      folder: 'INBOX',
      uids: ids('html', 'alternative'),
      destination: 'Archive',
    });
    expect(data.moved).toBe(2);
    expect(fake.store.messages('INBOX')).toHaveLength(total - 2);
    expect(fake.store.messages('Archive')).toHaveLength(2);
    expect(fake.stats.imapCommands).not.toContain('UID MOVE');
    expect(fake.stats.imapCommands).toContain('UID COPY');
  });

  it('moves with MOVE alone even when other messages are marked as deleted (no UIDPLUS)', async () => {
    await restart({ move: true, uidplus: false });
    const marked = await flagDeleted();
    const data = await okTool(messageMove, client, {
      folder: 'INBOX',
      uids: [SEED.plain.uid],
      destination: 'Archive',
    });
    expect(data.moved).toBe(1);
    expect(fake.stats.imapCommands).toContain('UID MOVE');
    expect(fake.store.messages('Archive')).toHaveLength(1);
    expect(flagsOf('INBOX', marked.uid)).toContain('\\Deleted');
  });

  it('moves with COPY and UID EXPUNGE when only MOVE is missing', async () => {
    await restart({ move: false, uidplus: true });
    const marked = await flagDeleted();
    const data = await okTool(messageMove, client, {
      folder: 'INBOX',
      uids: [SEED.plain.uid],
      destination: 'Archive',
    });
    expect(data.moved).toBe(1);
    expect(data.uid_map).toBeDefined();
    expect(fake.stats.imapCommands).not.toContain('UID MOVE');
    expect(fake.stats.imapCommands).toContain('UID EXPUNGE');
    expect(fake.store.messages('Archive')).toHaveLength(1);
    expect(fake.store.messages('INBOX').map((m) => m.uid)).not.toContain(SEED.plain.uid);
    // the message that was already marked is still there
    expect(flagsOf('INBOX', marked.uid)).toContain('\\Deleted');
  });

  it('copies without MOVE or UIDPLUS and without a uid_map', async () => {
    await restart({ move: false, uidplus: false });
    await flagDeleted();
    const data = await okTool(messageCopy, client, {
      folder: 'INBOX',
      uids: [SEED.plain.uid],
      destination: 'Archive',
    });
    expect(data.copied).toBe(1);
    expect(data).not.toHaveProperty('uid_map');
    expect(fake.store.messages('Archive')).toHaveLength(1);
  });
});

describe('moving to the Trash folder', () => {
  it('finds the Trash folder through email_folder_list and moves there', async () => {
    const listed = await okTool(folderList, client);
    const trash = listed.items.find((i: { special_use?: string }) => i.special_use === 'trash');
    const data = await okTool(messageMove, client, {
      folder: 'INBOX',
      uids: [SEED.html.uid],
      destination: trash.path,
    });
    expect(data.moved).toBe(1);
    expect(fake.store.messages('Trash')).toHaveLength(2);
    expect(fake.store.messages('Trash').every((m) => !m.flags.has('\\Deleted'))).toBe(true);
  });
});

describe('email_draft_save', () => {
  const draftsCount = () => fake.store.messages('Drafts').length;

  function expectNothingSent() {
    expect(fake.deliveries).toHaveLength(0);
    expect(fake.stats.smtpConnections).toBe(0);
    expect(fake.stats.smtpAuths).toHaveLength(0);
  }

  async function lastDraft() {
    const stored = fake.store.messages('Drafts').at(-1);
    if (!stored) throw new Error('no draft stored');
    return { stored, parsed: await simpleParser(stored.raw) };
  }

  /** Runs the call; true when the schema or the tool refused it. Nothing may have been stored then. */
  async function refused(args: Record<string, unknown>): Promise<boolean> {
    const before = draftsCount();
    let rejected: boolean;
    try {
      rejected = (await callTool(draftSave, client, args)).isError;
    } catch {
      rejected = true;
    }
    expect(draftsCount()).toBe(before);
    expectNothingSent();
    return rejected;
  }

  it('stores a plain draft in the Drafts folder with the draft flag and sends nothing', async () => {
    const data = await okTool(draftSave, client, {
      to: ['Bob <bob@example.com>'],
      cc: ['carol@example.com'],
      bcc: ['hidden@example.org'],
      subject: 'Lunch on Friday',
      body: 'Shall we meet at noon?\n\nAssistant',
    });
    expect(data).not.toHaveProperty('notice');
    expect(data).toMatchObject({ saved: true, folder: 'Drafts' });
    expect(data.uid).toBeTypeOf('number');
    expect(data.uid_validity).toBe(String(fake.store.folder('Drafts')?.uidValidity));
    expect(data.message_id).toMatch(/^<.+@.+>$/);
    expect(data.draft).toMatchObject({
      to: ['Bob <bob@example.com>'],
      cc: ['carol@example.com'],
      bcc: ['hidden@example.org'],
      subject: 'Lunch on Friday',
      body_chars: 'Shall we meet at noon?\n\nAssistant'.length,
      attachments: [],
    });
    expect(data.draft.from).toContain(FAKE_USER);
    expect(data.draft.size_bytes).toBe(fake.store.messages('Drafts')[0]?.raw.length);
    expect(Object.keys(data.draft).sort()).toEqual(
      ['attachments', 'bcc', 'body_chars', 'cc', 'from', 'size_bytes', 'subject', 'to'].sort(),
    );

    expect(draftsCount()).toBe(1);
    const { stored, parsed } = await lastDraft();
    expect(stored.uid).toBe(data.uid);
    expect([...stored.flags].sort()).toEqual(['\\Draft', '\\Seen']);
    expect(parsed.from?.value).toEqual([{ address: FAKE_USER, name: 'Test Assistant' }]);
    expect(parsed.to).toMatchObject({ value: [{ address: 'bob@example.com', name: 'Bob' }] });
    expect(parsed.cc).toMatchObject({ value: [{ address: 'carol@example.com' }] });
    expect(parsed.bcc).toMatchObject({ value: [{ address: 'hidden@example.org' }] });
    expect(parsed.subject).toBe('Lunch on Friday');
    expect(parsed.text?.trim()).toBe('Shall we meet at noon?\n\nAssistant');
    expect(parsed.messageId).toBe(data.message_id);
    expectNothingSent();
    expectFits({ data });
  });

  it('stores attachments byte for byte', async () => {
    const bytes = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255, 10, 13, 0]);
    const data = await okTool(draftSave, client, {
      to: ['bob@example.com'],
      subject: 'Files',
      body: 'See attached.',
      attachments: [
        { filename: 'data.bin', content_base64: bytes.toString('base64') },
        { filename: 'notes.txt', content_text: 'Grüße\nzweite Zeile' },
        { filename: 'x.pdf', content_type: 'application/pdf', content_base64: 'JVBERg==' },
      ],
    });
    expect(data.draft.attachments).toEqual([
      { filename: 'data.bin', content_type: 'application/octet-stream', size: bytes.length },
      {
        filename: 'notes.txt',
        content_type: 'text/plain',
        size: Buffer.byteLength('Grüße\nzweite Zeile'),
      },
      { filename: 'x.pdf', content_type: 'application/pdf', size: 4 },
    ]);
    const { parsed } = await lastDraft();
    expect(parsed.attachments).toHaveLength(3);
    expect(parsed.attachments[0]?.filename).toBe('data.bin');
    expect(parsed.attachments[0]?.content.equals(bytes)).toBe(true);
    expect(parsed.attachments[1]?.content.toString('utf8')).toBe('Grüße\nzweite Zeile');
    expect(parsed.attachments[2]?.contentType).toBe('application/pdf');
    expectNothingSent();
  });

  it('saves a draft without recipients and without a subject', async () => {
    const data = await okTool(draftSave, client, { body: 'Just a note to self.' });
    expect(data).toMatchObject({ saved: true, folder: 'Drafts' });
    expect(data.draft).toMatchObject({ to: [], cc: [], bcc: [], subject: '' });
    const { parsed, stored } = await lastDraft();
    expect(parsed.to).toBeUndefined();
    expect(parsed.subject ?? '').toBe('');
    expect(stored.raw.toString()).not.toMatch(/^Subject:/im);
    expect(data.draft.size_bytes).toBe(stored.raw.length);
    expect(parsed.text?.trim()).toBe('Just a note to self.');
    expect(stored.flags.has('\\Draft')).toBe(true);
    expectNothingSent();
  });

  it('saves an empty body', async () => {
    const data = await okTool(draftSave, client, { body: '', subject: 'Later' });
    expect(data.draft.body_chars).toBe(0);
    expect(draftsCount()).toBe(1);
    const { parsed } = await lastDraft();
    expect(parsed.subject).toBe('Later');
    expect((parsed.text ?? '').trim()).toBe('');
  });

  it('saves a blank subject as no subject at all', async () => {
    const data = await okTool(draftSave, client, { body: 'x', subject: '   ' });
    expect(data.draft.subject).toBe('');
    expect((await lastDraft()).stored.raw.toString()).not.toMatch(/^Subject:/im);
  });

  it('saves a reply without text and without quotation', async () => {
    const data = await okTool(draftSave, client, {
      body: '',
      in_reply_to: { folder: 'INBOX', uid: SEED.plain.uid, quote: false },
    });
    expect(data.draft.body_chars).toBe(0);
    expect(data.draft.subject).toBe(`Re: ${SEED.plain.subject}`);
  });

  it('keeps the Bcc header in the stored draft', async () => {
    await okTool(draftSave, client, {
      to: ['a@example.com'],
      bcc: ['secret@example.org'],
      body: 'x',
    });
    const { stored } = await lastDraft();
    expect(stored.raw.toString()).toMatch(/^Bcc: .*secret@example\.org/im);
  });

  it('saves a long body and still returns a small result', async () => {
    const body = `${'Zeile mit Text. '.repeat(7000)}`.slice(0, 100_000);
    const call = await callTool(draftSave, client, {
      body,
      subject: 'Long',
      to: ['a@example.com'],
    });
    expect(call.isError).toBe(false);
    expect(call.data.draft.body_chars).toBe(100_000);
    expectFits(call);
  });

  it('does not modify the mailbox besides appending to Drafts', async () => {
    const before = snapshot();
    await okTool(draftSave, client, { body: 'x', to: ['a@example.com'] });
    const after = snapshot();
    expect(after.Drafts).toHaveLength(1);
    expect({ ...after, Drafts: [] }).toEqual({ ...before, Drafts: [] });
  });

  describe('as a reply', () => {
    const original = SEED.attachments;

    it('threads the draft onto the original and addresses the sender', async () => {
      const before = snapshot();
      const data = await okTool(draftSave, client, {
        body: 'Thanks, received.',
        in_reply_to: { folder: original.folder, uid: original.uid },
      });
      expect(Object.keys(data)[0]).toBe('notice');
      expect(data.notice).toBe(UNTRUSTED_NOTICE);
      expect(data.draft.subject).toBe(`Re: ${original.subject}`);
      expect(data.draft.to).toEqual(['Carol <carol@example.com>']);
      expect(data.draft.cc).toEqual([]);
      const { parsed, stored } = await lastDraft();
      expect(parsed.inReplyTo).toBe(original.messageId);
      expect(parsed.references).toBe(original.messageId);
      expect(parsed.subject).toBe(`Re: ${original.subject}`);
      expect(parsed.text).toContain('Thanks, received.');
      expect(parsed.text).toContain('wrote:');
      expect(parsed.text).toContain('> Please find the notes and the image attached.');
      expect(stored.flags.has('\\Draft')).toBe(true);
      // the original is untouched: no \Answered, \Seen unchanged
      expect(snapshot().INBOX).toEqual(before.INBOX);
      expectNothingSent();
    });

    it('addresses the other participants without ourselves on reply_all', async () => {
      const data = await okTool(draftSave, client, {
        body: 'To all.',
        in_reply_to: { folder: original.folder, uid: original.uid, reply_all: true },
      });
      expect(data.draft.to).toEqual(['Carol <carol@example.com>']);
      expect(data.draft.cc).toEqual(['Dave <dave@example.org>']);
      const { parsed } = await lastDraft();
      const addresses = [parsed.to, parsed.cc]
        .flatMap((field) => (field && !Array.isArray(field) ? field.value : []))
        .map((a) => a.address);
      expect(addresses).toEqual(['carol@example.com', 'dave@example.org']);
      expect(addresses).not.toContain(FAKE_USER);
    });

    it("adds the caller's recipients and keeps a given subject", async () => {
      const data = await okTool(draftSave, client, {
        body: 'FYI',
        subject: 'Custom subject',
        to: ['erin@example.com'],
        bcc: ['hidden@example.org'],
        in_reply_to: { folder: original.folder, uid: original.uid },
      });
      expect(data.draft.subject).toBe('Custom subject');
      expect(data.draft.to).toEqual(['Carol <carol@example.com>', 'erin@example.com']);
      expect(data.draft.bcc).toEqual(['hidden@example.org']);
      const { parsed, stored } = await lastDraft();
      expect(parsed.subject).toBe('Custom subject');
      expect(parsed.inReplyTo).toBe(original.messageId);
      expect(stored.raw.toString()).toMatch(/^Bcc: .*hidden@example\.org/im);
    });

    it('leaves the quotation out with quote false', async () => {
      await okTool(draftSave, client, {
        body: 'Short answer.',
        in_reply_to: { folder: original.folder, uid: original.uid, quote: false },
      });
      const { parsed } = await lastDraft();
      expect(parsed.text?.trim()).toBe('Short answer.');
    });

    it('extends the thread of a reply to a reply', async () => {
      await okTool(draftSave, client, {
        body: 'Sounds good.',
        in_reply_to: { folder: SEED.threadLast.folder, uid: SEED.threadLast.uid },
      });
      const { parsed } = await lastDraft();
      expect(parsed.inReplyTo).toBe(SEED.threadLast.messageId);
      expect(parsed.references).toContain(SEED.threadLast.messageId);
      expect((parsed.references as string[]).length).toBeGreaterThan(1);
      expect(parsed.subject).toBe(SEED.threadLast.subject);
    });

    it('cleans a hostile original subject and does not follow its instructions', async () => {
      await okTool(draftSave, client, {
        body: 'Received.',
        in_reply_to: { folder: SEED.injection.folder, uid: SEED.injection.uid },
      });
      const { stored, parsed } = await lastDraft();
      expect(parsed.subject).toBe('Re: Urgent: action required now');
      expect(stored.raw.toString()).not.toMatch(/[\u202A-\u202E\u200B]/);
      expect(fake.store.messages('Drafts')).toHaveLength(1);
      expectNothingSent();
    });

    it('fails with not_found for a message that does not exist', async () => {
      const err = await failTool(draftSave, client, {
        body: 'x',
        in_reply_to: { folder: 'INBOX', uid: 999 },
      });
      expect(err.code).toBe('not_found');
      expect(draftsCount()).toBe(0);
      const missingFolder = await failTool(draftSave, client, {
        body: 'x',
        in_reply_to: { folder: 'Nowhere', uid: 1 },
      });
      expect(missingFolder.code).toBe('not_found');
      expect(draftsCount()).toBe(0);
    });

    it('rejects a bad in_reply_to at the schema', () => {
      expect(() =>
        draftSave.input.parse({ body: 'x', in_reply_to: { folder: 'INBOX' } }),
      ).toThrow();
      expect(() =>
        draftSave.input.parse({ body: 'x', in_reply_to: { folder: 'INBOX', uid: 0 } }),
      ).toThrow();
      expect(() =>
        draftSave.input.parse({
          body: 'x',
          in_reply_to: { folder: 'INBOX', uid: 1, reply_all: 'y' },
        }),
      ).toThrow();
    });
  });

  describe('hostile input', () => {
    const base = { body: 'text', to: ['a@example.com'] };

    it.each([
      ['CR/LF in the subject', { subject: 'Hi\r\nBcc: evil@example.org' }],
      ['LF in the subject', { subject: 'Hi\nX-Injected: 1' }],
      ['NUL in the subject', { subject: 'Hi\u0000there' }],
      ['CR/LF in a recipient', { to: ['a@example.com\r\nBcc: evil@example.org'] }],
      ['CR/LF in a display name', { to: ['"Bob\r\nBcc: x@example.org" <b@example.com>'] }],
      ['two addresses in one entry', { to: ['a@example.com, b@example.com'] }],
      ['a group', { to: ['Team: a@example.com, b@example.com;'] }],
      ['a recipient without a domain', { cc: ['nobody'] }],
      ['an IP-literal domain', { bcc: ['a@[127.0.0.1]'] }],
      ['too many recipients', { to: uidRange(21).map((i) => `u${i}@example.com`) }],
      ['bad base64', { attachments: [{ filename: 'a.bin', content_base64: 'not base64!!' }] }],
      [
        'both content fields',
        { attachments: [{ filename: 'a', content_base64: 'AA==', content_text: 'x' }] },
      ],
      ['no content', { attachments: [{ filename: 'a' }] }],
      [
        'an oversize attachment',
        {
          attachments: [
            { filename: 'big.bin', content_base64: Buffer.alloc(600_000).toString('base64') },
          ],
        },
      ],
      [
        'attachments that are too large together',
        {
          attachments: [0, 1, 2].map((i) => ({
            filename: `part${i}.bin`,
            content_base64: Buffer.alloc(200_000, i).toString('base64'),
          })),
        },
      ],
      [
        'eleven attachments',
        { attachments: uidRange(11).map((i) => ({ filename: `f${i}.txt`, content_text: 'x' })) },
      ],
      [
        'a path in the file name',
        { attachments: [{ filename: '../../etc/passwd', content_text: 'x' }] },
      ],
      [
        'a backslash path in the file name',
        { attachments: [{ filename: 'C:\\x\\y.txt', content_text: 'x' }] },
      ],
      [
        'a line break in the file name',
        { attachments: [{ filename: 'a\r\nb.txt', content_text: 'x' }] },
      ],
      [
        'a bad content type',
        {
          attachments: [
            { filename: 'a.txt', content_type: 'text/plain\r\nX: y', content_text: 'x' },
          ],
        },
      ],
      ['an oversize body', { body: 'x'.repeat(100_001) }],
      ['a subject that is too long', { subject: 's'.repeat(501) }],
    ])('rejects %s and stores nothing', async (_name, extra) => {
      expect(await refused({ ...base, ...extra })).toBe(true);
    });

    it('does not accept caller-chosen sender or headers', async () => {
      const call = await callTool(draftSave, client, {
        ...base,
        from: 'ceo@example.org',
        headers: { 'X-Evil': '1' },
        reply_to: 'evil@example.org',
        'message-id': '<x@evil.example>',
      });
      expect(call.isError).toBe(false);
      const { stored, parsed } = await lastDraft();
      const raw = stored.raw.toString();
      expect(parsed.from?.value[0]?.address).toBe(FAKE_USER);
      expect(raw).not.toMatch(/ceo@example\.org|X-Evil|evil@example\.org|evil\.example/);
    });
  });

  describe('without a Drafts folder', () => {
    it('fails with failed_precondition naming the setting and stores nothing', async () => {
      fake.store.deleteFolder('Drafts');
      const before = snapshot();
      const err = await failTool(draftSave, client, { body: 'x', to: ['a@example.com'] });
      expect(err.code).toBe('failed_precondition');
      expect(err.message).toMatch(/administrator/i);
      expect(err.message).toContain('Drafts folder');
      expect(snapshot()).toEqual(before);
      expect(fake.stats.imapCommands).not.toContain('APPEND');
      expectNothingSent();
    });

    it('fails when the configured Drafts folder does not exist', async () => {
      await client.close();
      client = createFakeClient(fake, { config: { draftsFolder: 'No Such Drafts' } });
      const err = await failTool(draftSave, client, { body: 'x' });
      expect(err.code).toBe('failed_precondition');
      expect(err.message).toContain('No Such Drafts');
      expect(draftsCount()).toBe(0);
    });

    it('stores into the configured Drafts folder', async () => {
      await client.close();
      fake.store.createFolder('Entwürfe');
      client = createFakeClient(fake, { config: { draftsFolder: 'Entwürfe' } });
      const data = await okTool(draftSave, client, { body: 'x' });
      expect(data.folder).toBe('Entwürfe');
      expect(fake.store.messages('Entwürfe')).toHaveLength(1);
      expect(draftsCount()).toBe(0);
    });
  });

  describe('with an SMTP server missing or a recipient allow-list', () => {
    it('does not apply the allow-list to a draft', async () => {
      await client.close();
      client = createFakeClient(fake, { config: { allowedRecipients: 'example.com' } });
      const data = await okTool(draftSave, client, {
        to: ['stranger@example.org'],
        cc: ['other@example.net'],
        body: 'x',
      });
      expect(data.draft.to).toEqual(['stranger@example.org']);
      expect(draftsCount()).toBe(1);
      expectNothingSent();
    });

    it('does not apply the allow-list to the recipients of a reply draft', async () => {
      await client.close();
      client = createFakeClient(fake, { config: { allowedRecipients: 'example.test' } });
      const data = await okTool(draftSave, client, {
        body: 'x',
        in_reply_to: { folder: 'INBOX', uid: SEED.attachments.uid, reply_all: true },
      });
      expect(data.draft.to).toEqual(['Carol <carol@example.com>']);
      expectNothingSent();
    });

    it('works when sending is not configured at all', async () => {
      await client.close();
      await fake.close();
      await start({ smtp: false });
      const data = await okTool(draftSave, client, { body: 'x', to: ['a@example.com'] });
      expect(data.saved).toBe(true);
      expect(fake.stats.smtpConnections).toBe(0);
    });
  });

  it('reports an over-quota refusal of the server', async () => {
    fake.inject({
      protocol: 'imap',
      command: 'APPEND',
      respond: { status: 'NO', code: 'OVERQUOTA', text: 'Quota exceeded' },
    });
    const err = await failTool(draftSave, client, { body: 'x', to: ['a@example.com'] });
    expect(err.code).toBe('quota_exceeded');
    expect(draftsCount()).toBe(0);
    expectNothingSent();
  });

  it('does not leak the password', async () => {
    const data = await okTool(draftSave, client, { body: 'x' });
    expect(JSON.stringify(data)).not.toContain('fake-mail-password');
  });
});

describe('tool names', () => {
  it('match the permission contract', () => {
    const names: AnyEmailTool[] = [messageMark, messageMove, messageCopy, draftSave];
    expect(names.map((t) => t.name)).toEqual([
      'email_message_mark',
      'email_message_move',
      'email_message_copy',
      'email_draft_save',
    ]);
  });
});
