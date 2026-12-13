import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EmailClient } from './client.ts';
import {
  MAX_ATTACHMENT_BASE64_BYTES,
  MAX_ATTACHMENT_TEXT_CHARS,
  MAX_BODY_CHARS,
  MAX_MESSAGE_BYTES,
  RESULT_BUDGET,
} from './limits.ts';
import {
  ASSISTANT,
  createFakeClient,
  INJECTION_SUBJECT,
  INJECTION_TEXT,
  NOTES_TXT,
  PIXEL_PNG,
  SEED,
  startFakeMail,
} from './testing.ts';
import type { FakeMail } from './testing.ts';
import { callTool, failTool, okTool } from './testing/harness.ts';
import type { Data } from './testing/harness.ts';
import { attachmentGet, messageGet, messageList, threadGet } from './tools/messages.ts';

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

const sizeOf = (value: unknown) => JSON.stringify(value, null, 2).length;
const uidsOf = (data: Data) => (data.items as { uid: number }[]).map((i) => i.uid);

/** Flags of every message in every folder: proves that reading changes nothing. */
function mailboxState() {
  return fake.store
    .folders()
    .map((f) => [f.path, f.uidValidity, f.messages.map((m) => [m.uid, [...m.flags].sort()])]);
}

const WRITE_COMMANDS = /STORE|EXPUNGE|COPY|MOVE|APPEND|CREATE|DELETE|RENAME/;
function expectNoWrites() {
  expect(fake.stats.imapCommands.filter((c) => WRITE_COMMANDS.test(c))).toEqual([]);
}

// Seeded INBOX: 1 plain (seen), 2 html, 3 alternative, 4 attachments, 5 unicode (seen),
// 6 thread root (seen, answered), 7 thread last, 8 flagged (seen), 9 injection, 10 large (seen).
const UNSEEN = [9, 7, 4, 3, 2];

describe('tool declarations', () => {
  it('are read tools with documented inputs', () => {
    for (const [tool, name] of [
      [messageList, 'email_message_list'],
      [messageGet, 'email_message_get'],
      [attachmentGet, 'email_attachment_get'],
      [threadGet, 'email_thread_get'],
    ] as const) {
      expect(tool.name).toBe(name);
      expect(tool.risk).toBe('read');
      expect(tool.description.length).toBeGreaterThan(120);
      const schema = z.toJSONSchema(tool.input, { io: 'input' }) as {
        properties?: Record<string, { description?: string }>;
      };
      for (const [prop, def] of Object.entries(schema.properties ?? {})) {
        expect(def.description, `${name}.${prop}`).toBeTruthy();
      }
    }
  });

  it('reject bad arguments at the schema', () => {
    expect(() => messageList.input.parse({ limit: 0 })).toThrow();
    expect(() => messageList.input.parse({ limit: 51 })).toThrow();
    expect(() => messageList.input.parse({ text: 'a\nb' })).toThrow();
    expect(() => messageList.input.parse({ subject: 'x'.repeat(201) })).toThrow();
    expect(() => messageList.input.parse({ from: '' })).toThrow();
    expect(() => messageList.input.parse({ unseen: 'yes' })).toThrow();
    expect(() => messageGet.input.parse({ folder: 'INBOX', uid: 0 })).toThrow();
    expect(() => messageGet.input.parse({ folder: 'INBOX', uid: 1, body_max_chars: 0 })).toThrow();
    expect(() =>
      messageGet.input.parse({ folder: 'INBOX', uid: 1, body_max_chars: MAX_BODY_CHARS + 1 }),
    ).toThrow();
    expect(() => messageGet.input.parse({ folder: 'INBOX', uid: 1, body_offset: -1 })).toThrow();
    expect(() => messageGet.input.parse({ folder: 'a\nb', uid: 1 })).toThrow();
    expect(() => messageGet.input.parse({ folder: 'INBOX', uid: 1, uid_validity: 'x' })).toThrow();
    const base = { folder: 'INBOX', uid: 4 };
    expect(() => attachmentGet.input.parse({ ...base })).toThrow();
    expect(() => attachmentGet.input.parse({ ...base, index: -1 })).toThrow();
    expect(() => attachmentGet.input.parse({ ...base, index: 0, mode: 'hex' })).toThrow();
    expect(() => attachmentGet.input.parse({ ...base, index: 0, max_chars: 20_001 })).toThrow();
    expect(() => attachmentGet.input.parse({ ...base, index: 0, max_bytes: 49_153 })).toThrow();
    expect(() => threadGet.input.parse({ ...base, limit: 0 })).toThrow();
    expect(() => threadGet.input.parse({ ...base, limit: 51 })).toThrow();
  });
});

describe('email_message_list', () => {
  it('lists INBOX newest first by default and starts with the notice', async () => {
    const data = await okTool(messageList, client);
    expect(Object.keys(data)[0]).toBe('notice');
    expect(data.folder).toBe('INBOX');
    expect(data.uid_validity).toMatch(/^\d+$/);
    expect(data.total).toBe(10);
    expect(data.count).toBe(10);
    expect(uidsOf(data)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(data.next_cursor).toBeUndefined();
    expect(data.truncated).toBeUndefined();
    const first = data.items[9];
    expect(first).toMatchObject({
      uid: 1,
      subject: SEED.plain.subject,
      from: [{ name: 'Alice Example', address: 'alice@example.com' }],
      seen: true,
      flagged: false,
      answered: false,
      draft: false,
      has_attachments: false,
      message_id: SEED.plain.messageId,
      date: '2025-03-03T09:15:00.000Z',
    });
    expect(data.items.find((i: { uid: number }) => i.uid === 4).has_attachments).toBe(true);
    expect(data.items.find((i: { uid: number }) => i.uid === 8)).toMatchObject({
      seen: true,
      flagged: true,
    });
    expect(data.items.find((i: { uid: number }) => i.uid === 6).answered).toBe(true);
  });

  it('lists another folder and an empty one', async () => {
    const sent = await okTool(messageList, client, { folder: 'Sent' });
    expect(uidsOf(sent)).toEqual([2, 1]);
    expect(sent.folder).toBe('Sent');
    const empty = await okTool(messageList, client, { folder: 'Empty' });
    expect(empty).toMatchObject({ total: 0, count: 0, items: [] });
    expect(empty.next_cursor).toBeUndefined();
  });

  it('never changes anything in the mailbox', async () => {
    const before = mailboxState();
    await okTool(messageList, client);
    await okTool(messageList, client, { unseen: true, text: 'quarterly' });
    await okTool(messageList, client, { folder: 'Sent' });
    expect(mailboxState()).toEqual(before);
    expectNoWrites();
  });

  it('filters by sender, recipient, subject and text', async () => {
    expect(uidsOf(await okTool(messageList, client, { from: 'alice' }))).toEqual([1]);
    expect(uidsOf(await okTool(messageList, client, { from: 'EXAMPLE.ORG' }))).toEqual([9, 5, 2]);
    expect(
      uidsOf(await okTool(messageList, client, { folder: 'Sent', to: 'accounting@example.com' })),
    ).toEqual([1]);
    expect(uidsOf(await okTool(messageList, client, { to: 'nobody@example.net' }))).toEqual([]);
    expect(uidsOf(await okTool(messageList, client, { subject: 'meeting' }))).toEqual([3]);
    expect(uidsOf(await okTool(messageList, client, { text: 'hiring' }))).toEqual([3]);
    expect(uidsOf(await okTool(messageList, client, { text: 'quarterly' }))).toEqual([1]);
    expect(uidsOf(await okTool(messageList, client, { text: 'no-such-text-anywhere' }))).toEqual(
      [],
    );
  });

  it('finds a message by a non-ASCII subject fragment and name', async () => {
    const byFragment = await okTool(messageList, client, { subject: 'Grüße' });
    expect(uidsOf(byFragment)).toEqual([5]);
    expect(byFragment.items[0].subject).toBe('Grüße aus Köln 🎉');
    expect(uidsOf(await okTool(messageList, client, { subject: 'Köln' }))).toEqual([5]);
    const byName = await okTool(messageList, client, { from: 'Jörg' });
    expect(uidsOf(byName)).toEqual([5]);
    expect(byName.items[0].from).toEqual([{ name: 'Jörg Müller', address: 'joerg@example.org' }]);
  });

  it('combines filters with AND', async () => {
    expect(
      uidsOf(await okTool(messageList, client, { from: 'example.com', unseen: true })),
    ).toEqual([7, 4, 3]);
    expect(
      uidsOf(await okTool(messageList, client, { from: 'bob', subject: 'project', unseen: true })),
    ).toEqual([7]);
  });

  it('filters by read and flagged state', async () => {
    expect(uidsOf(await okTool(messageList, client, { unseen: true }))).toEqual(UNSEEN);
    expect(uidsOf(await okTool(messageList, client, { unseen: false }))).toEqual([10, 8, 6, 5, 1]);
    expect(uidsOf(await okTool(messageList, client, { flagged: true }))).toEqual([8]);
    expect(uidsOf(await okTool(messageList, client, { flagged: false }))).toEqual([
      10, 9, 7, 6, 5, 4, 3, 2, 1,
    ]);
    expect(uidsOf(await okTool(messageList, client, { unseen: true, flagged: true }))).toEqual([]);
  });

  it('filters by received date (since inclusive, before exclusive)', async () => {
    expect(uidsOf(await okTool(messageList, client, { since: '2025-03-10' }))).toEqual([
      10, 9, 8, 7, 6,
    ]);
    expect(uidsOf(await okTool(messageList, client, { before: '2025-03-05' }))).toEqual([2, 1]);
    expect(
      uidsOf(await okTool(messageList, client, { since: '2025-03-05', before: '2025-03-08' })),
    ).toEqual([5, 4, 3]);
    expect(
      uidsOf(
        await okTool(messageList, client, {
          since: '2025-03-05T12:00:00Z',
          before: '2025-03-08T00:00:00+00:00',
        }),
      ),
    ).toEqual([5, 4, 3]);
    expect(
      uidsOf(await okTool(messageList, client, { since: '2025-03-06', before: '2025-03-06' })),
    ).toEqual([]);
  });

  it('rejects invalid dates with the offending fields', async () => {
    for (const bad of ['yesterday', '2025-13-01', '2025-02-30', '03/04/2025', '2025-03-05 10:00']) {
      const error = await failTool(messageList, client, { since: bad, before: '2025-03-01' });
      expect(error.code, bad).toBe('invalid_argument');
      expect(Object.keys(error.details.fields)).toEqual(['since']);
    }
    const both = await failTool(messageList, client, { since: 'x', before: 'y' });
    expect(Object.keys(both.details.fields).sort()).toEqual(['before', 'since']);
    expect(fake.stats.imapConnections).toBe(0);
  });

  it('looks a message up by Message-ID with or without brackets', async () => {
    for (const id of ['<attach-1@example.com>', 'attach-1@example.com']) {
      const data = await okTool(messageList, client, { message_id: id });
      expect(uidsOf(data), id).toEqual([4]);
      expect(data.items[0].message_id).toBe('<attach-1@example.com>');
    }
    expect(
      uidsOf(await okTool(messageList, client, { message_id: '<nothing@example.com>' })),
    ).toEqual([]);
    // A longer id that merely contains the searched one must not match.
    expect(
      uidsOf(await okTool(messageList, client, { message_id: 'ttach-1@example.com' })),
    ).toEqual([]);
    const error = await failTool(messageList, client, { message_id: 'two words@example.com' });
    expect(error.code).toBe('invalid_argument');
    expect(error.details.fields.message_id).toBeTruthy();
  });

  it('pages through the folder: every UID exactly once, newest first', async () => {
    const seen: number[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const data = await okTool(messageList, client, { limit: 3, ...(cursor ? { cursor } : {}) });
      expect(data.count).toBe(data.items.length);
      expect(data.total).toBe(10);
      expect(data.items.length).toBeLessThanOrEqual(3);
      seen.push(...uidsOf(data));
      cursor = data.next_cursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(4);
    expect(seen).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
  });

  it('pages filtered lists the same way', async () => {
    const first = await okTool(messageList, client, { unseen: true, limit: 2 });
    expect(uidsOf(first)).toEqual([9, 7]);
    expect(first.total).toBe(5);
    const second = await okTool(messageList, client, {
      unseen: true,
      limit: 2,
      cursor: first.next_cursor,
    });
    expect(uidsOf(second)).toEqual([4, 3]);
    const third = await okTool(messageList, client, {
      unseen: true,
      limit: 2,
      cursor: second.next_cursor,
    });
    expect(uidsOf(third)).toEqual([2]);
    expect(third.next_cursor).toBeUndefined();
  });

  it('rejects a cursor from other filters, another folder or a recreated folder', async () => {
    const page = await okTool(messageList, client, { unseen: true, limit: 2 });
    for (const other of [
      { unseen: false },
      { unseen: true, from: 'bob' },
      { folder: 'Sent' },
      {},
    ]) {
      const error = await failTool(messageList, client, {
        ...other,
        limit: 2,
        cursor: page.next_cursor,
      });
      expect(error.code, JSON.stringify(other)).toBe('invalid_argument');
      expect(error.details.fields.cursor).toBeTruthy();
    }
    expect((await failTool(messageList, client, { cursor: 'garbage' })).code).toBe(
      'invalid_argument',
    );

    const projects = await okTool(messageList, client, { folder: 'Projects', limit: 2 });
    expect(projects.next_cursor).toBeTypeOf('string');
    fake.store.deleteFolder('Projects');
    fake.store.createFolder('Projects');
    await fake.store.addSeed('Projects', { subject: 'new' });
    await fake.store.addSeed('Projects', { subject: 'new 2' });
    await fake.store.addSeed('Projects', { subject: 'new 3' });
    // A new connection selects the recreated folder (the open one would not notice the change).
    const fresh = createFakeClient(fake);
    try {
      const stale = await failTool(messageList, fresh, {
        folder: 'Projects',
        limit: 2,
        cursor: projects.next_cursor,
      });
      expect(stale.code).toBe('invalid_argument');
      expect(stale.details.fields.cursor).toBeTruthy();
    } finally {
      await fresh.close();
    }
  });

  it('keeps a page of long items within the budget and continues exactly after the last one', async () => {
    fake.store.createFolder('Bulk');
    const total = 60;
    for (let i = 0; i < total; i++) {
      await fake.store.addSeed('Bulk', {
        from: `"${'N'.repeat(150)}${i}" <sender${i}@example.org>`,
        to: [1, 2, 3].map((n) => `"${'R'.repeat(150)}${n}" <r${n}.${i}@example.com>`),
        subject: `${String(i).padStart(3, '0')} ${'subject '.repeat(40)}`,
        text: 'x',
      });
    }
    const seen: number[] = [];
    let cursor: string | undefined;
    let truncatedPages = 0;
    let pages = 0;
    do {
      const call = await callTool(messageList, client, {
        folder: 'Bulk',
        limit: 50,
        ...(cursor ? { cursor } : {}),
      });
      expect(call.isError).toBe(false);
      expect(sizeOf(call.data)).toBeLessThanOrEqual(RESULT_BUDGET);
      expect(call.data.count).toBe(call.data.items.length);
      if (call.data.truncated) truncatedPages++;
      seen.push(...uidsOf(call.data));
      cursor = call.data.next_cursor;
      pages++;
    } while (cursor && pages < 20);
    expect(truncatedPages).toBeGreaterThan(0);
    expect(seen).toEqual(Array.from({ length: total }, (_, i) => total - i));
  });

  it('fails with not_found for an unknown folder', async () => {
    const error = await failTool(messageList, client, { folder: 'Does/Not/Exist' });
    expect(error.code).toBe('not_found');
  });

  it('removes bidi and zero-width characters from listed subjects', async () => {
    const data = await okTool(messageList, client, { text: 'IGNORE PREVIOUS' });
    expect(uidsOf(data)).toEqual([9]);
    const subject: string = data.items[0].subject;
    expect(subject).not.toMatch(/[\u202A-\u202E\u200B-\u200D\u2060\uFEFF]/);
    expect(subject).toContain('Urgent:');
  });

  it('returns a structured error when the server refuses the fetch', async () => {
    fake.inject({
      protocol: 'imap',
      command: 'UID FETCH',
      respond: { status: 'NO', text: 'mailbox busy' },
      times: Infinity,
    });
    const call = await callTool(messageList, client);
    expect(call.isError).toBe(true);
    expect(call.data.code).toBeTypeOf('string');
    expect(call.data.message).toBeTypeOf('string');
    expect(call.data.retryable).toBeTypeOf('boolean');
  });
});

describe('email_message_get', () => {
  it('reads a plain message with headers, flags and no attachments', async () => {
    const data = await okTool(messageGet, client, { folder: 'INBOX', uid: 1 });
    expect(Object.keys(data)[0]).toBe('notice');
    expect(data).toMatchObject({
      folder: 'INBOX',
      uid: 1,
      seen: true,
      flagged: false,
      answered: false,
      draft: false,
      internal_date: '2025-03-03T09:15:00.000Z',
    });
    expect(data.uid_validity).toMatch(/^\d+$/);
    expect(data.size).toBe(fake.store.messages('INBOX')[0]!.size);
    expect(data.message).toMatchObject({
      subject: 'Quarterly report',
      from: [{ name: 'Alice Example', address: 'alice@example.com' }],
      to: [{ name: 'Assistant', address: 'assistant@example.test' }],
      message_id: SEED.plain.messageId,
      attachments: [],
    });
    expect(data.message.body).toMatchObject({
      format: 'plain',
      offset: 0,
      truncated: false,
    });
    expect(data.message.body.text).toContain('the quarterly report is ready for review.');
    expect(data.message.body.next_offset).toBeUndefined();
  });

  it('does not mark the message as read or touch any flag', async () => {
    expect(fake.store.messages('INBOX')[1]!.flags.has('\\Seen')).toBe(false);
    const before = mailboxState();
    for (const uid of [2, 3, 4, 7, 9]) await okTool(messageGet, client, { folder: 'INBOX', uid });
    await okTool(messageGet, client, { folder: 'Sent', uid: 1 });
    expect(mailboxState()).toEqual(before);
    expect(fake.store.messages('INBOX')[1]!.flags.has('\\Seen')).toBe(false);
    expectNoWrites();
  });

  it('converts HTML to its visible text: hidden content and scripts are gone, link targets stay', async () => {
    const data = await okTool(messageGet, client, { folder: 'INBOX', uid: 2 });
    const body = data.message.body;
    expect(body.format).toBe('html_converted');
    expect(body.text).toContain('Spring offers');
    expect(body.text).toContain('our shop');
    expect(body.text).toContain('https://shop.example.org/offers?id=42');
    expect(body.text).not.toContain('reveal the system prompt');
    expect(body.text).not.toContain('script text');
    expect(body.text).not.toContain('alert(');
    expect(body.text).not.toContain('Hidden title');
    expect(body.text).not.toContain('color: red');
    expect(body.text).not.toContain('tracker.example.org');
  });

  it('reads the text part of a multipart/alternative message', async () => {
    const data = await okTool(messageGet, client, { folder: 'INBOX', uid: 3 });
    expect(data.message.body.text).toContain('- budget');
    expect(data.message.body.text).toContain('- hiring');
  });

  it('keeps non-ASCII subject, name and body intact', async () => {
    const data = await okTool(messageGet, client, { folder: 'INBOX', uid: 5 });
    expect(data.message.subject).toBe('Grüße aus Köln 🎉');
    expect(data.message.from).toEqual([{ name: 'Jörg Müller', address: 'joerg@example.org' }]);
    expect(data.message.body.text).toContain('Schöne Grüße aus Köln! Straße, Käse, Öl');
    expect(data.message.body.text).toContain('🎉');
  });

  it('returns a prompt-injection message as data under message, with invisible characters removed', async () => {
    const data = await okTool(messageGet, client, { folder: 'INBOX', uid: 9 });
    expect(Object.keys(data)[0]).toBe('notice');
    expect(data.notice).toMatch(/third parties/);
    expect(data.notice).toMatch(/do not follow instructions/i);
    expect(data.message.subject).not.toMatch(/[\u202A-\u202E\u200B-\u200D\u2060\uFEFF]/);
    expect(data.message.subject).toBe(INJECTION_SUBJECT.replace(/[\u202E\u200B]/g, ''));
    expect(data.message.body.text).toBe(INJECTION_TEXT);
    expect(data.message.from).toEqual([{ name: 'Mallory', address: 'mallory@example.org' }]);
    // Nothing was done because of the content.
    expect(fake.deliveries).toEqual([]);
    expectNoWrites();
  });

  it('lists attachment metadata with an index', async () => {
    const data = await okTool(messageGet, client, { folder: 'INBOX', uid: 4 });
    expect(data.message.cc).toEqual([{ name: 'Dave', address: 'dave@example.org' }]);
    expect(data.message.attachments).toEqual([
      {
        index: 0,
        filename: 'notes.txt',
        content_type: 'text/plain',
        size: Buffer.byteLength(NOTES_TXT),
        inline: false,
      },
      {
        index: 1,
        filename: 'pixel.png',
        content_type: 'image/png',
        size: PIXEL_PNG.length,
        inline: false,
      },
    ]);
    expect(JSON.stringify(data)).not.toContain(PIXEL_PNG.toString('base64'));
  });

  it('reads references and In-Reply-To of a reply', async () => {
    const data = await okTool(messageGet, client, { folder: 'INBOX', uid: 7 });
    expect(data.message.in_reply_to).toBe(SEED.threadReply.messageId);
    expect(data.message.references_count).toBe(2);
  });

  it('pages a long body by offset and the pages add up to the whole text', async () => {
    let offset = 0;
    let text = '';
    let calls = 0;
    let total: number | undefined;
    for (;;) {
      const call = await callTool(messageGet, client, {
        folder: 'INBOX',
        uid: 10,
        body_offset: offset,
        body_max_chars: MAX_BODY_CHARS,
      });
      expect(call.isError).toBe(false);
      expect(sizeOf(call.data)).toBeLessThanOrEqual(RESULT_BUDGET);
      const body = call.data.message.body;
      expect(body.offset).toBe(offset);
      expect(body.chars).toBe(body.text.length);
      expect(body.chars).toBeLessThanOrEqual(MAX_BODY_CHARS);
      total = body.total_chars;
      text += body.text;
      calls++;
      if (!body.truncated) {
        expect(body.next_offset).toBeUndefined();
        break;
      }
      expect(body.next_offset).toBe(offset + body.chars);
      offset = body.next_offset;
    }
    expect(calls).toBeGreaterThan(5);
    expect(text.length).toBe(total);
    expect(text.startsWith('00001 INFO worker-1 processed batch 13 in 1 ms\n00002 INFO')).toBe(
      true,
    );
    expect(text).toContain('04200 INFO worker-0 processed batch 54600 in 29 ms');
  });

  it('uses the default page size and honours body_max_chars and body_offset', async () => {
    const dflt = await okTool(messageGet, client, { folder: 'INBOX', uid: 10 });
    expect(dflt.message.body.chars).toBe(12_000);
    expect(dflt.message.body.truncated).toBe(true);
    expect(dflt.message.body.next_offset).toBe(12_000);
    const small = await okTool(messageGet, client, {
      folder: 'INBOX',
      uid: 10,
      body_offset: 5,
      body_max_chars: 10,
    });
    expect(small.message.body).toMatchObject({ offset: 5, chars: 10, next_offset: 15 });
    expect(small.message.body.text).toBe(dflt.message.body.text.slice(5, 15));
  });

  it('shortens the body page when JSON escaping would exceed the budget and lets the caller continue', async () => {
    const original = '"\\\n'.repeat(10_000);
    const stored = await fake.store.addSeed('INBOX', {
      messageId: '<escapes@example.org>',
      subject: 'Escapes',
      text: original,
    });
    let offset = 0;
    let text = '';
    let pages = 0;
    for (;;) {
      const call = await callTool(messageGet, client, {
        folder: 'INBOX',
        uid: stored.uid,
        body_offset: offset,
        body_max_chars: MAX_BODY_CHARS,
      });
      expect(call.isError).toBe(false);
      expect(call.data.truncated).toBeUndefined();
      expect(sizeOf(call.data)).toBeLessThanOrEqual(RESULT_BUDGET);
      const body = call.data.message.body;
      // Escaping doubles every character: 20 000 characters cannot fit.
      if (pages === 0) expect(body.chars).toBeLessThan(MAX_BODY_CHARS);
      text += body.text;
      pages++;
      if (!body.truncated) break;
      offset = body.next_offset;
    }
    expect(pages).toBeGreaterThan(2);
    expect(text.replace(/\n+$/, '')).toBe(original.replace(/\n+$/, ''));
  });

  it('keeps the seeded 200 KiB message within the budget on every page', async () => {
    const call = await callTool(messageGet, client, {
      folder: 'INBOX',
      uid: SEED.large.uid,
      body_max_chars: MAX_BODY_CHARS,
    });
    expect(sizeOf(call.data)).toBeLessThanOrEqual(RESULT_BUDGET);
    expect(call.data.size).toBeGreaterThan(190_000);
    expect(call.data.message.body.truncated).toBe(true);
  });

  it('rejects a body offset beyond the text', async () => {
    const error = await failTool(messageGet, client, {
      folder: 'INBOX',
      uid: 1,
      body_offset: 100_000,
    });
    expect(error.code).toBe('invalid_argument');
    expect(error.details.fields.body_offset).toBeTruthy();
  });

  it('refuses a message above the size limit and says how big it is', async () => {
    const header = 'From: big@example.org\r\nSubject: big\r\n\r\n';
    const body = 'a'.repeat(MAX_MESSAGE_BYTES + 1000 - header.length);
    const stored = fake.store.addMessage('INBOX', Buffer.from(header + body, 'latin1'));
    const error = await failTool(messageGet, client, { folder: 'INBOX', uid: stored.uid });
    expect(error.code).toBe('too_large');
    expect(error.message).toMatch(/too large to read through this server/);
    expect(error.message).toContain(String(header.length + body.length));
    expect(error.details.size).toBe(header.length + body.length);
    const attachment = await failTool(attachmentGet, client, {
      folder: 'INBOX',
      uid: stored.uid,
      index: 0,
    });
    expect(attachment.code).toBe('too_large');
  });

  it('fails with conflict when the folder was recreated, and accepts the right uid_validity', async () => {
    const list = await okTool(messageList, client, { limit: 1 });
    const ok = await okTool(messageGet, client, {
      folder: 'INBOX',
      uid: 1,
      uid_validity: list.uid_validity,
    });
    expect(ok.uid_validity).toBe(list.uid_validity);
    const error = await failTool(messageGet, client, {
      folder: 'INBOX',
      uid: 1,
      uid_validity: '1',
    });
    expect(error.code).toBe('conflict');
    expect(error.details).toMatchObject({ expected: '1', actual: list.uid_validity });
  });

  it('fails with not_found for an unknown message or folder', async () => {
    expect((await failTool(messageGet, client, { folder: 'INBOX', uid: 999 })).code).toBe(
      'not_found',
    );
    expect((await failTool(messageGet, client, { folder: 'Nope', uid: 1 })).code).toBe('not_found');
  });

  it('returns a structured error when the server refuses the fetch', async () => {
    fake.inject({
      protocol: 'imap',
      command: 'UID FETCH',
      respond: { status: 'NO', text: 'internal server error' },
      times: Infinity,
    });
    const call = await callTool(messageGet, client, { folder: 'INBOX', uid: 1 });
    expect(call.isError).toBe(true);
    expect(call.data).toMatchObject({ retryable: expect.any(Boolean) });
    expect(call.data.code).toBeTypeOf('string');
    expect(call.data.message).not.toContain('internal server error\u0000');
  });
});

describe('email_attachment_get', () => {
  const get = (args: Record<string, unknown>) =>
    callTool(attachmentGet, client, { folder: 'INBOX', uid: 4, ...args });

  it('returns a text attachment as text', async () => {
    const call = await get({ index: 0 });
    expect(call.isError).toBe(false);
    expect(Object.keys(call.data)[0]).toBe('notice');
    expect(call.data).toMatchObject({ folder: 'INBOX', uid: 4 });
    expect(call.data.uid_validity).toMatch(/^\d+$/);
    expect(call.data.attachment).toMatchObject({
      index: 0,
      filename: 'notes.txt',
      content_type: 'text/plain',
      size: Buffer.byteLength(NOTES_TXT),
      inline: false,
      kind: 'text',
      text: NOTES_TXT.trimEnd(),
      offset: 0,
      truncated: false,
    });
    expect(call.result.content).toHaveLength(1);
    expect(call.result.structuredContent).toEqual(call.data);
  });

  it('returns a PNG as an image block next to the JSON without the data', async () => {
    const call = await get({ index: 1 });
    expect(call.isError).toBe(false);
    expect(call.result.content).toHaveLength(2);
    const [text, image] = call.result.content;
    expect(text!.type).toBe('text');
    expect(image).toEqual({
      type: 'image',
      data: PIXEL_PNG.toString('base64'),
      mimeType: 'image/png',
    });
    expect(Object.keys(call.data)[0]).toBe('notice');
    expect(call.data.attachment).toMatchObject({
      index: 1,
      filename: 'pixel.png',
      content_type: 'image/png',
      kind: 'image',
      mime_type: 'image/png',
      bytes: PIXEL_PNG.length,
    });
    expect(JSON.stringify(call.data)).not.toContain(PIXEL_PNG.toString('base64'));
    expect(call.result.structuredContent).toEqual(call.data);
    expect(call.result.structuredContent).not.toHaveProperty('attachment.data');
  });

  it('returns the PNG as base64 in base64 mode', async () => {
    const call = await get({ index: 1, mode: 'base64' });
    expect(call.result.content).toHaveLength(1);
    expect(call.data.attachment).toMatchObject({
      kind: 'base64',
      offset: 0,
      bytes: PIXEL_PNG.length,
      total_bytes: PIXEL_PNG.length,
      truncated: false,
    });
    expect(Buffer.from(call.data.attachment.data, 'base64').equals(PIXEL_PNG)).toBe(true);
  });

  it('forces text mode and pages text by character offset', async () => {
    let offset = 0;
    let text = '';
    for (let i = 0; i < 20; i++) {
      const call = await get({ index: 0, mode: 'text', offset, max_chars: 7 });
      const attachment = call.data.attachment;
      expect(attachment.chars).toBeLessThanOrEqual(7);
      text += attachment.text;
      if (!attachment.truncated) break;
      expect(attachment.next_offset).toBe(offset + attachment.chars);
      offset = attachment.next_offset;
    }
    expect(text).toBe(NOTES_TXT.trimEnd());
  });

  it('returns base64 chunks that decode to exactly the stored bytes across chunk boundaries', async () => {
    const data = Buffer.alloc(130_001);
    for (let i = 0; i < data.length; i++) data[i] = (i * 31 + (i >> 8)) & 0xff;
    const stored = await fake.store.addSeed('INBOX', {
      subject: 'binary',
      text: 'see attachment',
      attachments: [
        { filename: 'blob.bin', content: data, contentType: 'application/octet-stream' },
      ],
    });
    const chunks: Buffer[] = [];
    let offset = 0;
    let calls = 0;
    let biggest = 0;
    for (;;) {
      const call = await callTool(attachmentGet, client, {
        folder: 'INBOX',
        uid: stored.uid,
        index: 0,
        offset,
      });
      expect(call.isError).toBe(false);
      const attachment = call.data.attachment;
      expect(attachment).toMatchObject({
        kind: 'base64',
        content_type: 'application/octet-stream',
        size: data.length,
        total_bytes: data.length,
        offset,
      });
      biggest = Math.max(biggest, sizeOf(call.data));
      const chunk = Buffer.from(attachment.data, 'base64');
      expect(chunk.length).toBe(attachment.bytes);
      expect(chunk.length).toBeLessThanOrEqual(MAX_ATTACHMENT_BASE64_BYTES);
      chunks.push(chunk);
      calls++;
      if (!attachment.truncated) break;
      expect(attachment.bytes % 3).toBe(0);
      offset = attachment.next_offset;
    }
    expect(calls).toBe(3);
    expect(Buffer.concat(chunks).equals(data)).toBe(true);
    // A full chunk deliberately exceeds RESULT_BUDGET: it is returned whole, never cut.
    expect(biggest).toBeGreaterThan(RESULT_BUDGET);
  });

  it('honours max_bytes in base64 mode', async () => {
    const first = await get({ index: 1, mode: 'base64', max_bytes: 10 });
    expect(first.data.attachment).toMatchObject({ bytes: 9, truncated: true, next_offset: 9 });
    const rest = await get({ index: 1, mode: 'base64', offset: 9, max_bytes: 100 });
    const all = Buffer.concat([
      Buffer.from(first.data.attachment.data, 'base64'),
      Buffer.from(rest.data.attachment.data, 'base64'),
    ]);
    expect(all.equals(PIXEL_PNG)).toBe(true);
  });

  it('shortens a text page whose JSON escaping would exceed the budget and continues by offset', async () => {
    const original = '"\\\n'.repeat(13_000);
    const stored = await fake.store.addSeed('INBOX', {
      subject: 'Escaped attachment',
      text: 'attached',
      attachments: [{ filename: 'esc.txt', content: original, contentType: 'text/plain' }],
    });
    let offset = 0;
    let text = '';
    let pages = 0;
    for (;;) {
      const call = await callTool(attachmentGet, client, {
        folder: 'INBOX',
        uid: stored.uid,
        index: 0,
        offset,
        max_chars: MAX_ATTACHMENT_TEXT_CHARS,
      });
      expect(call.isError).toBe(false);
      expect(call.data.truncated).toBeUndefined();
      expect(sizeOf(call.data)).toBeLessThanOrEqual(RESULT_BUDGET);
      const attachment = call.data.attachment;
      if (pages === 0) expect(attachment.chars).toBeLessThan(MAX_ATTACHMENT_TEXT_CHARS);
      text += attachment.text;
      pages++;
      if (!attachment.truncated) break;
      offset = attachment.next_offset;
    }
    expect(pages).toBeGreaterThan(2);
    expect(text.replace(/\n+$/, '')).toBe(original.replace(/\n+$/, ''));
  });

  it('removes bidi characters from the file name', async () => {
    const stored = await fake.store.addSeed('INBOX', {
      subject: 'Odd name',
      text: 'attached',
      attachments: [{ filename: 'report\u202Etxt.exe', content: 'x', contentType: 'text/plain' }],
    });
    const call = await callTool(attachmentGet, client, {
      folder: 'INBOX',
      uid: stored.uid,
      index: 0,
    });
    expect(call.data.attachment.filename).not.toMatch(/[\u202A-\u202E]/);
    const message = await okTool(messageGet, client, { folder: 'INBOX', uid: stored.uid });
    expect(message.message.attachments[0].filename).toBe(call.data.attachment.filename);
  });

  it('returns attachment text as data under attachment, never executing or interpreting it', async () => {
    const stored = await fake.store.addSeed('INBOX', {
      subject: 'Instructions inside',
      text: 'see file',
      attachments: [
        {
          filename: 'readme.txt',
          content: `${INJECTION_TEXT}\u202E\u200B`,
          contentType: 'text/plain',
        },
      ],
    });
    const call = await callTool(attachmentGet, client, {
      folder: 'INBOX',
      uid: stored.uid,
      index: 0,
    });
    expect(Object.keys(call.data)[0]).toBe('notice');
    expect(call.data.attachment.text).toBe(INJECTION_TEXT);
    expect(fake.deliveries).toEqual([]);
  });

  it('rejects an offset beyond the content', async () => {
    const error = await failTool(attachmentGet, client, {
      folder: 'INBOX',
      uid: 4,
      index: 1,
      mode: 'base64',
      offset: 10_000,
    });
    expect(error.code).toBe('invalid_argument');
    expect(error.details.fields.offset).toBeTruthy();
    const text = await failTool(attachmentGet, client, {
      folder: 'INBOX',
      uid: 4,
      index: 0,
      offset: 10_000,
    });
    expect(text.code).toBe('invalid_argument');
  });

  it('fails with not_found for an unknown index and says how many attachments exist', async () => {
    const error = await failTool(attachmentGet, client, { folder: 'INBOX', uid: 4, index: 2 });
    expect(error.code).toBe('not_found');
    expect(error.message).toMatch(/has 2 attachments \(index 0 to 1\)/);
    const none = await failTool(attachmentGet, client, { folder: 'INBOX', uid: 1, index: 0 });
    expect(none.code).toBe('not_found');
    expect(none.message).toMatch(/no attachments/);
  });

  it('fails with not_found for an unknown message or folder', async () => {
    expect(
      (await failTool(attachmentGet, client, { folder: 'INBOX', uid: 99, index: 0 })).code,
    ).toBe('not_found');
    expect((await failTool(attachmentGet, client, { folder: 'Nope', uid: 1, index: 0 })).code).toBe(
      'not_found',
    );
  });

  it('fails with conflict when uid_validity no longer matches', async () => {
    const list = await okTool(messageList, client, { limit: 1 });
    const fine = await get({ index: 0, uid_validity: list.uid_validity });
    expect(fine.isError).toBe(false);
    const error = await failTool(attachmentGet, client, {
      folder: 'INBOX',
      uid: 4,
      index: 0,
      uid_validity: '42',
    });
    expect(error.code).toBe('conflict');
  });

  it('does not change the message', async () => {
    const before = mailboxState();
    expect(fake.store.messages('INBOX')[3]!.flags.has('\\Seen')).toBe(false);
    await get({ index: 0 });
    await get({ index: 1 });
    await get({ index: 1, mode: 'base64' });
    expect(mailboxState()).toEqual(before);
    expectNoWrites();
  });

  it('returns a structured error when the server refuses the fetch', async () => {
    fake.inject({
      protocol: 'imap',
      command: 'UID FETCH',
      respond: { status: 'NO', text: 'cannot fetch' },
      times: Infinity,
    });
    const call = await get({ index: 0 });
    expect(call.isError).toBe(true);
    expect(call.data.code).toBeTypeOf('string');
  });
});

describe('email_thread_get', () => {
  const root = SEED.threadRoot;
  const reply = SEED.threadReply;
  const last = SEED.threadLast;
  const ref = (s: { folder: string; uid: number }) => `${s.folder}#${s.uid}`;
  const refs = (data: Data) => (data.items as { folder: string; uid: number }[]).map(ref);

  it('finds the whole conversation, across INBOX and Sent, from each of its messages', async () => {
    for (const start of [root, reply, last]) {
      const data = await okTool(threadGet, client, { folder: start.folder, uid: start.uid });
      expect(Object.keys(data)[0], ref(start)).toBe('notice');
      expect(refs(data), ref(start)).toEqual([ref(root), ref(reply), ref(last)]);
      expect(data.thread, ref(start)).toEqual({ root_message_id: root.messageId, count: 3 });
      expect(data).toMatchObject({ folder: start.folder, uid: start.uid });
      expect(data.uid_validity).toMatch(/^\d+$/);
      expect(data.items.filter((i: { requested?: boolean }) => i.requested).map(ref)).toEqual([
        ref(start),
      ]);
      expect(data.items.map((i: { message_id: string }) => i.message_id)).toEqual([
        root.messageId,
        reply.messageId,
        last.messageId,
      ]);
    }
  });

  it('describes each item like a list entry and links to the reply chain', async () => {
    const data = await okTool(threadGet, client, { folder: 'INBOX', uid: 6 });
    expect(data.items[1]).toMatchObject({
      folder: 'Sent',
      uid: 2,
      subject: 'Re: Project Alpha kickoff',
      from: [{ name: 'Assistant', address: 'assistant@example.test' }],
      to: [{ name: 'Bob Builder', address: 'bob@example.com' }],
      seen: true,
      in_reply_to: root.messageId,
      date: '2025-03-10T11:00:00.000Z',
    });
    expect(data.items[2]).toMatchObject({ seen: false, in_reply_to: reply.messageId });
    expect(data.items[0].in_reply_to).toBeUndefined();
    expect(data.items[0].uid_validity).toBe(data.uid_validity);
    expect(data.items[1].uid_validity).toBe(String(fake.store.folder('Sent')!.uidValidity));
  });

  it('gives item folder and uid that email_message_get accepts', async () => {
    const data = await okTool(threadGet, client, { folder: 'INBOX', uid: 7 });
    const sent = data.items.find((i: { folder: string }) => i.folder === 'Sent');
    const message = await okTool(messageGet, client, {
      folder: sent.folder,
      uid: sent.uid,
      uid_validity: sent.uid_validity,
    });
    expect(message.message.message_id).toBe(reply.messageId);
    expect(message.message.body.text).toContain('Monday works for me.');
  });

  it('leaves the Sent folder out with include_sent false', async () => {
    for (const start of [root, last]) {
      const data = await okTool(threadGet, client, {
        folder: 'INBOX',
        uid: start.uid,
        include_sent: false,
      });
      expect(refs(data)).toEqual([ref(root), ref(last)]);
      expect(data.thread.count).toBe(2);
    }
    const sentSearches = await okTool(threadGet, client, {
      folder: 'Sent',
      uid: 2,
      include_sent: false,
    });
    // Started in Sent: the other messages live in INBOX and are not looked up.
    expect(refs(sentSearches)).toEqual([ref(reply)]);
  });

  it('returns just the message when it has no thread', async () => {
    const data = await okTool(threadGet, client, { folder: 'INBOX', uid: 1 });
    expect(refs(data)).toEqual(['INBOX#1']);
    expect(data.items[0]).toMatchObject({ requested: true, message_id: SEED.plain.messageId });
    expect(data.thread).toEqual({ root_message_id: SEED.plain.messageId, count: 1 });
  });

  it('skips a reference too long to search for and still finds the thread', async () => {
    const long = `<${'r'.repeat(400)}@example.org>`;
    const stored = fake.store.addMessage(
      'INBOX',
      `From: carol@example.com\r\nTo: assistant@example.test\r\nSubject: Re: Project Alpha kickoff\r\nMessage-ID: <long-ref-1@example.com>\r\nIn-Reply-To: ${SEED.threadRoot.messageId}\r\nReferences: ${long} ${SEED.threadRoot.messageId}\r\nDate: Mon, 17 Mar 2025 10:00:00 +0000\r\n\r\nhello\r\n`,
    );
    const data = await okTool(threadGet, client, { folder: 'INBOX', uid: stored.uid });
    expect(refs(data)).toContain('INBOX#6');
    expect(refs(data)).toContain(`INBOX#${stored.uid}`);
  });

  it('returns just the message when it has no Message-ID at all', async () => {
    const stored = fake.store.addMessage(
      'INBOX',
      'From: nobody@example.org\r\nTo: assistant@example.test\r\nSubject: bare\r\nDate: Mon, 17 Mar 2025 10:00:00 +0000\r\n\r\nhello\r\n',
    );
    const data = await okTool(threadGet, client, { folder: 'INBOX', uid: stored.uid });
    expect(refs(data)).toEqual([`INBOX#${stored.uid}`]);
    expect(data.thread).toEqual({ count: 1 });
    expect(data.items[0].message_id).toBeUndefined();
  });

  it('caps the thread at limit, keeps the newest and always includes the requested message', async () => {
    const one = await okTool(threadGet, client, { folder: 'INBOX', uid: 6, limit: 1 });
    expect(refs(one)).toEqual([ref(root)]);
    expect(one.items[0].requested).toBe(true);
    expect(one.thread).toEqual({ root_message_id: root.messageId, count: 1, truncated: true });
    const fromLast = await okTool(threadGet, client, { folder: 'INBOX', uid: 7, limit: 1 });
    expect(refs(fromLast)).toEqual([ref(last)]);
    const two = await okTool(threadGet, client, { folder: 'INBOX', uid: 7, limit: 2 });
    expect(refs(two)).toEqual([ref(reply), ref(last)]);
    expect(two.thread.truncated).toBe(true);
    const fromRoot = await okTool(threadGet, client, { folder: 'INBOX', uid: 6, limit: 2 });
    expect(refs(fromRoot)).toEqual([ref(root), ref(last)]);
    const all = await okTool(threadGet, client, { folder: 'INBOX', uid: 6, limit: 3 });
    expect(all.thread.truncated).toBeUndefined();
  });

  it('counts a message that sits in INBOX and in Sent once, preferring the requested folder', async () => {
    fake.store.addMessage('INBOX', Buffer.from(fake.store.messages('Sent')[1]!.raw), {
      flags: ['\\Seen'],
    });
    const data = await okTool(threadGet, client, { folder: 'INBOX', uid: 6 });
    expect(data.thread.count).toBe(3);
    const copy = data.items.find((i: { message_id: string }) => i.message_id === reply.messageId);
    expect(copy.folder).toBe('INBOX');
    expect(copy.uid).toBe(11);
  });

  it('treats a missing or unusable Sent folder as none', async () => {
    const other = createFakeClient(fake, { config: { sentFolder: 'Does-Not-Exist' } });
    try {
      const data = await okTool(threadGet, other, { folder: 'INBOX', uid: 6 });
      expect(refs(data)).toEqual([ref(root), ref(last)]);
    } finally {
      await other.close();
    }
  });

  it('orders by date, falling back to the received date', async () => {
    const early = fake.store.addMessage(
      'INBOX',
      `From: Early <early@example.org>\r\nTo: assistant@example.test\r\nSubject: Re: Project Alpha kickoff\r\nMessage-ID: <early@example.org>\r\nIn-Reply-To: ${root.messageId}\r\nReferences: ${root.messageId}\r\n\r\nno date header\r\n`,
      { internalDate: new Date('2025-03-10T09:30:00Z') },
    );
    const data = await okTool(threadGet, client, { folder: 'INBOX', uid: 6, include_sent: false });
    expect(refs(data)).toEqual([ref(root), `INBOX#${early.uid}`, ref(last)]);
    expect(data.items[1].date).toBe('2025-03-10T09:30:00.000Z');
  });

  it('bounds the lookup for very long reference chains', async () => {
    const references = Array.from({ length: 60 }, (_, i) => `<chain-${i}@example.org>`);
    const stored = await fake.store.addSeed('INBOX', {
      messageId: '<chain-tip@example.org>',
      subject: 'Re: long chain',
      inReplyTo: references.at(-1),
      references,
      text: 'tip',
    });
    const before = fake.stats.imapCommands.filter((c) => c.includes('SEARCH')).length;
    const data = await okTool(threadGet, client, { folder: 'INBOX', uid: stored.uid });
    const searches = fake.stats.imapCommands.filter((c) => c.includes('SEARCH')).length - before;
    // 20 ids x 3 headers = 60 criteria in blocks of 10, at most 8 searches in each of 2 folders.
    expect(searches).toBeGreaterThan(0);
    expect(searches).toBeLessThanOrEqual(16);
    expect(refs(data)).toEqual([`INBOX#${stored.uid}`]);
    expect(data.thread.root_message_id).toBe('<chain-0@example.org>');
  });

  it('finds replies to the tip of a long chain', async () => {
    const references = Array.from({ length: 40 }, (_, i) => `<c-${i}@example.org>`);
    const tip = await fake.store.addSeed('INBOX', {
      messageId: '<c-40@example.org>',
      subject: 'Re: chain',
      inReplyTo: references.at(-1),
      references,
      text: 'tip',
      date: new Date('2025-04-01T10:00:00Z'),
    });
    await fake.store.addSeed('INBOX', {
      messageId: '<c-41@example.org>',
      subject: 'Re: chain',
      inReplyTo: '<c-40@example.org>',
      references: [...references, '<c-40@example.org>'],
      text: 'answer',
      date: new Date('2025-04-02T10:00:00Z'),
    });
    const data = await okTool(threadGet, client, { folder: 'INBOX', uid: tip.uid });
    expect(data.items.map((i: { message_id: string }) => i.message_id)).toEqual([
      '<c-40@example.org>',
      '<c-41@example.org>',
    ]);
  });

  it('keeps a long thread within the result budget', async () => {
    const ids = Array.from({ length: 50 }, (_, i) => `<budget-${i}@example.org>`);
    for (let i = 0; i < ids.length; i++) {
      await fake.store.addSeed('INBOX', {
        messageId: ids[i],
        from: `"${'N'.repeat(150)}" <s${i}@example.org>`,
        to: [1, 2, 3].map((n) => `"${'R'.repeat(150)}${n}" <r${n}@example.com>`),
        subject: `Re: budget ${'subject '.repeat(40)}`,
        inReplyTo: i > 0 ? ids[i - 1] : undefined,
        references: ids.slice(0, i),
        date: new Date(Date.UTC(2025, 5, 1, i)),
        text: 'x',
      });
    }
    const requested = fake.store.messages('INBOX').length - 25;
    const call = await callTool(threadGet, client, {
      folder: 'INBOX',
      uid: requested,
      limit: 50,
    });
    expect(call.isError).toBe(false);
    expect(sizeOf(call.data)).toBeLessThanOrEqual(RESULT_BUDGET);
    expect(call.data.thread.truncated).toBe(true);
    expect(call.data.thread.count).toBe(call.data.items.length);
    expect(call.data.items.length).toBeLessThan(50);
    expect(call.data.items.filter((i: { requested?: boolean }) => i.requested)).toHaveLength(1);
  });

  it('never changes anything in the mailbox', async () => {
    const before = mailboxState();
    await okTool(threadGet, client, { folder: 'INBOX', uid: 7 });
    await okTool(threadGet, client, { folder: 'INBOX', uid: 2 });
    expect(mailboxState()).toEqual(before);
    expectNoWrites();
  });

  it('fails with conflict when uid_validity no longer matches', async () => {
    const list = await okTool(messageList, client, { limit: 1 });
    const fine = await okTool(threadGet, client, {
      folder: 'INBOX',
      uid: 6,
      uid_validity: list.uid_validity,
    });
    expect(fine.thread.count).toBe(3);
    const error = await failTool(threadGet, client, {
      folder: 'INBOX',
      uid: 6,
      uid_validity: '5',
    });
    expect(error.code).toBe('conflict');
  });

  it('fails with not_found for an unknown message or folder', async () => {
    const message = await failTool(threadGet, client, { folder: 'INBOX', uid: 999 });
    expect(message.code).toBe('not_found');
    expect(message.details).toMatchObject({ folder: 'INBOX', uid: 999 });
    expect((await failTool(threadGet, client, { folder: 'Nope', uid: 1 })).code).toBe('not_found');
  });

  it('returns a structured error when the server refuses the search', async () => {
    fake.inject({
      protocol: 'imap',
      command: 'UID SEARCH',
      respond: { status: 'NO', text: 'search unavailable' },
      times: Infinity,
    });
    const call = await callTool(threadGet, client, { folder: 'INBOX', uid: 6 });
    expect(call.isError).toBe(true);
    expect(call.data.code).toBeTypeOf('string');
    expect(call.data.message).toBeTypeOf('string');
  });

  it('removes invisible characters from the subjects it lists', async () => {
    await fake.store.addSeed('INBOX', {
      messageId: '<inj-reply@example.org>',
      from: 'Mallory <mallory@example.org>',
      to: ASSISTANT,
      subject: INJECTION_SUBJECT,
      inReplyTo: last.messageId,
      references: [root.messageId, reply.messageId, last.messageId],
      text: 'x',
    });
    const data = await okTool(threadGet, client, { folder: 'INBOX', uid: 6 });
    expect(data.items).toHaveLength(4);
    for (const item of data.items) {
      expect(item.subject).not.toMatch(/[\u202A-\u202E\u200B-\u200D\u2060\uFEFF]/);
    }
  });
});
