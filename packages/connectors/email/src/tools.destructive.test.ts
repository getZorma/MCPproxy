import { createTestToolContext } from '@zorma/connector-sdk/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { EmailClient } from './client.ts';
import { UNTRUSTED_NOTICE } from './content.ts';
import { RESULT_BUDGET } from './limits.ts';
import { callTool } from './testing/harness.ts';
import type { AnyEmailTool, ContextOverrides, Data, ToolCall } from './testing/harness.ts';
import { createFakeClient, FAKE_PASSWORD, FAKE_USER, SEED, startFakeMail } from './testing.ts';
import type { FakeClientOverrides, FakeMail, FakeMailOptions } from './testing.ts';
import { folderDelete, messageDelete } from './tools/destructive.ts';

const TOOLS: AnyEmailTool[] = [messageDelete, folderDelete];

let fake: FakeMail;
let client: EmailClient;

beforeEach(async () => {
  fake = await startFakeMail();
  client = createFakeClient(fake);
});

afterEach(async () => {
  vi.useRealTimers();
  await client.close();
  await fake.close();
});

const b64 = (s: string) => Buffer.from(s).toString('base64');
const SECRET_FORMS = [FAKE_PASSWORD, b64(FAKE_PASSWORD), b64(`\0${FAKE_USER}\0${FAKE_PASSWORD}`)];

/** Every result, preview and error of these tools is checked for the password. */
function expectNoSecret(value: unknown): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of SECRET_FORMS) expect(text).not.toContain(secret);
}

async function call(
  tool: AnyEmailTool,
  args: Record<string, unknown>,
  overrides: ContextOverrides = {},
  c: EmailClient = client,
): Promise<ToolCall> {
  const result = await callTool(tool, c, args, overrides);
  expectNoSecret(result.result);
  return result;
}

async function ok(
  tool: AnyEmailTool,
  args: Record<string, unknown>,
  overrides: ContextOverrides = {},
  c: EmailClient = client,
): Promise<Data> {
  const result = await call(tool, args, overrides, c);
  if (result.isError) throw new Error(`${tool.name} failed: ${JSON.stringify(result.data)}`);
  return result.data;
}

async function fail(
  tool: AnyEmailTool,
  args: Record<string, unknown>,
  overrides: ContextOverrides = {},
  c: EmailClient = client,
): Promise<Data> {
  const result = await call(tool, args, overrides, c);
  if (!result.isError) throw new Error(`${tool.name} succeeded: ${JSON.stringify(result.data)}`);
  return result.data;
}

async function preview(
  tool: AnyEmailTool,
  args: Record<string, unknown>,
  overrides: ContextOverrides = {},
  c: EmailClient = client,
): Promise<Data> {
  const data = await ok(tool, args, overrides, c);
  expect(data.confirmation_required).toBe(true);
  expect(typeof data.confirmation_token).toBe('string');
  return data;
}

async function confirmed(
  tool: AnyEmailTool,
  args: Record<string, unknown>,
  c: EmailClient = client,
): Promise<{ shown: Data; call: ToolCall; token: string }> {
  const shown = await preview(tool, args, {}, c);
  const token = shown.confirmation_token as string;
  return { shown, call: await call(tool, { ...args, confirmation_token: token }, {}, c), token };
}

async function direct(tool: AnyEmailTool, args: Record<string, unknown>): Promise<Data> {
  const result = await tool.handler(args as never, createTestToolContext(client));
  expectNoSecret(result);
  expect(result.isError).toBe(true);
  const first = result.content.find((c) => c.type === 'text');
  return first ? (JSON.parse(first.text) as Data) : {};
}

async function withFake<T>(
  options: FakeMailOptions,
  overrides: FakeClientOverrides,
  fn: (f: FakeMail, c: EmailClient) => Promise<T>,
): Promise<T> {
  const f = await startFakeMail(options);
  const c = createFakeClient(f, overrides);
  try {
    return await fn(f, c);
  } finally {
    await c.close();
    await f.close();
  }
}

function storeState(f: FakeMail = fake): string {
  return JSON.stringify(
    f.store
      .folders()
      .map((folder) => [
        folder.path,
        folder.uidValidity,
        folder.uidNext,
        folder.messages.map((m) => [m.uid, [...m.flags].sort(), m.size]),
      ]),
  );
}

const uidsIn = (folder: string, f: FakeMail = fake) => f.store.messages(folder).map((m) => m.uid);
const PROJECT_UIDS = [SEED.projectPlan.uid, SEED.projectBudget.uid];
const DELETE_ARGS = { folder: 'Projects', uids: PROJECT_UIDS };
const FOLDER_ARGS = { folder: 'Empty', expected_message_count: 0 };

// --- The confirmation contract ---------------------------------------------------------------

interface ContractCase {
  name: string;
  tool: AnyEmailTool;
  args: Record<string, unknown>;
  setup?: (f: FakeMail) => void;
  changes: Record<string, unknown>[];
  acted: () => void;
  other: { tool: AnyEmailTool; args: Record<string, unknown> };
}

const CONTRACT: ContractCase[] = [
  {
    name: 'email_message_delete',
    tool: messageDelete,
    args: DELETE_ARGS,
    changes: [
      { uids: [SEED.projectPlan.uid] },
      { uids: [...PROJECT_UIDS, SEED.projectReview.uid] },
      { uids: [...PROJECT_UIDS].reverse() },
      { folder: 'INBOX', uids: [1, 2] },
    ],
    acted: () => expect(uidsIn('Projects')).toEqual([SEED.projectReview.uid]),
    other: { tool: folderDelete, args: FOLDER_ARGS },
  },
  {
    name: 'email_folder_delete',
    tool: folderDelete,
    args: FOLDER_ARGS,
    setup: (f) => void f.store.createFolder('Empty2'),
    changes: [{ folder: 'Empty2' }, { folder: 'Projects/Alpha' }],
    acted: () => expect(fake.store.folder('Empty')).toBeUndefined(),
    other: { tool: messageDelete, args: DELETE_ARGS },
  },
];

describe.each(CONTRACT)('$name confirmation contract', (c) => {
  beforeEach(() => c.setup?.(fake));

  it('first call: a preview and a token, nothing changed', async () => {
    const before = storeState();
    const data = await preview(c.tool, c.args);
    expect(data.tool).toBe(c.tool.name);
    expect(data.preview.effect).toMatch(/permanently/);
    expect(storeState()).toBe(before);
  });

  it('second call with the token acts exactly once; the token cannot be reused', async () => {
    const { call: first, token } = await confirmed(c.tool, c.args);
    expect(first.isError, JSON.stringify(first.data)).toBe(false);
    c.acted();
    const after = storeState();
    // The target is gone, so the repeated call fails before the token is even checked.
    const again = await fail(c.tool, { ...c.args, confirmation_token: token });
    expect(['not_found', 'confirmation_invalid']).toContain(again.code);
    expect(storeState()).toBe(after);
  });

  it('refuses the token when any argument changed', async () => {
    for (const change of c.changes) {
      const shown = await preview(c.tool, c.args);
      const before = storeState();
      const err = await fail(c.tool, {
        ...c.args,
        ...change,
        confirmation_token: shown.confirmation_token,
      });
      expect(err, JSON.stringify(change)).toMatchObject({
        code: 'confirmation_invalid',
        details: { reason: 'mismatch' },
      });
      expect(storeState()).toBe(before);
    }
  });

  it('refuses the token of another principal or instance', async () => {
    const shown = await preview(c.tool, c.args);
    const before = storeState();
    for (const overrides of [
      { principal: { id: 'another-principal', label: 'x' } },
      { instance: { id: 'another-instance', slug: 'x' } },
    ]) {
      const err = await fail(
        c.tool,
        { ...c.args, confirmation_token: shown.confirmation_token },
        overrides,
      );
      expect(err.code).toBe('confirmation_invalid');
    }
    expect(storeState()).toBe(before);
  });

  it('refuses a token issued by another tool', async () => {
    const shown = await preview(c.tool, c.args);
    const before = storeState();
    const err = await fail(c.other.tool, {
      ...c.other.args,
      confirmation_token: shown.confirmation_token,
    });
    expect(err.code).toBe('confirmation_invalid');
    expect(storeState()).toBe(before);
  });

  it('refuses an expired token', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    vi.setSystemTime(now);
    const shown = await preview(c.tool, c.args);
    vi.setSystemTime(now + 121_000);
    const before = storeState();
    const err = await fail(c.tool, { ...c.args, confirmation_token: shown.confirmation_token });
    expect(err).toMatchObject({ code: 'confirmation_invalid', details: { reason: 'expired' } });
    expect(storeState()).toBe(before);
  });

  it('answers a garbage token with confirmation_invalid, never an exception', async () => {
    const before = storeState();
    for (const token of ['garbage', 'a.b.c', 'x'.repeat(200), '🙂', '...', 'AAAA.BBBB.CCCC']) {
      const err = await fail(c.tool, { ...c.args, confirmation_token: token });
      expect(err.code, token).toBe('confirmation_invalid');
    }
    expect(storeState()).toBe(before);
  });
});

// --- email_message_delete ----------------------------------------------------------------------

describe('email_message_delete', () => {
  it('lists every message in the preview and deletes them permanently', async () => {
    const trashBefore = uidsIn('Trash');
    const { shown, call: done } = await confirmed(messageDelete, DELETE_ARGS);
    expect(Object.keys(shown)[0]).toBe('notice');
    expect(shown.notice).toBe(UNTRUSTED_NOTICE);
    const folder = fake.store.folder('Projects')!;
    expect(shown.preview).toMatchObject({
      action: 'Permanently delete 2 messages from Projects',
      folder: 'Projects',
      uid_validity: String(folder.uidValidity),
      count: 2,
      messages: [
        {
          uid: SEED.projectPlan.uid,
          date: '2025-02-10T10:00:00.000Z',
          from: 'Erin <erin@example.com>',
          subject: 'Alpha plan',
        },
        {
          uid: SEED.projectBudget.uid,
          date: '2025-02-17T10:00:00.000Z',
          from: 'Erin <erin@example.com>',
          subject: 'Budget 2025',
        },
      ],
      effect:
        'The messages are removed permanently. They are NOT moved to Trash and cannot be restored through this server.',
    });
    expect(shown.preview.alternative).toMatch(/email_message_move/);
    expect(done.data).toEqual({
      deleted: 2,
      folder: 'Projects',
      uid_validity: String(folder.uidValidity),
    });
    expect(uidsIn('Projects')).toEqual([SEED.projectReview.uid]);
    expect(uidsIn('Trash')).toEqual(trashBefore);
  });

  it('refuses when any UID is missing and deletes nothing', async () => {
    const before = storeState();
    const err = await fail(messageDelete, { folder: 'Projects', uids: [1, 98, 99] });
    expect(err).toMatchObject({
      code: 'not_found',
      details: { folder: 'Projects', missing: [98, 99] },
    });
    expect(storeState()).toBe(before);
  });

  it('checks uid_validity before anything else', async () => {
    const err = await fail(messageDelete, { ...DELETE_ARGS, uid_validity: '1' });
    expect(err.code).toBe('conflict');
    const right = String(fake.store.folder('Projects')!.uidValidity);
    const shown = await preview(messageDelete, { ...DELETE_ARGS, uid_validity: right });
    expect(shown.preview.count).toBe(2);
  });

  it('invalidates the token when a message changed between preview and confirmation', async () => {
    const shown = await preview(messageDelete, DELETE_ARGS);
    const msg = fake.store.messages('Projects')[0]!;
    msg.raw = Buffer.concat([msg.raw, Buffer.from('changed\r\n')]);
    msg.size = msg.raw.length;
    const before = storeState();
    const err = await fail(messageDelete, {
      ...DELETE_ARGS,
      confirmation_token: shown.confirmation_token,
    });
    expect(err).toMatchObject({ code: 'confirmation_invalid', details: { reason: 'mismatch' } });
    expect(storeState()).toBe(before);
  });

  it('lists 50 messages with long subjects and senders within the result budget', async () => {
    await withFake({ seed: false }, {}, async (f, c) => {
      f.store.createFolder('Bulk');
      for (let i = 0; i < 50; i++) {
        await f.store.addSeed('Bulk', {
          from: `"${'Q"uote'.repeat(15)} ${i}" <${'s'.repeat(60)}@${'d'.repeat(60)}.example.com>`,
          subject: `${i} ${'"\\'.repeat(140)}`,
          text: 'x',
          messageId: `<bulk-${i}@example.com>`,
        });
      }
      const uids = f.store.messages('Bulk').map((m) => m.uid);
      const shown = await preview(messageDelete, { folder: 'Bulk', uids }, {}, c);
      const text = JSON.stringify(shown, null, 2);
      expect(text.length).toBeLessThanOrEqual(RESULT_BUDGET);
      expect(text).not.toContain('"truncated"');
      expect(shown.preview.messages).toHaveLength(50);
      expect(shown.preview.messages.map((m: Data) => m.uid)).toEqual(uids);
      shown.preview.messages.forEach((m: Data, i: number) => {
        expect(m.subject.startsWith(`${i} `)).toBe(true);
        expect(m.from.length).toBeGreaterThan(0);
      });
      expect(() => messageDelete.input.parse({ folder: 'Bulk', uids: [...uids, 999] })).toThrow();
    });
  });

  it('without UIDPLUS: deletes when no other message is flagged \\Deleted', async () => {
    await withFake({ imapCapabilities: { uidplus: false } }, {}, async (f, c) => {
      const { call: done } = await confirmed(messageDelete, DELETE_ARGS, c);
      expect(done.data.deleted).toBe(2);
      expect(uidsIn('Projects', f)).toEqual([SEED.projectReview.uid]);
    });
  });

  it('without UIDPLUS: refuses when other messages are flagged \\Deleted, in preview and at execution', async () => {
    await withFake({ imapCapabilities: { uidplus: false } }, {}, async (f, c) => {
      const other = f.store.messages('Projects').find((m) => m.uid === SEED.projectReview.uid)!;

      other.flags.add('\\Deleted');
      const early = await fail(messageDelete, DELETE_ARGS, {}, c);
      expect(early).toMatchObject({ code: 'failed_precondition', details: { other_deleted: 1 } });
      other.flags.delete('\\Deleted');

      const shown = await preview(messageDelete, DELETE_ARGS, {}, c);
      other.flags.add('\\Deleted');
      const before = storeState(f);
      const late = await fail(
        messageDelete,
        { ...DELETE_ARGS, confirmation_token: shown.confirmation_token },
        {},
        c,
      );
      expect(late.code).toBe('failed_precondition');
      expect(storeState(f)).toBe(before);
      expect(uidsIn('Projects', f)).toEqual([
        SEED.projectPlan.uid,
        SEED.projectBudget.uid,
        SEED.projectReview.uid,
      ]);
    });
  });

  it('validates arguments, also when the schema is bypassed', async () => {
    for (const args of [
      { folder: 'Projects', uids: [] },
      { folder: 'Projects', uids: [1, 1] },
      { folder: 'Projects', uids: [0] },
      { folder: 'Projects', uids: Array.from({ length: 51 }, (_, i) => i + 1) },
      { folder: 'Projects\r\nA1 EXPUNGE', uids: [1] },
      { folder: 'Projects', uids: [1], uid_validity: 'abc' },
      { folder: 'Projects', uids: '1:*' },
    ]) {
      expect((await direct(messageDelete, args)).code, JSON.stringify(args)).toBe(
        'invalid_argument',
      );
    }
    expect(uidsIn('Projects')).toHaveLength(3);
  });
});

// --- email_folder_delete -----------------------------------------------------------------------

describe('email_folder_delete', () => {
  it('deletes a folder with its messages after the count matched', async () => {
    fake.store.createFolder('Old');
    await fake.store.addSeed('Old', { subject: 'a', text: 'a', messageId: '<old-1@example.com>' });
    await fake.store.addSeed(
      'Old',
      { subject: 'b', text: 'b', messageId: '<old-2@example.com>' },
      { flags: ['\\Seen'] },
    );
    const wrong = await fail(folderDelete, { folder: 'Old', expected_message_count: 1 });
    expect(wrong).toMatchObject({
      code: 'invalid_argument',
      details: { fields: { expected_message_count: expect.stringContaining('2') } },
    });
    expect(wrong.message).toMatch(/contains 2 messages/);
    const { shown, call: done } = await confirmed(folderDelete, {
      folder: 'Old',
      expected_message_count: 2,
    });
    expect(shown).not.toHaveProperty('notice');
    expect(shown.preview).toEqual({
      action: 'Permanently delete the folder Old',
      folder: 'Old',
      messages: 2,
      unseen: 1,
      effect:
        'The folder and all 2 messages in it are removed permanently. Nothing is moved to Trash and it cannot be restored through this server.',
    });
    expect(done.data).toEqual({ deleted: true, folder: 'Old', messages_deleted: 2 });
    expect(fake.store.folder('Old')).toBeUndefined();
  });

  it('invalidates the token when a message arrives between preview and confirmation', async () => {
    const shown = await preview(folderDelete, FOLDER_ARGS);
    await fake.store.addSeed('Empty', {
      subject: 'new',
      text: 'new',
      messageId: '<new@example.com>',
    });
    // The count no longer matches; with the new count the token no longer matches either.
    const stale = await fail(folderDelete, {
      ...FOLDER_ARGS,
      confirmation_token: shown.confirmation_token,
    });
    expect(stale.code).toBe('invalid_argument');
    const err = await fail(folderDelete, {
      folder: 'Empty',
      expected_message_count: 1,
      confirmation_token: shown.confirmation_token,
    });
    expect(err.code).toBe('confirmation_invalid');
    expect(fake.store.folder('Empty')).toBeDefined();
  });

  it('invalidates the token when the folder changed but the count did not', async () => {
    fake.store.createFolder('Busy');
    await fake.store.addSeed('Busy', {
      subject: 'a',
      text: 'a',
      messageId: '<busy-1@example.com>',
    });
    const args = { folder: 'Busy', expected_message_count: 1 };
    const shown = await preview(folderDelete, args);
    // One message replaced by another: same count, new uid_next.
    fake.store.messages('Busy').splice(0, 1);
    await fake.store.addSeed('Busy', {
      subject: 'b',
      text: 'b',
      messageId: '<busy-2@example.com>',
    });
    const err = await fail(folderDelete, { ...args, confirmation_token: shown.confirmation_token });
    expect(err).toMatchObject({ code: 'confirmation_invalid', details: { reason: 'mismatch' } });
    expect(fake.store.folder('Busy')).toBeDefined();
  });

  it('refuses INBOX in any spelling and every special folder', async () => {
    fake.store.createFolder('All Mail', { specialUse: '\\All' });
    for (const folder of [
      'INBOX',
      'inbox',
      'Inbox',
      'Sent',
      'Drafts',
      'Trash',
      'Junk',
      'Archive',
      'All Mail',
    ]) {
      const err = await fail(folderDelete, { folder, expected_message_count: 0 });
      expect(err.code, folder).toBe('failed_precondition');
    }
    expect(fake.store.folders().map((f) => f.path)).toContain('Sent');
  });

  it('refuses well-known special folders without SPECIAL-USE and the configured ones', async () => {
    await withFake({ imapCapabilities: { specialUse: false } }, {}, async (f, c) => {
      for (const folder of ['Sent', 'Trash', 'Junk', 'Drafts', 'Archive']) {
        const err = await fail(folderDelete, { folder, expected_message_count: 0 }, {}, c);
        expect(err.code, folder).toBe('failed_precondition');
      }
      expect(f.store.folder('Sent')).toBeDefined();
    });
    await withFake(
      {},
      { config: { sentFolder: 'Projects/Alpha', draftsFolder: 'Empty' } },
      async (f, c) => {
        for (const folder of ['Projects/Alpha', 'Empty']) {
          const err = await fail(folderDelete, { folder, expected_message_count: 0 }, {}, c);
          expect(err.code, folder).toBe('failed_precondition');
        }
        expect(f.store.folder('Empty')).toBeDefined();
      },
    );
  });

  it('refuses a folder with subfolders and names them', async () => {
    const err = await fail(folderDelete, { folder: 'Projects', expected_message_count: 3 });
    expect(err).toMatchObject({
      code: 'failed_precondition',
      details: { folder: 'Projects', children: ['Projects/Alpha'] },
    });
    expect(err.message).toMatch(/delete the subfolders first/);
    expect(fake.store.folder('Projects')).toBeDefined();
  });

  it('fails with not_found for an unknown folder and validates arguments', async () => {
    expect((await fail(folderDelete, { folder: 'Nope', expected_message_count: 0 })).code).toBe(
      'not_found',
    );
    for (const args of [
      { folder: 'Empty', expected_message_count: -1 },
      { folder: 'Empty', expected_message_count: 0.5 },
      { folder: 'Empty', expected_message_count: '0' },
      { folder: 'Empty' },
      { folder: '', expected_message_count: 0 },
      { folder: 'Empty\r\nA1 DELETE INBOX', expected_message_count: 0 },
    ]) {
      expect((await direct(folderDelete, args)).code, JSON.stringify(args)).toBe(
        'invalid_argument',
      );
    }
    expect(fake.store.folder('Empty')).toBeDefined();
  });
});

describe('tool definitions', () => {
  it.each(TOOLS)('$name is destructive and documents every argument', (tool) => {
    expect(tool.risk).toBe('destructive');
    expect(tool.description.length).toBeGreaterThan(120);
    const schema = z.toJSONSchema(tool.input, { io: 'input' }) as {
      properties?: Record<string, { description?: string }>;
    };
    expect(Object.keys(schema.properties ?? {})).toContain('confirmation_token');
    for (const [prop, def] of Object.entries(schema.properties ?? {})) {
      expect(def.description, `${tool.name}.${prop}`).toBeTruthy();
    }
  });
});
