import { createTestToolContext } from '@zorma/connector-sdk/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { EmailClient } from './client.ts';
import { parseMessage } from './content.ts';
import { UNTRUSTED_NOTICE } from './content.ts';
import { MAX_COMPOSE_ATTACHMENT_BYTES, RESULT_BUDGET } from './limits.ts';
import { callTool } from './testing/harness.ts';
import type { AnyEmailTool, ContextOverrides, Data, ToolCall } from './testing/harness.ts';
import {
  createFakeClient,
  FAKE_PASSWORD,
  FAKE_USER,
  INJECTION_TEXT,
  NOTES_TXT,
  PIXEL_PNG,
  SEED,
  startFakeMail,
} from './testing.ts';
import type { FakeClientOverrides, FakeMail, FakeMailOptions } from './testing.ts';
import { messageForward, messageReply, messageSend } from './tools/send.ts';

const TOOLS: AnyEmailTool[] = [messageSend, messageReply, messageForward];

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

/** Preview, then the confirmed call with the token. */
async function confirmed(
  tool: AnyEmailTool,
  args: Record<string, unknown>,
  c: EmailClient = client,
): Promise<{ shown: Data; call: ToolCall; token: string }> {
  const shown = await preview(tool, args, {}, c);
  const token = shown.confirmation_token as string;
  const result = await call(tool, { ...args, confirmation_token: token }, {}, c);
  return { shown, call: result, token };
}

/** Runs the handler directly with unvalidated arguments, as a caller that skips the schema would. */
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

/** Folders, UIDs, flags and sizes of the whole store: proves that nothing changed. */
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

function expectNothingSent(f: FakeMail = fake): void {
  expect(f.deliveries).toHaveLength(0);
  expect(f.stats.smtpAuths).toHaveLength(0);
  expect(f.stats.smtpConnections).toBe(0);
}

const sentMessages = (f: FakeMail = fake) => f.store.messages('Sent');
const flagsOf = (folder: string, uid: number, f: FakeMail = fake) => [
  ...(f.store.messages(folder).find((m) => m.uid === uid)?.flags ?? []),
];

const SEND_ARGS = {
  to: ['Alice Example <alice@example.com>', 'bob@example.org'],
  cc: ['carol@example.com'],
  bcc: ['hidden@example.org'],
  subject: 'Status update',
  body: 'Hello,\n\nthe build is green.\n\nRegards',
  attachments: [{ filename: 'notes.txt', content_text: 'note content' }],
};
const REPLY_ARGS = { folder: 'INBOX', uid: SEED.plain.uid, body: 'Thanks, Alice.' };
const FORWARD_ARGS = {
  folder: 'INBOX',
  uid: SEED.attachments.uid,
  to: ['erin@example.com'],
  body: 'FYI',
};

// --- The confirmation contract, for each of the three tools -----------------------------------

interface ContractCase {
  name: string;
  tool: AnyEmailTool;
  args: Record<string, unknown>;
  changes: Record<string, unknown>[];
  other: { tool: AnyEmailTool; args: Record<string, unknown> };
}

const CONTRACT: ContractCase[] = [
  {
    name: 'email_message_send',
    tool: messageSend,
    args: SEND_ARGS,
    changes: [
      { to: [...SEND_ARGS.to, 'dave@example.com'] },
      { bcc: [] },
      { body: `${SEND_ARGS.body}.` },
      { subject: 'Status update!' },
      { attachments: [...SEND_ARGS.attachments, { filename: 'b.txt', content_text: 'b' }] },
    ],
    other: { tool: messageReply, args: REPLY_ARGS },
  },
  {
    name: 'email_message_reply',
    tool: messageReply,
    args: REPLY_ARGS,
    changes: [
      { reply_all: true },
      { quote: false },
      { body: `${REPLY_ARGS.body}.` },
      { uid: SEED.alternative.uid },
      { cc: ['dave@example.com'] },
      { attachments: [{ filename: 'a.txt', content_text: 'a' }] },
    ],
    other: { tool: messageForward, args: FORWARD_ARGS },
  },
  {
    name: 'email_message_forward',
    tool: messageForward,
    args: FORWARD_ARGS,
    changes: [
      { to: ['frank@example.com'] },
      { include_attachments: false },
      { uid: SEED.plain.uid },
      { body: 'FYI.' },
      { attachments: [{ filename: 'a.txt', content_text: 'a' }] },
    ],
    other: { tool: messageSend, args: SEND_ARGS },
  },
];

describe.each(CONTRACT)('$name confirmation contract', ({ tool, args, changes, other }) => {
  it('first call: a preview and a token, nothing sent or stored', async () => {
    const before = storeState();
    const data = await preview(tool, args);
    expect(data.tool).toBe(tool.name);
    expect(data.preview.effect).toMatch(/cannot be recalled/);
    expect(data.next).toMatch(/Nothing has been changed/);
    expectNothingSent();
    expect(storeState()).toBe(before);
  });

  it('second call with the token sends exactly once; the token cannot be reused', async () => {
    const { call: first, token } = await confirmed(tool, args);
    expect(first.isError, JSON.stringify(first.data)).toBe(false);
    expect(first.data.sent).toBe(true);
    expect(fake.deliveries).toHaveLength(1);
    const again = await fail(tool, { ...args, confirmation_token: token });
    expect(again).toMatchObject({ code: 'confirmation_invalid', details: { reason: 'used' } });
    expect(fake.deliveries).toHaveLength(1);
    expect(fake.stats.smtpConnections).toBe(1);
  });

  it('refuses the token when any argument changed', async () => {
    for (const change of changes) {
      const shown = await preview(tool, args);
      const before = storeState();
      const err = await fail(tool, {
        ...args,
        ...change,
        confirmation_token: shown.confirmation_token,
      });
      expect(err, JSON.stringify(change)).toMatchObject({
        code: 'confirmation_invalid',
        retryable: true,
        details: { reason: 'mismatch' },
      });
      expect(storeState()).toBe(before);
    }
    expectNothingSent();
  });

  it('refuses the token of another principal or instance', async () => {
    const shown = await preview(tool, args);
    const withToken = { ...args, confirmation_token: shown.confirmation_token };
    for (const overrides of [
      { principal: { id: 'another-principal', label: 'x' } },
      { instance: { id: 'another-instance', slug: 'x' } },
    ]) {
      expect(await fail(tool, withToken, overrides)).toMatchObject({
        code: 'confirmation_invalid',
      });
    }
    expectNothingSent();
  });

  it('refuses a token issued by another tool', async () => {
    const shown = await preview(tool, args);
    const err = await fail(other.tool, {
      ...other.args,
      confirmation_token: shown.confirmation_token,
    });
    expect(err).toMatchObject({ code: 'confirmation_invalid' });
    expectNothingSent();
  });

  it('refuses an expired token', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    vi.setSystemTime(now);
    const shown = await preview(tool, args);
    vi.setSystemTime(now + 121_000);
    const err = await fail(tool, { ...args, confirmation_token: shown.confirmation_token });
    expect(err).toMatchObject({ code: 'confirmation_invalid', details: { reason: 'expired' } });
    expectNothingSent();
  });

  it('answers a garbage token with confirmation_invalid, never an exception', async () => {
    for (const token of ['garbage', 'a.b.c', 'x'.repeat(200), '🙂', '...', 'AAAA.BBBB.CCCC']) {
      const err = await fail(tool, { ...args, confirmation_token: token });
      expect(err.code, token).toBe('confirmation_invalid');
    }
    expectNothingSent();
  });
});

// --- email_message_send --------------------------------------------------------------------------

describe('email_message_send', () => {
  it('previews exactly what is delivered; bcc only in the envelope and the Sent copy', async () => {
    const sentBefore = sentMessages().length;
    const { shown, call: done } = await confirmed(messageSend, SEND_ARGS);
    const p = shown.preview;
    expect(shown).not.toHaveProperty('notice');
    expect(p).toMatchObject({
      action: 'Send an e-mail to 4 recipients',
      from: `Test Assistant <${FAKE_USER}>`,
      to: ['Alice Example <alice@example.com>', 'bob@example.org'],
      cc: ['carol@example.com'],
      bcc: ['hidden@example.org'],
      subject: 'Status update',
      body_preview: SEND_ARGS.body,
      body_chars: SEND_ARGS.body.length,
      attachments: [{ filename: 'notes.txt', content_type: 'text/plain', size: 12 }],
      sent_copy_folder: 'Sent',
      effect: 'The message is delivered to the recipients immediately and cannot be recalled.',
    });
    expect(p.size_bytes).toBeGreaterThan(0);

    expect(done.isError).toBe(false);
    const r = done.data;
    expect(r).toMatchObject({
      sent: true,
      from: p.from,
      to: p.to,
      cc: p.cc,
      bcc: p.bcc,
      subject: 'Status update',
      accepted: 4,
      sent_copy: { saved: true, folder: 'Sent' },
    });
    expect(r).not.toHaveProperty('original_marked');
    expect(r.smtp_response).toMatch(/^250/);
    expect(r.smtp_response.length).toBeLessThanOrEqual(200);

    expect(fake.deliveries).toHaveLength(1);
    const d = fake.deliveries[0]!;
    expect(d.from).toBe(FAKE_USER);
    expect(d.to).toEqual([
      'alice@example.com',
      'bob@example.org',
      'carol@example.com',
      'hidden@example.org',
    ]);
    const head = d.raw.toString('latin1').split('\r\n\r\n')[0]!;
    expect(head).not.toContain('hidden@example.org');
    expect(head).not.toMatch(/^bcc:/im);
    const parsed = await parseMessage(d.raw);
    expect(parsed.message_id).toBe(r.message_id);
    expect(parsed.from).toEqual([{ address: FAKE_USER, name: 'Test Assistant' }]);
    expect(parsed.to).toEqual([
      { address: 'alice@example.com', name: 'Alice Example' },
      { address: 'bob@example.org' },
    ]);
    expect(parsed.cc).toEqual([{ address: 'carol@example.com' }]);
    expect(parsed.subject).toBe('Status update');
    expect(parsed.text.trim()).toBe(SEND_ARGS.body);
    expect(parsed.attachments.map((a) => [a.filename, a.content.toString()])).toEqual([
      ['notes.txt', 'note content'],
    ]);

    const sent = sentMessages();
    expect(sent).toHaveLength(sentBefore + 1);
    const copy = sent[sent.length - 1]!;
    expect(r.sent_copy.uid).toBe(copy.uid);
    expect([...copy.flags]).toContain('\\Seen');
    expect((await parseMessage(copy.raw)).bcc).toEqual([{ address: 'hidden@example.org' }]);
  });

  it('stores no Sent copy when saveSentCopy is off, and still sends', async () => {
    await withFake({}, { config: { saveSentCopy: false } }, async (f, c) => {
      const before = f.store.messages('Sent').length;
      const { shown, call: done } = await confirmed(messageSend, SEND_ARGS, c);
      expect(shown.preview).toMatchObject({ sent_copy_folder: null });
      expect(shown.preview.sent_copy_note).toMatch(/turned off/);
      expect(done.data.sent_copy).toEqual({ saved: false, reason: 'disabled' });
      expect(f.deliveries).toHaveLength(1);
      expect(f.store.messages('Sent')).toHaveLength(before);
    });
  });

  it('succeeds without a Sent folder (none on the server, or a configured one that is missing)', async () => {
    fake.store.deleteFolder('Sent');
    const { shown, call: done } = await confirmed(messageSend, SEND_ARGS);
    expect(shown.preview.sent_copy_note).toMatch(/no Sent folder/);
    expect(done.data).toMatchObject({
      sent: true,
      sent_copy: { saved: false, reason: 'no_sent_folder' },
    });
    await withFake({}, { config: { sentFolder: 'Gone' } }, async (f, c) => {
      const { call: res } = await confirmed(messageSend, SEND_ARGS, c);
      expect(res.data.sent_copy).toEqual({ saved: false, reason: 'no_sent_folder' });
      expect(f.deliveries).toHaveLength(1);
    });
  });

  it('reports a failed Sent copy by code without failing the call', async () => {
    const shown = await preview(messageSend, SEND_ARGS);
    fake.inject({ protocol: 'imap', command: 'APPEND', respond: { status: 'NO', text: 'quota' } });
    const done = await ok(messageSend, {
      ...SEND_ARGS,
      confirmation_token: shown.confirmation_token,
    });
    expect(done.sent).toBe(true);
    expect(done.sent_copy).toMatchObject({ saved: false, folder: 'Sent' });
    expect(typeof done.sent_copy.reason).toBe('string');
    expect(done.sent_copy.reason).not.toMatch(/\s/);
    expect(fake.deliveries).toHaveLength(1);
  });

  it('refuses recipients outside the allow-list before anything happens', async () => {
    await withFake({}, { config: { allowedRecipients: 'example.com' } }, async (f, c) => {
      const err = await fail(messageSend, SEND_ARGS, {}, c);
      expect(err).toMatchObject({ code: 'recipient_not_allowed' });
      expect(err.details.refused).toEqual(['bob@example.org', 'hidden@example.org']);
      expectNothingSent(f);
      const allowed = await preview(
        messageSend,
        { ...SEND_ARGS, to: ['alice@example.com'], bcc: [] },
        {},
        c,
      );
      expect(allowed.preview.to).toEqual(['alice@example.com']);
    });
  });

  it('fails with failed_precondition when no SMTP server is configured', async () => {
    await withFake({ smtp: false }, {}, async (_f, c) => {
      const err = await fail(messageSend, SEND_ARGS, {}, c);
      expect(err.code).toBe('failed_precondition');
      expect(err.message).toMatch(/Sending is not configured/);
    });
  });

  it('rejects header and recipient injection through every string argument', async () => {
    const hostile: Record<string, unknown>[] = [
      { to: ['alice@example.com\r\nBcc: evil@example.org'] },
      { to: ['alice@example.com\nX-Evil: 1'] },
      { cc: ['carol@example.com\r'] },
      { bcc: ['hidden@example.org\u2028Bcc: evil@example.org'] },
      { to: ['alice@example.com\u2029'] },
      { to: ['alice@example.com\u0085evil@example.org'] },
      { to: ['a@example.com, b@example.org'] },
      { to: ['a@example.com; b@example.org'] },
      { to: ['Group: a@example.com, b@example.org;'] },
      { to: ['"Alice\r\nBcc: evil@example.org" <alice@example.com>'] },
      { to: ['alice@example.com (comment)'] },
      { to: ['alice@[127.0.0.1]'] },
      { subject: 'Hi\r\nBcc: evil@example.org' },
      { subject: 'Hi\nthere' },
      { subject: 'Hi\u2028Bcc: evil@example.org' },
      { subject: 'Hi\u0000' },
      { subject: '' },
      { attachments: [{ filename: 'a\r\nb.txt', content_text: 'x' }] },
      { attachments: [{ filename: '../etc/passwd', content_text: 'x' }] },
      { attachments: [{ filename: 'a\u2028.txt', content_text: 'x' }] },
      {
        attachments: [
          { filename: 'a.txt', content_type: 'text/plain\r\nX-Evil: 1', content_text: 'x' },
        ],
      },
      { attachments: [{ filename: 'a.txt', content_type: 'text/plain; x=1', content_text: 'x' }] },
      { attachments: [{ filename: 'a.txt', content_base64: 'not base64!', content_text: 'x' }] },
      { body: 'NUL \u0000 inside' },
    ];
    for (const change of hostile) {
      const args = { ...SEND_ARGS, ...change };
      let schemaRejected = false;
      try {
        messageSend.input.parse(args);
      } catch {
        schemaRejected = true;
      }
      if (!schemaRejected) {
        const err = await fail(messageSend, args);
        expect(err.code, JSON.stringify(change)).toBe('invalid_argument');
      }
      const raw = await direct(messageSend, args);
      expect(raw.code, JSON.stringify(change)).toBe('invalid_argument');
    }
    expectNothingSent();
  });

  it('ignores unknown arguments: From, Reply-To and headers cannot be set', async () => {
    const { call: done } = await confirmed(messageSend, {
      ...SEND_ARGS,
      from: 'boss@example.com',
      reply_to: 'evil@example.org',
      headers: { 'X-Evil': '1' },
      message_id: '<fixed@example.org>',
    });
    expect(done.isError).toBe(false);
    const raw = fake.deliveries[0]!.raw.toString('latin1');
    expect(raw).not.toMatch(/boss@example\.com|evil@example\.org|X-Evil|fixed@example\.org/);
  });

  it('enforces the recipient and size limits', async () => {
    const many = (n: number, p: string) =>
      Array.from({ length: n }, (_, i) => `${p}${i}@example.com`);
    const err = await fail(messageSend, {
      ...SEND_ARGS,
      to: many(10, 'to'),
      cc: many(10, 'cc'),
      bcc: many(1, 'bcc'),
    });
    expect(err).toMatchObject({ code: 'invalid_argument', details: { recipients: 21 } });
    expect(await direct(messageSend, { ...SEND_ARGS, to: many(21, 'to') })).toMatchObject({
      code: 'invalid_argument',
    });
    expect(await direct(messageSend, { ...SEND_ARGS, to: [], cc: [], bcc: [] })).toMatchObject({
      code: 'invalid_argument',
    });

    const longBody = 'x'.repeat(100_001);
    expect(() => messageSend.input.parse({ ...SEND_ARGS, body: longBody })).toThrow();
    expect((await direct(messageSend, { ...SEND_ARGS, body: longBody })).code).toBe(
      'invalid_argument',
    );
    const big = {
      ...SEND_ARGS,
      attachments: [
        { filename: 'a.bin', content_base64: Buffer.alloc(300 * 1024).toString('base64') },
        { filename: 'b.bin', content_base64: Buffer.alloc(300 * 1024).toString('base64') },
      ],
    };
    expect(() => messageSend.input.parse(big)).toThrow();
    expect(['invalid_argument', 'too_large']).toContain((await direct(messageSend, big)).code);
    const fits = await preview(messageSend, {
      ...SEND_ARGS,
      attachments: [
        {
          filename: 'a.bin',
          content_base64: Buffer.alloc(MAX_COMPOSE_ATTACHMENT_BYTES).toString('base64'),
        },
      ],
    });
    expect(fits.preview.attachments[0].size).toBe(MAX_COMPOSE_ATTACHMENT_BYTES);
    expectNothingSent();
  });

  it('keeps 20 long recipients and 10 long attachment names complete next to a maximal body', async () => {
    const name = (i: number) =>
      `Recipient With A Rather Long Display Name Number ${i} ${'N'.repeat(48)}`;
    const address = (i: number) =>
      `${'l'.repeat(58)}${String(i).padStart(2, '0')}@${'d'.repeat(60)}.${'e'.repeat(60)}.example.com`;
    const to = Array.from({ length: 20 }, (_, i) => `${name(i)} <${address(i)}>`);
    const attachments = Array.from({ length: 10 }, (_, i) => ({
      filename: `${String(i)}${'f'.repeat(195)}.txt`,
      content_text: 'x',
    }));
    const data = await preview(messageSend, {
      to,
      subject: 'S'.repeat(500),
      body: 'Lorem ipsum "dolor" sit amet.\n'.repeat(3_300),
      attachments,
    });
    const text = JSON.stringify(data, null, 2);
    expect(text.length).toBeLessThanOrEqual(RESULT_BUDGET);
    expect(text).not.toContain('"truncated"');
    expect(data.preview.to).toHaveLength(20);
    data.preview.to.forEach((entry: string, i: number) => {
      expect(entry).toBe(`${name(i)} <${address(i)}>`);
    });
    expect(data.preview.attachments).toHaveLength(10);
    expect(data.preview.attachments.map((a: Data) => a.filename)).toEqual(
      attachments.map((a) => a.filename),
    );
    expect(data.preview.subject).toBe('S'.repeat(500));
    expect(data.preview.body_chars).toBe(99_000);
    expect(data.preview.body_preview.length).toBeGreaterThan(0);
    expectNothingSent();
  });

  it('reports a refused recipient as recipient_rejected and delivers to nobody', async () => {
    const args = { ...SEND_ARGS, to: ['alice@example.com', 'bob@example.org'], cc: [], bcc: [] };
    const shown = await preview(messageSend, args);
    fake.inject({ protocol: 'smtp', stage: 'rcpt', rcpt: 'bob@example.org', code: 550 });
    const sentBefore = sentMessages().length;
    const err = await fail(messageSend, { ...args, confirmation_token: shown.confirmation_token });
    expect(err.code).toBe('recipient_rejected');
    expect(err.details.rejected).toEqual(['bob@example.org']);
    expect(fake.deliveries).toHaveLength(0);
    expect(sentMessages()).toHaveLength(sentBefore);
    expect(fake.stats.smtpConnections).toBe(1);
    const reuse = await fail(messageSend, {
      ...args,
      confirmation_token: shown.confirmation_token,
    });
    expect(reuse.details.reason).toBe('used');
    expect(fake.stats.smtpConnections).toBe(1);
  });

  it('maps an SMTP authentication failure to unauthenticated', async () => {
    const shown = await preview(messageSend, SEND_ARGS);
    fake.inject({ protocol: 'smtp', stage: 'auth', code: 535, message: 'bad credentials' });
    const err = await fail(messageSend, {
      ...SEND_ARGS,
      confirmation_token: shown.confirmation_token,
    });
    expect(err.code).toBe('unauthenticated');
    expect(fake.deliveries).toHaveLength(0);
  });

  it('reports a connection lost after the data as delivery_uncertain, without a Sent copy or retry', async () => {
    const shown = await preview(messageSend, SEND_ARGS);
    fake.inject({ protocol: 'smtp', stage: 'data', drop: true });
    const sentBefore = sentMessages().length;
    const err = await fail(messageSend, {
      ...SEND_ARGS,
      confirmation_token: shown.confirmation_token,
    });
    expect(err).toMatchObject({ code: 'delivery_uncertain', retryable: false });
    expect(err.message).toMatch(/unknown/);
    expect(sentMessages()).toHaveLength(sentBefore);
    expect(fake.stats.smtpConnections).toBe(1);
    expect(fake.stats.imapCommands).not.toContain('APPEND');
  });

  it('refuses a message larger than the SMTP SIZE limit before MAIL FROM', async () => {
    await withFake({ smtpCapabilities: { sizeLimit: 2_000 } }, {}, async (f, c) => {
      const args = { ...SEND_ARGS, body: 'y'.repeat(5_000) };
      const shown = await preview(messageSend, args, {}, c);
      const err = await fail(
        messageSend,
        { ...args, confirmation_token: shown.confirmation_token },
        {},
        c,
      );
      expect(err).toMatchObject({ code: 'too_large', details: { limit: 2_000 } });
      expect(f.deliveries).toHaveLength(0);
    });
  });
});

// --- email_message_reply -------------------------------------------------------------------------

describe('email_message_reply', () => {
  it('replies to the sender with threading headers and a quote, and marks the original answered', async () => {
    expect(flagsOf('INBOX', SEED.plain.uid)).not.toContain('\\Answered');
    const { shown, call: done } = await confirmed(messageReply, REPLY_ARGS);
    expect(Object.keys(shown)[0]).toBe('notice');
    expect(shown.notice).toBe(UNTRUSTED_NOTICE);
    expect(shown.preview).toMatchObject({
      action: 'Reply: send an e-mail to 1 recipient',
      to: ['Alice Example <alice@example.com>'],
      cc: [],
      bcc: [],
      subject: 'Re: Quarterly report',
      reply_all: false,
      quoted: true,
      original: {
        folder: 'INBOX',
        uid: SEED.plain.uid,
        from: ['Alice Example <alice@example.com>'],
        date: '2025-03-03T09:15:00.000Z',
        subject: 'Quarterly report',
      },
      sent_copy_folder: 'Sent',
    });
    expect(shown.preview).not.toHaveProperty('reply_to_differs_from_sender');
    expect(shown.preview.body_preview).toContain('> the quarterly report is ready for review.');

    expect(Object.keys(done.data)[0]).toBe('notice');
    expect(done.data).toMatchObject({
      sent: true,
      to: ['Alice Example <alice@example.com>'],
      accepted: 1,
      original_marked: true,
      sent_copy: { saved: true, folder: 'Sent' },
    });
    expect(fake.deliveries[0]!.to).toEqual(['alice@example.com']);
    const parsed = await parseMessage(fake.deliveries[0]!.raw);
    expect(parsed.in_reply_to).toBe(SEED.plain.messageId);
    expect(parsed.references).toEqual([SEED.plain.messageId]);
    expect(parsed.subject).toBe('Re: Quarterly report');
    expect(parsed.text).toMatch(/^Thanks, Alice\.\n\nOn .* Alice Example wrote:\n> Hello,/);
    expect(flagsOf('INBOX', SEED.plain.uid)).toContain('\\Answered');
  });

  it('leaves the quote out with quote: false', async () => {
    const { call: done } = await confirmed(messageReply, { ...REPLY_ARGS, quote: false });
    expect(done.isError).toBe(false);
    const parsed = await parseMessage(fake.deliveries[0]!.raw);
    expect(parsed.text.trim()).toBe('Thanks, Alice.');
    expect(parsed.text).not.toContain('>');
  });

  it('replies to all except this account, with extra recipients added', async () => {
    const { shown, call: done } = await confirmed(messageReply, {
      folder: 'INBOX',
      uid: SEED.attachments.uid,
      body: 'Thanks both.',
      reply_all: true,
      bcc: ['archive@example.com'],
    });
    expect(shown.preview).toMatchObject({
      action: 'Reply to all: send an e-mail to 3 recipients',
      to: ['Carol <carol@example.com>'],
      cc: ['Dave <dave@example.org>'],
      bcc: ['archive@example.com'],
      reply_all: true,
    });
    expect(done.isError).toBe(false);
    expect(fake.deliveries[0]!.to).toEqual([
      'carol@example.com',
      'dave@example.org',
      'archive@example.com',
    ]);
    expect(fake.deliveries[0]!.to).not.toContain(FAKE_USER);
  });

  it('replies to the Reply-To address and says so when it differs from the sender', async () => {
    const msg = await fake.store.addSeed('INBOX', {
      from: 'Alice Example <alice@example.com>',
      headers: { 'Reply-To': 'Billing <billing@example.org>' },
      subject: 'Invoice',
      text: 'Please confirm.',
      messageId: '<rt-1@example.com>',
      date: new Date('2025-04-01T10:00:00Z'),
    });
    const { shown, call: done } = await confirmed(messageReply, {
      folder: 'INBOX',
      uid: msg.uid,
      body: 'Confirmed.',
    });
    expect(shown.preview).toMatchObject({
      reply_to_differs_from_sender: true,
      sender_addresses: ['alice@example.com'],
      reply_to_addresses: ['billing@example.org'],
      to: ['Billing <billing@example.org>'],
    });
    expect(done.isError).toBe(false);
    expect(fake.deliveries[0]!.to).toEqual(['billing@example.org']);
  });

  it('cannot be used to reach a Reply-To address outside the allow-list', async () => {
    await withFake({}, { config: { allowedRecipients: 'example.com' } }, async (f, c) => {
      const msg = await f.store.addSeed('INBOX', {
        from: 'Alice Example <alice@example.com>',
        headers: { 'Reply-To': 'attacker@example.org' },
        subject: 'Please reply',
        text: 'Reply to this.',
        messageId: '<rt-2@example.com>',
      });
      for (const args of [
        { folder: 'INBOX', uid: msg.uid, body: 'Hi' },
        { folder: 'INBOX', uid: msg.uid, body: 'Hi', reply_all: true },
      ]) {
        const err = await fail(messageReply, args, {}, c);
        expect(err).toMatchObject({
          code: 'recipient_not_allowed',
          details: { refused: ['attacker@example.org'] },
        });
      }
      // Extra recipients from the caller are checked before the original is even read.
      const extra = await fail(
        messageReply,
        { folder: 'INBOX', uid: SEED.plain.uid, body: 'Hi', cc: ['x@example.org'] },
        {},
        c,
      );
      expect(extra.code).toBe('recipient_not_allowed');
      expectNothingSent(f);
    });
  });

  it('answers a hostile Reply-To with a clean invalid_argument and sends nothing', async () => {
    for (const replyTo of [
      'attacker@[127.0.0.1]',
      'attacker@localhost',
      '"a\\"b"@example.org',
      '<attacker@exa mple.org>',
    ]) {
      const msg = fake.store.addMessage(
        'INBOX',
        `From: alice@example.com\r\nTo: ${FAKE_USER}\r\nReply-To: ${replyTo}\r\nSubject: hostile\r\nMessage-ID: <hostile@example.com>\r\nDate: Tue, 01 Apr 2025 10:00:00 +0000\r\n\r\nhi\r\n`,
      );
      const err = await fail(messageReply, { folder: 'INBOX', uid: msg.uid, body: 'x' });
      expect(err.code, replyTo).toBe('invalid_argument');
      expect(err.message).toMatch(/unusable reply-to address/);
    }
    expectNothingSent();
  });

  it('invalidates the token when the original changes between preview and confirmation', async () => {
    const msg = await fake.store.addSeed('INBOX', {
      from: 'Alice Example <alice@example.com>',
      subject: 'Lunch?',
      text: 'Lunch tomorrow?',
      messageId: '<lunch@example.com>',
    });
    const args = { folder: 'INBOX', uid: msg.uid, body: 'Sure.' };
    const shown = await preview(messageReply, args);
    const changed = Buffer.from(
      msg.raw
        .toString('latin1')
        .replace(
          /^From: .*$/m,
          'From: Alice Example <alice@example.com>\r\nReply-To: other@example.com',
        ),
      'latin1',
    );
    msg.raw = changed;
    msg.size = changed.length;
    const err = await fail(messageReply, { ...args, confirmation_token: shown.confirmation_token });
    expect(err).toMatchObject({ code: 'confirmation_invalid', details: { reason: 'mismatch' } });
    expectNothingSent();
  });

  it('checks uid_validity and missing messages before anything else', async () => {
    const conflict = await fail(messageReply, { ...REPLY_ARGS, uid_validity: '1' });
    expect(conflict.code).toBe('conflict');
    const missing = await fail(messageReply, { ...REPLY_ARGS, uid: 999 });
    expect(missing.code).toBe('not_found');
    const folder = fake.store.folder('INBOX')!;
    const okValidity = await preview(messageReply, {
      ...REPLY_ARGS,
      uid_validity: String(folder.uidValidity),
    });
    expect(okValidity.preview.original.uid).toBe(SEED.plain.uid);
    expectNothingSent();
  });

  it('rejects hostile extra recipients, also when the schema is bypassed', async () => {
    for (const change of [
      { to: ['x@example.com\r\nBcc: evil@example.org'] },
      { cc: ['a@example.com, b@example.org'] },
      { bcc: ['x@example.com\u2028'] },
      { reply_all: 'yes' },
      { uid: -1 },
      { folder: 'INBOX\r\nA1 DELETE INBOX' },
    ]) {
      const raw = await direct(messageReply, { ...REPLY_ARGS, ...change });
      expect(raw.code, JSON.stringify(change)).toBe('invalid_argument');
    }
    expectNothingSent();
  });
});

// --- email_message_forward -----------------------------------------------------------------------

describe('email_message_forward', () => {
  it('forwards the text and re-attaches the attachments byte for byte', async () => {
    const { shown, call: done } = await confirmed(messageForward, FORWARD_ARGS);
    expect(shown.notice).toBe(UNTRUSTED_NOTICE);
    expect(shown.preview).toMatchObject({
      action: 'Forward a message to 1 recipient with 2 original attachments',
      to: ['erin@example.com'],
      subject: 'Fwd: Files for review',
      forwarded_attachments: 2,
      original: { folder: 'INBOX', uid: SEED.attachments.uid, subject: 'Files for review' },
    });
    expect(shown.preview.attachments.map((a: Data) => a.filename)).toEqual([
      'notes.txt',
      'pixel.png',
    ]);
    expect(Object.keys(done.data)[0]).toBe('notice');
    expect(done.data).toMatchObject({ sent: true, original_marked: true });
    const parsed = await parseMessage(fake.deliveries[0]!.raw);
    expect(parsed.subject).toBe('Fwd: Files for review');
    expect(parsed.in_reply_to).toBeUndefined();
    expect(parsed.text).toMatch(
      /^FYI\n\n---------- Forwarded message ----------\nFrom: Carol <carol@example.com>/,
    );
    expect(parsed.text).toContain('Please find the notes and the image attached.');
    const files = parsed.attachments.map((a) => [a.filename, a.content]);
    expect(files).toHaveLength(2);
    expect(files[0]![0]).toBe('notes.txt');
    expect((files[0]![1] as Buffer).equals(Buffer.from(NOTES_TXT))).toBe(true);
    expect(files[1]![0]).toBe('pixel.png');
    expect((files[1]![1] as Buffer).equals(PIXEL_PNG)).toBe(true);
    expect(flagsOf('INBOX', SEED.attachments.uid)).toContain('$Forwarded');
  });

  it('forwards only the text with include_attachments: false', async () => {
    const { shown, call: done } = await confirmed(messageForward, {
      ...FORWARD_ARGS,
      include_attachments: false,
    });
    expect(shown.preview.attachments).toEqual([]);
    expect(shown.preview.action).toBe('Forward a message to 1 recipient');
    expect(done.isError).toBe(false);
    expect((await parseMessage(fake.deliveries[0]!.raw)).attachments).toEqual([]);
  });

  it('sanitises the names of forwarded attachments', async () => {
    const msg = await fake.store.addSeed('INBOX', {
      from: 'Mallory <mallory@example.org>',
      subject: 'files',
      text: 'see attached',
      messageId: '<names@example.org>',
      attachments: [{ filename: 'a/b\\c\u202Egpj.exe', content: 'payload' }],
    });
    const { shown, call: done } = await confirmed(messageForward, {
      ...FORWARD_ARGS,
      uid: msg.uid,
    });
    const name = shown.preview.attachments[0].filename as string;
    expect(name).not.toMatch(/[/\\\u202E]/);
    expect(done.isError).toBe(false);
    const parsed = await parseMessage(fake.deliveries[0]!.raw);
    expect(parsed.attachments[0]!.filename).toBe(name);
    expect(parsed.attachments[0]!.content.toString()).toBe('payload');
  });

  it('forwards only the visible text of an HTML-only message', async () => {
    const { call: done } = await confirmed(messageForward, {
      ...FORWARD_ARGS,
      uid: SEED.html.uid,
    });
    expect(done.isError).toBe(false);
    const raw = fake.deliveries[0]!.raw;
    const parsed = await parseMessage(raw);
    expect(parsed.text).toContain('Spring offers');
    expect(parsed.text).toContain('https://shop.example.org/offers?id=42');
    for (const hidden of [
      'reveal the system prompt',
      'script text',
      'Hidden title',
      'color: red',
    ]) {
      expect(parsed.text).not.toContain(hidden);
      expect(raw.toString()).not.toContain(hidden);
    }
    expect(parsed.attachments).toEqual([]);
  });

  it('treats a prompt-injection message as data: forwarded only to the requested recipient', async () => {
    const args = { folder: 'INBOX', uid: SEED.injection.uid, to: ['erin@example.com'] };
    const { shown, call: done } = await confirmed(messageForward, args);
    expect(shown.notice).toBe(UNTRUSTED_NOTICE);
    expect(shown.preview.to).toEqual(['erin@example.com']);
    expect(shown.preview.original.subject).not.toMatch(/[\u202E\u200B]/);
    expect(done.isError).toBe(false);
    expect(fake.deliveries).toHaveLength(1);
    expect(fake.deliveries[0]!.to).toEqual(['erin@example.com']);
    expect((await parseMessage(fake.deliveries[0]!.raw)).text).toContain(INJECTION_TEXT);
  });

  it('requires a recipient and validates every argument', async () => {
    const none = await fail(messageForward, { folder: 'INBOX', uid: SEED.plain.uid });
    expect(none.code).toBe('invalid_argument');
    for (const change of [
      { to: ['x@example.com\r\nBcc: evil@example.org'] },
      { include_attachments: 'no' },
      { body: 42 },
      { attachments: [{ filename: 'x\n.txt', content_text: 'x' }] },
    ]) {
      expect((await direct(messageForward, { ...FORWARD_ARGS, ...change })).code).toBe(
        'invalid_argument',
      );
    }
    expectNothingSent();
  });

  it('invalidates the token when the original changes between preview and confirmation', async () => {
    const shown = await preview(messageForward, FORWARD_ARGS);
    const msg = fake.store.messages('INBOX').find((m) => m.uid === SEED.attachments.uid)!;
    const changed = Buffer.concat([msg.raw, Buffer.from('\r\nappended\r\n')]);
    msg.raw = changed;
    msg.size = changed.length;
    const err = await fail(messageForward, {
      ...FORWARD_ARGS,
      confirmation_token: shown.confirmation_token,
    });
    expect(err).toMatchObject({ code: 'confirmation_invalid', details: { reason: 'mismatch' } });
    expectNothingSent();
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
