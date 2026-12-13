import { inspect } from 'node:util';
import type { LogFields, Logger } from '@zorma/connector-sdk';
import { createTestCertificates } from '@zorma/connector-sdk/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  EmailClient,
  hasAttachments,
  normalizeFlags,
  normalizeUids,
  parseReferences,
  toImapSearch,
  uidSet,
  validateFolderPath,
} from './client.ts';
import type { FakeClientOverrides } from './testing.ts';
import { EmailError } from './errors.ts';
import {
  buildRawMessage,
  createFakeClient,
  FAKE_PASSWORD,
  FAKE_USER,
  fakeInstance,
  SEED,
  startFakeMail,
} from './testing.ts';
import type { FakeMail, FakeMailOptions } from './testing.ts';

const certs = createTestCertificates({ hosts: ['127.0.0.1', 'localhost'] });

async function emailError(p: Promise<unknown>): Promise<EmailError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(EmailError);
  return err as EmailError;
}

/** A logger that records every entry, to prove nothing secret is logged. */
function recordingLogger(): Logger & { entries: { message: string; fields?: LogFields }[] } {
  const entries: { message: string; fields?: LogFields }[] = [];
  const logger = {
    entries,
    debug: (message: string, fields?: LogFields) => void entries.push({ message, fields }),
    info: (message: string, fields?: LogFields) => void entries.push({ message, fields }),
    warn: (message: string, fields?: LogFields) => void entries.push({ message, fields }),
    error: (message: string, fields?: LogFields) => void entries.push({ message, fields }),
    child: () => logger,
  };
  return logger;
}

const b64 = (s: string) => Buffer.from(s).toString('base64');
const SECRET_FORMS = [FAKE_PASSWORD, b64(FAKE_PASSWORD), b64(`\0${FAKE_USER}\0${FAKE_PASSWORD}`)];
function expectNoSecret(value: unknown) {
  const text =
    value instanceof Error
      ? JSON.stringify({ m: value.message, s: value.stack, d: (value as EmailError).details })
      : typeof value === 'string'
        ? value
        : JSON.stringify(value);
  for (const form of SECRET_FORMS) expect(text).not.toContain(form);
}

let fakes: FakeMail[] = [];
let clients: EmailClient[] = [];
async function setup(options: FakeMailOptions = {}, overrides: FakeClientOverrides = {}) {
  const fake = await startFakeMail({ certificates: certs, ...options });
  const client = createFakeClient(fake, overrides);
  fakes.push(fake);
  clients.push(client);
  return { fake, client };
}
afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  await Promise.all(fakes.map((f) => f.close()));
  clients = [];
  fakes = [];
});

describe('helpers', () => {
  it('normalises UIDs and builds compact sets', () => {
    expect(normalizeUids([5, 1, 2, 3, 5, 9])).toEqual([1, 2, 3, 5, 9]);
    expect(uidSet([1, 2, 3, 5, 9, 10])).toBe('1:3,5,9:10');
    for (const bad of [[], [0], [-1], [1.5], [2 ** 32], ['1'], 'x']) {
      expect(() => normalizeUids(bad as number[])).toThrow(EmailError);
    }
  });

  it('validates folder paths', () => {
    expect(validateFolderPath('Projekte/Ärger')).toBe('Projekte/Ärger');
    for (const bad of ['', 'a\r\nb', 'a\0', 'x'.repeat(256), 'a b', 5]) {
      expect(() => validateFolderPath(bad)).toThrow(EmailError);
    }
  });

  it('validates flags', () => {
    expect(normalizeFlags(['\\seen', '$Forwarded', 'Work_1', '\\Flagged'])).toEqual([
      '\\Seen',
      '$Forwarded',
      'Work_1',
      '\\Flagged',
    ]);
    for (const bad of [
      ['\\Deleted'],
      ['\\Recent'],
      ['\\Bogus'],
      ['a b'],
      ['a)'],
      ['x'.repeat(65)],
      ['ä'],
      [1],
    ]) {
      expect(() => normalizeFlags(bad), JSON.stringify(bad)).toThrow(EmailError);
    }
  });

  it('translates search queries into values only', () => {
    expect(
      toImapSearch({
        seen: false,
        from: 'alice"; DELETE',
        since: '2025-01-01',
        header: { 'List-Id': '', 'X-Tag': 'a' },
        uids: [3, 1, 2],
        or: [{ subject: 'a' }, { subject: 'b' }],
        not: { flagged: true },
      }),
    ).toEqual({
      seen: false,
      from: 'alice"; DELETE',
      since: new Date('2025-01-01'),
      header: { 'List-Id': true, 'X-Tag': 'a' },
      uid: '1:3',
      or: [{ subject: 'a' }, { subject: 'b' }],
      not: { flagged: true },
    });
    expect(toImapSearch({})).toEqual({ all: true });
    for (const bad of [
      { from: 'a\r\nb' },
      { subject: 'x'.repeat(201) },
      { since: 'not a date' },
      { header: { 'Bad Name': 'x' } },
      { or: [{ seen: true }] },
      { larger: -1 },
      { seen: 'yes' },
    ]) {
      expect(() => toImapSearch(bad as never), JSON.stringify(bad)).toThrow(EmailError);
    }
  });

  it('parses References and detects attachments', () => {
    expect(
      parseReferences(Buffer.from('References: <a@x.example>\r\n <b@y.example> junk\r\n\r\n')),
    ).toEqual(['<a@x.example>', '<b@y.example>']);
    expect(
      hasAttachments({
        type: 'multipart/mixed',
        childNodes: [{ type: 'text/plain' }, { type: 'application/pdf' }],
      }),
    ).toBe(true);
    expect(
      hasAttachments({
        type: 'multipart/related',
        childNodes: [{ type: 'text/html' }, { type: 'image/png', id: '<c1>' }],
      }),
    ).toBe(false);
    expect(
      hasAttachments({
        type: 'multipart/mixed',
        childNodes: [{ type: 'text/plain', disposition: 'attachment' }],
      }),
    ).toBe(true);
    expect(
      hasAttachments({
        type: 'multipart/alternative',
        childNodes: [{ type: 'text/plain' }, { type: 'text/html' }],
      }),
    ).toBe(false);
  });
});

describe('construction and secrets', () => {
  let fake: FakeMail;
  beforeAll(async () => {
    fake = await startFakeMail({ certificates: certs, seed: false });
  });
  afterAll(() => fake.close());

  it('validates the configuration again', () => {
    const { config, tls } = fakeInstance(fake);
    for (const bad of [
      { imapHost: 'imap.example.com/x' },
      { imapPort: 0 },
      { imapSecurity: 'none' },
      { fromAddress: 'nope' },
    ]) {
      expect(
        () =>
          new EmailClient({ config: { ...config, ...bad } as never, password: FAKE_PASSWORD, tls }),
        JSON.stringify(bad),
      ).toThrow(EmailError);
    }
    expect(() => new EmailClient({ config, password: 'a\nb', tls })).toThrow(/password/);
    expect(
      () =>
        new EmailClient({
          config: { ...config, allowedRecipients: 'example.com, not valid@' },
          password: 'x',
          tls,
        }),
    ).toThrow(EmailError);
  });

  it('parses allowed recipients and reports whether sending is configured', () => {
    const { config, tls } = fakeInstance(fake);
    const c = new EmailClient({
      config: { ...config, allowedRecipients: 'Example.com, bob@example.org' },
      password: 'x',
      tls,
    });
    expect(c.allowedRecipients).toEqual([
      { kind: 'domain', value: 'example.com' },
      { kind: 'address', value: 'bob@example.org' },
    ]);
    expect(c.sendingConfigured).toBe(true);
    const { smtpHost: _, ...noSmtp } = config;
    expect(new EmailClient({ config: noSmtp, password: 'x', tls }).sendingConfigured).toBe(false);
    expect(new EmailClient({ config, password: 'x', tls }).allowedRecipients).toBeUndefined();
  });

  it('never prints the password', () => {
    const c = createFakeClient(fake);
    expectNoSecret(JSON.stringify(c));
    expectNoSecret(inspect(c, { depth: 10, showHidden: true }));
    expectNoSecret(String(c));
    expect(JSON.stringify(c)).toContain('imapHost');
  });
});

describe('IMAP reads', () => {
  let fake: FakeMail;
  let client: EmailClient;
  beforeAll(async () => {
    fake = await startFakeMail({ certificates: certs });
    client = createFakeClient(fake);
  });
  afterAll(async () => {
    await client.close();
    await fake.close();
  });

  it('lists folders with special use and counts', async () => {
    const folders = await client.listFolders({ withCounts: true });
    const byPath = Object.fromEntries(folders.map((f) => [f.path, f]));
    expect(Object.keys(byPath)).toEqual(
      expect.arrayContaining([
        'INBOX',
        'Sent',
        'Drafts',
        'Trash',
        'Junk',
        'Archive',
        'Projects',
        'Projects/Alpha',
        'Empty',
      ]),
    );
    expect(byPath.INBOX).toMatchObject({ special_use: 'inbox', messages: 10, no_select: false });
    expect(byPath.Sent).toMatchObject({ special_use: 'sent', messages: 2 });
    expect(byPath.Projects).toMatchObject({ has_children: true, messages: 3 });
    expect(byPath['Projects/Alpha']).toMatchObject({
      parent_path: 'Projects',
      name: 'Alpha',
      delimiter: '/',
    });
    expect((await client.listFolders())[0]).not.toHaveProperty('messages');
  });

  it('reports folder status and refuses unknown folders', async () => {
    const status = await client.folderStatus('INBOX');
    expect(status).toMatchObject({ path: 'INBOX', messages: 10 });
    expect(status.uid_validity).toMatch(/^\d+$/);
    expect(status.uid_next).toBeGreaterThan(10);
    expect((await emailError(client.folderStatus('Nope'))).code).toBe('not_found');
    expect((await emailError(client.folderStatus('bad\r\npath'))).code).toBe('invalid_argument');
  });

  it('finds special folders', async () => {
    expect(await client.specialFolder('sent')).toBe('Sent');
    expect(await client.specialFolder('drafts')).toBe('Drafts');
    expect(await client.specialFolder('trash')).toBe('Trash');
    expect(await client.specialFolder('junk')).toBe('Junk');
    expect(await client.specialFolder('archive')).toBe('Archive');
  });

  it('searches with criteria, ascending, including non-ASCII text', async () => {
    const unseen = await client.search('INBOX', { seen: false });
    expect(unseen.uids).toEqual([...unseen.uids].sort((a, b) => a - b));
    expect(unseen.uid_validity).toMatch(/^\d+$/);
    expect((await client.search('INBOX', { subject: 'Grüße' })).uids).toEqual([SEED.unicode.uid]);
    expect((await client.search('INBOX', { subject: 'Quarterly' })).uids).toEqual([SEED.plain.uid]);
    expect((await client.search('INBOX', { flagged: true })).uids).toContain(SEED.flagged.uid);
    expect((await client.search('INBOX', { uids: [1, 2, 999] })).uids).toEqual([1, 2]);
    expect((await client.search('Empty', {})).uids).toEqual([]);
    expect((await emailError(client.search('Nope', {}))).code).toBe('not_found');
  });

  it('fetches summaries with envelope, references and attachment presence', async () => {
    const { messages, uid_validity } = await client.fetchSummaries('INBOX', [
      SEED.threadLast.uid,
      SEED.attachments.uid,
      SEED.plain.uid,
      999,
    ]);
    expect(uid_validity).toMatch(/^\d+$/);
    expect(messages.map((m) => m.uid)).toEqual([
      SEED.plain.uid,
      SEED.attachments.uid,
      SEED.threadLast.uid,
    ]);
    const [plain, attach, last] = messages;
    expect(plain).toMatchObject({
      subject: SEED.plain.subject,
      message_id: SEED.plain.messageId,
      has_attachments: false,
    });
    expect(plain!.from[0]!.address).toMatch(/@/);
    expect(plain!.internal_date).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(plain!.size).toBeGreaterThan(0);
    expect(attach!.has_attachments).toBe(true);
    expect(last!.in_reply_to).toBe(SEED.threadReply.messageId);
    expect(last!.references).toEqual([SEED.threadRoot.messageId, SEED.threadReply.messageId]);
    const unicode = (await client.fetchSummaries('INBOX', [SEED.unicode.uid])).messages[0]!;
    expect(unicode.subject).toBe(SEED.unicode.subject);
  });

  it('fetches the source and refuses large or unknown messages without downloading', async () => {
    const { source, summary } = await client.fetchSource('INBOX', SEED.plain.uid);
    expect(source.toString('utf8')).toContain(SEED.plain.messageId);
    expect(summary.uid).toBe(SEED.plain.uid);
    const big = await emailError(
      client.fetchSource('INBOX', SEED.large.uid, { maxBytes: 100_000 }),
    );
    expect(big.code).toBe('too_large');
    expect(big.details).toMatchObject({ limit: 100_000 });
    expect(big.details?.size).toBeGreaterThan(100_000);
    expect((await emailError(client.fetchSource('INBOX', 999))).code).toBe('not_found');
  });

  it('reports IMAP capabilities', async () => {
    const info = await client.imapInfo();
    expect(info).toMatchObject({ move: true, uidplus: true, special_use: true });
    expect(info.capabilities).toContain('IMAP4REV1');
  });
});

describe('IMAP writes', () => {
  it('sets and clears flags and refuses forbidden ones', async () => {
    const { client, fake } = await setup();
    const result = await client.setFlags('INBOX', [SEED.plain.uid, 999], {
      add: ['\\Flagged', '$Work'],
      remove: ['\\Seen'],
    });
    expect(result).toEqual({ updated: [SEED.plain.uid], missing: [999] });
    const msg = fake.store.messages('INBOX').find((m) => m.uid === SEED.plain.uid)!;
    expect([...msg.flags]).toEqual(expect.arrayContaining(['\\Flagged', '$Work']));
    expect(msg.flags.has('\\Seen')).toBe(false);
    for (const change of [
      { add: ['\\Deleted'] },
      { remove: ['\\Recent'] },
      { add: ['bad flag'] },
      {},
      { add: ['a'], remove: ['a'] },
    ]) {
      expect(
        (await emailError(client.setFlags('INBOX', [1], change))).code,
        JSON.stringify(change),
      ).toBe('invalid_argument');
    }
  });

  it('copies and moves with a UID map', async () => {
    const { client, fake } = await setup();
    const copied = await client.copyMessages('INBOX', [SEED.plain.uid], 'Projects');
    expect(copied.copied).toBe(1);
    expect(copied.uid_map?.[SEED.plain.uid]).toBeGreaterThan(0);
    const moved = await client.moveMessages('INBOX', [SEED.alternative.uid, 999], 'Archive');
    expect(moved).toMatchObject({ moved: 1, missing: [999] });
    expect(fake.store.messages('INBOX').some((m) => m.uid === SEED.alternative.uid)).toBe(false);
    expect(fake.store.messages('Archive')).toHaveLength(1);
    expect((await emailError(client.moveMessages('INBOX', [1], 'Nope'))).code).toBe('not_found');
    expect((await emailError(client.moveMessages('INBOX', [999], 'Archive'))).code).toBe(
      'not_found',
    );
    expect((await emailError(client.moveMessages('INBOX', [1], 'INBOX'))).code).toBe(
      'invalid_argument',
    );
  });

  it('deletes only the requested messages with UIDPLUS', async () => {
    const { client, fake } = await setup();
    const other = fake.store.messages('INBOX').find((m) => m.uid === SEED.html.uid)!;
    other.flags.add('\\Deleted');
    expect(await client.deleteMessages('INBOX', [SEED.plain.uid, 999])).toEqual({
      deleted: 1,
      missing: [999],
    });
    const uids = fake.store.messages('INBOX').map((m) => m.uid);
    expect(uids).not.toContain(SEED.plain.uid);
    expect(uids).toContain(SEED.html.uid);
    expect(fake.stats.imapCommands).toContain('UID EXPUNGE');
  });

  it('refuses delete and fallback move without UIDPLUS when other messages are flagged \\Deleted', async () => {
    const { client, fake } = await setup({ imapCapabilities: { uidplus: false, move: false } });
    const other = fake.store.messages('INBOX').find((m) => m.uid === SEED.html.uid)!;
    other.flags.add('\\Deleted');
    const del = await emailError(client.deleteMessages('INBOX', [SEED.plain.uid]));
    expect(del.code).toBe('failed_precondition');
    const mv = await emailError(client.moveMessages('INBOX', [SEED.plain.uid], 'Archive'));
    expect(mv.code).toBe('failed_precondition');
    expect(fake.store.messages('INBOX')).toHaveLength(10);
    expect(fake.stats.imapCommands).not.toContain('EXPUNGE');

    other.flags.delete('\\Deleted');
    expect(await client.deleteMessages('INBOX', [SEED.plain.uid])).toMatchObject({ deleted: 1 });
    const moved = await client.moveMessages('INBOX', [SEED.alternative.uid], 'Archive');
    expect(moved.moved).toBe(1);
    expect(fake.store.messages('INBOX').map((m) => m.uid)).not.toContain(SEED.alternative.uid);
    expect(fake.store.messages('INBOX')).toHaveLength(8);
  });

  it('moves with UIDPLUS but without MOVE', async () => {
    const { client, fake } = await setup({ imapCapabilities: { move: false } });
    fake.store
      .messages('INBOX')
      .find((m) => m.uid === SEED.html.uid)!
      .flags.add('\\Deleted');
    const moved = await client.moveMessages('INBOX', [SEED.plain.uid], 'Archive');
    expect(moved.moved).toBe(1);
    expect(fake.store.messages('INBOX').map((m) => m.uid)).toContain(SEED.html.uid);
  });

  it('appends and reads back a message, also into non-ASCII folders', async () => {
    const { client } = await setup();
    const raw = await buildRawMessage({
      subject: 'Entwurf – Grüße',
      text: 'Hallo',
      messageId: '<draft-1@example.test>',
    });
    const created = await client.createFolder('Entwürfe ✓');
    expect(created).toEqual({ path: 'Entwürfe ✓', created: true });
    const stored = await client.appendMessage('Entwürfe ✓', raw, {
      flags: ['\\Draft', '\\Seen'],
      date: new Date('2025-02-03T04:05:06Z'),
    });
    expect(stored.uid).toBe(1);
    expect(stored.uid_validity).toMatch(/^\d+$/);
    const { source, summary } = await client.fetchSource('Entwürfe ✓', stored.uid!);
    expect(source.equals(raw)).toBe(true);
    expect(summary.flags).toEqual(expect.arrayContaining(['\\Draft', '\\Seen']));
    expect(summary.subject).toBe('Entwurf – Grüße');
    expect(summary.internal_date).toBe('2025-02-03T04:05:06.000Z');
    expect((await client.search('Entwürfe ✓', { subject: 'Grüße' })).uids).toEqual([1]);
    expect(
      (await emailError(client.appendMessage('INBOX', raw, { flags: ['\\Deleted'] }))).code,
    ).toBe('invalid_argument');
    expect((await emailError(client.appendMessage('Nope', raw))).code).toBe('not_found');
  });

  it('creates and deletes folders', async () => {
    const { client, fake } = await setup();
    expect((await emailError(client.createFolder('Projects'))).code).toBe('conflict');
    await client.createFolder('Tmp');
    expect(await client.specialFolder('sent')).toBe('Sent');
    expect((await client.listFolders()).map((f) => f.path)).toContain('Tmp');
    await client.deleteFolder('Tmp');
    expect(fake.store.folder('Tmp')).toBeUndefined();
    expect((await client.listFolders()).map((f) => f.path)).not.toContain('Tmp');
    expect((await emailError(client.deleteFolder('Tmp'))).code).toBe('not_found');
    expect((await emailError(client.deleteFolder('inbox'))).code).toBe('failed_precondition');
  });

  it('maps injected server refusals', async () => {
    const { client, fake } = await setup();
    fake.inject({
      protocol: 'imap',
      command: 'APPEND',
      respond: { status: 'NO', code: 'OVERQUOTA', text: 'Quota exceeded' },
    });
    const raw = Buffer.from('Subject: x\r\n\r\ny\r\n');
    const quota = await emailError(client.appendMessage('INBOX', raw));
    expect(quota.code).toBe('quota_exceeded');
    expect(quota.message).toContain('Quota exceeded');
    fake.inject({
      protocol: 'imap',
      command: 'UID STORE',
      respond: { status: 'NO', code: 'NOPERM', text: 'Not allowed' },
    });
    expect((await emailError(client.setFlags('INBOX', [1], { add: ['\\Seen'] }))).code).toBe(
      'permission_denied',
    );
    fake.inject({
      protocol: 'imap',
      command: 'UID COPY',
      respond: { status: 'NO', code: 'INUSE', text: 'Busy' },
    });
    const busy = await emailError(client.copyMessages('INBOX', [1], 'Archive'));
    expect(busy).toMatchObject({ code: 'unavailable', retryable: true });
    // still usable afterwards
    expect((await client.folderStatus('INBOX')).messages).toBe(10);
  });
});

describe('special folders without SPECIAL-USE', () => {
  it('falls back to well-known names and honours configured folders', async () => {
    const { client, fake } = await setup({ imapCapabilities: { specialUse: false }, seed: false });
    fake.store.createFolder('INBOX.Sent Items');
    fake.store.createFolder('Entwürfe');
    expect(await client.specialFolder('sent')).toBe('INBOX.Sent Items');
    expect(await client.specialFolder('junk')).toBeUndefined();
    const configured = createFakeClient(fake, {
      config: { draftsFolder: 'Entwürfe', sentFolder: 'Missing' },
    });
    clients.push(configured);
    expect(await configured.specialFolder('drafts')).toBe('Entwürfe');
    expect((await emailError(configured.specialFolder('sent'))).code).toBe('failed_precondition');
  });
});

describe('SMTP', () => {
  const raw = (to = 'alice@example.com') =>
    Buffer.from(
      `From: Test Assistant <${FAKE_USER}>\r\nTo: ${to}\r\nSubject: Hello\r\nMessage-ID: <m1@example.test>\r\n\r\nHi there.\r\n.leading dot\r\n`,
    );

  it('sends the raw bytes with an explicit envelope (Bcc only in the envelope)', async () => {
    const { client, fake } = await setup({ seed: false });
    const message = raw();
    const result = await client.sendRaw(
      { from: FAKE_USER, to: ['alice@example.com', 'hidden@example.org'] },
      message,
    );
    expect(result.accepted).toEqual(['alice@example.com', 'hidden@example.org']);
    expect(result.rejected).toEqual([]);
    expect(result.response).toMatch(/^250/);
    expect(fake.deliveries).toHaveLength(1);
    const d = fake.deliveries[0]!;
    expect(d.from).toBe(FAKE_USER);
    expect(d.to).toEqual(['alice@example.com', 'hidden@example.org']);
    expect(d.raw.equals(message)).toBe(true);
    expect(d.raw.toString()).not.toContain('hidden@example.org');
  });

  it('verifies without sending (no MAIL FROM) and reports SIZE and extensions', async () => {
    const { client, fake } = await setup({ seed: false, smtpCapabilities: { sizeLimit: 12345 } });
    const info = await client.verifySmtp();
    expect(info.size_limit).toBe(12345);
    expect(info.extensions).toContain('AUTH');
    expect(info.auth_methods).toContain('PLAIN');
    expect(fake.deliveries).toHaveLength(0);
    fake.inject({
      protocol: 'smtp',
      stage: 'mail',
      code: 550,
      message: 'MAIL FROM must not be used',
    });
    await client.verifySmtp();
  });

  it('sends to nobody when one recipient is rejected', async () => {
    const { client, fake } = await setup({ seed: false });
    fake.inject({
      protocol: 'smtp',
      stage: 'rcpt',
      rcpt: 'bad@example.com',
      code: 550,
      message: '5.1.1 No such user',
    });
    const err = await emailError(
      client.sendRaw(
        { from: FAKE_USER, to: ['alice@example.com', 'bad@example.com', 'carol@example.org'] },
        raw(),
      ),
    );
    expect(err.code).toBe('recipient_rejected');
    expect(err.details).toMatchObject({
      rejected: ['bad@example.com'],
      accepted: ['alice@example.com', 'carol@example.org'],
    });
    expect(err.status).toBe(550);
    expect(err.retryable).toBe(false);
    expect(fake.deliveries).toHaveLength(0);
    // the server keeps working for the next send
    await client.sendRaw({ from: FAKE_USER, to: ['alice@example.com'] }, raw());
    expect(fake.deliveries).toHaveLength(1);
  });

  it('reports a fully rejected envelope', async () => {
    const { client, fake } = await setup({ seed: false });
    fake.inject({
      protocol: 'smtp',
      stage: 'rcpt',
      code: 550,
      message: '5.1.1 No such user',
      times: 5,
    });
    const err = await emailError(
      client.sendRaw({ from: FAKE_USER, to: ['a@example.com', 'b@example.com'] }, raw()),
    );
    expect(err.code).toBe('recipient_rejected');
    expect(fake.deliveries).toHaveLength(0);
  });

  it('refuses messages above the SIZE limit before MAIL FROM', async () => {
    const { client, fake } = await setup({ seed: false, smtpCapabilities: { sizeLimit: 100 } });
    fake.inject({ protocol: 'smtp', stage: 'mail', drop: true });
    const err = await emailError(
      client.sendRaw({ from: FAKE_USER, to: ['a@example.com'] }, Buffer.alloc(500, 'a')),
    );
    expect(err.code).toBe('too_large');
    expect(err.details).toMatchObject({ size: 500, limit: 100 });
    expect(fake.deliveries).toHaveLength(0);
  });

  it('reports a lost connection after the data as delivery_uncertain', async () => {
    const { client, fake } = await setup({ seed: false });
    fake.inject({ protocol: 'smtp', stage: 'data', drop: true });
    const err = await emailError(client.sendRaw({ from: FAKE_USER, to: ['a@example.com'] }, raw()));
    expect(err).toMatchObject({ code: 'delivery_uncertain', retryable: false });
  });

  it('maps server refusals at MAIL and DATA', async () => {
    const { client, fake } = await setup({ seed: false });
    fake.inject({ protocol: 'smtp', stage: 'mail', code: 421, message: '4.3.2 Try again later' });
    expect(
      await emailError(client.sendRaw({ from: FAKE_USER, to: ['a@example.com'] }, raw())),
    ).toMatchObject({
      code: 'unavailable',
      retryable: true,
    });
    fake.inject({
      protocol: 'smtp',
      stage: 'data',
      code: 554,
      message: '5.7.1 Message rejected as spam',
    });
    expect(
      (await emailError(client.sendRaw({ from: FAKE_USER, to: ['a@example.com'] }, raw()))).code,
    ).toBe('permission_denied');
    expect(fake.deliveries).toHaveLength(0);
  });

  it('validates the envelope and refuses when SMTP is not configured', async () => {
    const { client, fake } = await setup({ seed: false });
    for (const env of [
      { from: 'other@example.com', to: ['a@example.com'] },
      { from: FAKE_USER, to: [] },
      { from: FAKE_USER, to: ['a@example.com>\r\nRCPT TO:<b@example.com'] },
      { from: FAKE_USER, to: ['Name <a@example.com>'] },
      { from: FAKE_USER, to: Array.from({ length: 21 }, (_, i) => `u${i}@example.com`) },
    ]) {
      expect((await emailError(client.sendRaw(env, raw()))).code, JSON.stringify(env)).toBe(
        'invalid_argument',
      );
    }
    expect(fake.stats.smtpConnections).toBe(0);
    const { smtpHost: _, ...noSmtp } = fakeInstance(fake).config;
    const c = new EmailClient({ config: noSmtp, password: FAKE_PASSWORD, tls: fake.tls() });
    clients.push(c);
    expect((await emailError(c.verifySmtp())).code).toBe('failed_precondition');
    expect(
      (await emailError(c.sendRaw({ from: FAKE_USER, to: ['a@example.com'] }, raw()))).code,
    ).toBe('failed_precondition');
  });

  it('times out and honours abort', async () => {
    const { client, fake } = await setup({ seed: false }, { sendTimeoutMs: 600 });
    fake.inject({ protocol: 'smtp', stage: 'mail', delayMs: 2_000 });
    expect(
      (await emailError(client.sendRaw({ from: FAKE_USER, to: ['a@example.com'] }, raw()))).code,
    ).toBe('timeout');
    const ac = new AbortController();
    fake.inject({ protocol: 'smtp', stage: 'auth', delayMs: 2_000 });
    setTimeout(() => ac.abort(), 100);
    expect((await emailError(client.verifySmtp({ signal: ac.signal }))).code).toBe('cancelled');
    await client.verifySmtp();
  });
});

describe('connection management', () => {
  it('times out an operation and stays usable', async () => {
    const { client, fake } = await setup({}, { operationTimeoutMs: 700 });
    fake.inject({ protocol: 'imap', command: 'UID SEARCH', delayMs: 2_000 });
    const err = await emailError(client.search('INBOX', {}));
    expect(err).toMatchObject({ code: 'timeout', retryable: true });
    expect((await client.search('INBOX', {})).uids).toHaveLength(10);
    expect(fake.stats.imapConnections).toBe(2);
  });

  it('cancels a running operation on abort and a queued one before it starts', async () => {
    const { client, fake } = await setup();
    await client.imapInfo();
    fake.inject({ protocol: 'imap', command: 'UID SEARCH', delayMs: 800 });
    const running = new AbortController();
    const first = client.search('INBOX', {}, { signal: running.signal });
    const queued = new AbortController();
    const second = client.folderStatus('INBOX', { signal: queued.signal });
    const third = client.listFolders();
    setTimeout(() => {
      queued.abort();
      running.abort();
    }, 100);
    expect((await emailError(first)).code).toBe('cancelled');
    expect((await emailError(second)).code).toBe('cancelled');
    expect((await third).length).toBeGreaterThan(5);
    expect(fake.stats.imapCommands).not.toContain('STATUS');
    const already = new AbortController();
    already.abort();
    expect((await emailError(client.imapInfo({ signal: already.signal }))).code).toBe('cancelled');
  });

  it('closes an idle connection and reconnects transparently', async () => {
    const { client, fake } = await setup({}, { idleCloseMs: 150 });
    await client.folderStatus('INBOX');
    await client.folderStatus('INBOX');
    expect(fake.stats.imapConnections).toBe(1);
    await new Promise((r) => setTimeout(r, 400));
    expect(fake.stats.imapCommands).toContain('LOGOUT');
    await client.folderStatus('INBOX');
    expect(fake.stats.imapConnections).toBe(2);
  });

  it('reconnects after the server drops the connection', async () => {
    const { client, fake } = await setup();
    await client.folderStatus('INBOX');
    fake.inject({ protocol: 'imap', command: 'STATUS', drop: true });
    expect((await emailError(client.folderStatus('INBOX'))).code).toBe('unavailable');
    expect((await client.folderStatus('INBOX')).messages).toBe(10);
    fake.inject({ protocol: 'imap', command: 'STATUS', bye: 'Server shutting down' });
    expect((await emailError(client.folderStatus('INBOX'))).code).toBe('unavailable');
    expect((await client.folderStatus('INBOX')).messages).toBe(10);
  });

  it('serializes concurrent calls on one connection', async () => {
    const { client, fake } = await setup();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        i % 2
          ? client.search('INBOX', { seen: false })
          : client.fetchSummaries('Projects', [1, 2, 3]),
      ),
    );
    expect(results).toHaveLength(10);
    expect(fake.stats.imapConnections).toBe(1);
  });

  it('closes cleanly and refuses calls afterwards', async () => {
    const before = process
      .getActiveResourcesInfo()
      .filter((r) => r === 'TLSWrap' || r === 'TCPSocketWrap').length;
    const { client, fake } = await setup();
    await client.folderStatus('INBOX');
    await client.close();
    expect(fake.stats.imapCommands.at(-1)).toBe('LOGOUT');
    expect((await emailError(client.folderStatus('INBOX'))).code).toBe('failed_precondition');
    await client.close();
    await new Promise((r) => setTimeout(r, 100));
    const after = process
      .getActiveResourcesInfo()
      .filter((r) => r === 'TLSWrap' || r === 'TCPSocketWrap').length;
    expect(after).toBeLessThanOrEqual(before);
  });

  it('reports unreachable servers as unavailable', async () => {
    const { fake } = await setup({ seed: false });
    const c = createFakeClient(fake, { config: { imapPort: 1, smtpPort: 1 } });
    clients.push(c);
    const imap = await emailError(c.imapInfo());
    expect(imap).toMatchObject({ code: 'unavailable', retryable: true });
    expect(imap.message).toBe('Could not reach the IMAP server (ECONNREFUSED).');
    const smtp = await emailError(c.verifySmtp());
    expect(smtp.message).toBe('Could not reach the SMTP server (ECONNREFUSED).');
  });
});

describe('the password never leaks', () => {
  it('on a wrong password, injected errors and in logs', async () => {
    const { fake } = await setup({ seed: false });
    const log = recordingLogger();
    const instance = fakeInstance(fake);
    const wrong = new EmailClient({
      config: instance.config,
      password: `${FAKE_PASSWORD}-wrong`,
      tls: instance.tls,
      operationTimeoutMs: 5_000,
    });
    clients.push(wrong);
    const imap = await emailError(wrong.imapInfo({ log }));
    expect(imap.code).toBe('unauthenticated');
    expect(imap.message).toBe(
      'The IMAP server rejected the username or password. An administrator has to check the instance credentials.',
    );
    const smtp = await emailError(wrong.verifySmtp({ log }));
    expect(smtp.code).toBe('unauthenticated');
    for (const e of [imap, smtp]) {
      expectNoSecret(e);
      expect(JSON.stringify(e)).not.toContain('-wrong');
    }

    const client = createFakeClient(fake);
    clients.push(client);
    fake.inject({
      protocol: 'imap',
      command: 'LOGIN',
      respond: {
        status: 'NO',
        text: `Bad login ${FAKE_PASSWORD} ${b64(`\0${FAKE_USER}\0${FAKE_PASSWORD}`)}`,
      },
    });
    const injected = await emailError(client.imapInfo({ log }));
    expectNoSecret(injected);
    await client.imapInfo({ log });
    fake.inject({
      protocol: 'imap',
      command: 'LIST',
      respond: { status: 'BAD', text: `echo ${FAKE_PASSWORD}` },
    });
    const listErr = await emailError(client.listFolders({ log }));
    expectNoSecret(listErr);
    fake.inject({
      protocol: 'smtp',
      stage: 'auth',
      code: 535,
      message: `5.7.8 bad ${FAKE_PASSWORD}`,
    });
    expectNoSecret(await emailError(client.verifySmtp({ log })));
    fake.inject({
      protocol: 'smtp',
      stage: 'data',
      code: 554,
      message: `5.7.1 ${b64(FAKE_PASSWORD)}`,
    });
    expectNoSecret(
      await emailError(
        client.sendRaw(
          { from: FAKE_USER, to: ['a@example.com'] },
          Buffer.from('Subject: x\r\n\r\ny\r\n'),
          { log },
        ),
      ),
    );

    expect(log.entries.length).toBeGreaterThan(0);
    expectNoSecret(log.entries);
    for (const entry of log.entries) {
      expect(Object.keys(entry.fields ?? {}).sort()).toEqual([
        'ms',
        'operation',
        'outcome',
        'protocol',
      ]);
    }
  });
});
