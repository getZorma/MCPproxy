import net from 'node:net';
import tls from 'node:tls';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FAKE_PASSWORD, FAKE_USER, SEED, buildRawMessage, startFakeMail } from './fake-mail.ts';
import type { FakeMail, FakeMailOptions } from './fake-mail.ts';

const open: { fake?: FakeMail; clients: ImapFlow[] } = { clients: [] };

async function start(options: FakeMailOptions = {}): Promise<FakeMail> {
  const fake = await startFakeMail(options);
  open.fake = fake;
  return fake;
}

function imap(fake: FakeMail, overrides: Partial<ConstructorParameters<typeof ImapFlow>[0]> = {}) {
  const client = new ImapFlow({
    host: fake.imap.host,
    port: fake.imap.port,
    secure: fake.imap.security === 'tls',
    auth: { user: FAKE_USER, pass: FAKE_PASSWORD },
    tls: { ca: fake.caPem },
    logger: false,
    disableAutoIdle: true,
    ...overrides,
  });
  client.on('error', () => undefined);
  open.clients.push(client);
  return client;
}

/** Sends an arbitrary command through imapflow's internal `exec` (not part of its public types). */
function rawCommand(client: ImapFlow, command: string, attributes: unknown[]): Promise<unknown> {
  return (client as unknown as { exec(c: string, a: unknown[]): Promise<unknown> }).exec(
    command,
    attributes,
  );
}

async function withInbox<T>(client: ImapFlow, fn: () => Promise<T>, folder = 'INBOX'): Promise<T> {
  const lock = await client.getMailboxLock(folder);
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

function smtp(fake: FakeMail, overrides: Record<string, unknown> = {}) {
  const server = fake.smtp!;
  return nodemailer.createTransport({
    host: server.host,
    port: server.port,
    secure: server.security === 'tls',
    requireTLS: server.security === 'starttls',
    auth: { user: FAKE_USER, pass: FAKE_PASSWORD },
    tls: { ca: fake.smtpCertificates.ca.certPem },
    ...overrides,
  });
}

/** Sends `request` once the greeting arrived and returns everything received up to `until`. */
function exchange(socket: net.Socket, request: string, until: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let received = '';
    let sent = false;
    socket.on('error', reject);
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString();
      if (!sent && received.includes('\r\n')) {
        sent = true;
        socket.write(request);
      } else if (sent && received.includes(`\r\n${until}`)) resolve(received);
    });
  });
}

afterEach(async () => {
  for (const client of open.clients.splice(0)) client.close();
  await open.fake?.close();
  open.fake = undefined;
});

describe('imap: connection and authentication', () => {
  it('logs in over implicit TLS', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    expect(client.usable).toBe(true);
    expect(client.capabilities.has('MOVE')).toBe(true);
    expect(client.capabilities.has('UIDPLUS')).toBe(true);
    expect(client.capabilities.has('IMAP4rev2')).toBe(false);
    expect(client.capabilities.has('CONDSTORE')).toBe(false);
    await client.logout();
    expect(fake.stats.imapLogins).toEqual([{ user: FAKE_USER, ok: true, secure: true }]);
    expect(fake.stats.imapCommands).toContain('LOGOUT');
  });

  it('works with imapflow defaults (auto-idle falls back to polling)', async () => {
    const fake = await start();
    const client = imap(fake, { disableAutoIdle: false });
    await client.connect();
    await withInbox(client, async () => {
      expect(await client.search({ all: true }, { uid: true })).toHaveLength(10);
    });
    await client.logout();
    expect(fake.stats.imapCommands).not.toContain('IDLE');
  });

  it('upgrades with STARTTLS before sending credentials', async () => {
    const fake = await start({ imapSecurity: 'starttls' });
    const client = imap(fake, { doSTARTTLS: true });
    await client.connect();
    expect(client.usable).toBe(true);
    await client.logout();
    expect(fake.stats.imapLogins).toEqual([{ user: FAKE_USER, ok: true, secure: true }]);
    const commands = fake.stats.imapCommands;
    expect(commands.indexOf('STARTTLS')).toBeGreaterThanOrEqual(0);
    expect(commands.indexOf('STARTTLS')).toBeLessThan(
      Math.max(commands.indexOf('LOGIN'), commands.indexOf('AUTHENTICATE')),
    );
  });

  it('lets a client refuse a server without STARTTLS before it sends credentials', async () => {
    const fake = await start({ imapSecurity: 'starttls', imapCapabilities: { starttls: false } });
    const client = imap(fake, { doSTARTTLS: false });
    await expect(client.connect()).rejects.toThrow();
    expect(fake.stats.credentialsSeen).toBe(false);
    expect(fake.stats.imapLogins).toEqual([]);
  });

  it('refuses a plaintext LOGIN and records that credentials were sent', async () => {
    const fake = await start({ imapSecurity: 'starttls' });
    const socket = net.connect({ host: fake.imap.host, port: fake.imap.port });
    const answer = await exchange(socket, 'a1 LOGIN someone secret\r\n', 'a1 ');
    socket.destroy();
    expect(answer).toContain('a1 NO [PRIVACYREQUIRED]');
    expect(fake.stats.credentialsSeen).toBe(true);
    expect(fake.stats.imapLogins).toEqual([{ user: 'someone', ok: false, secure: false }]);
    expect(JSON.stringify(fake.stats)).not.toContain('secret');
  });

  it('accepts plaintext login when loginDisabledBeforeTls is off', async () => {
    const fake = await start({
      imapSecurity: 'starttls',
      imapCapabilities: { starttls: false, loginDisabledBeforeTls: false },
    });
    const client = imap(fake, { doSTARTTLS: false });
    await client.connect();
    expect(fake.stats.imapLogins).toEqual([{ user: FAKE_USER, ok: true, secure: false }]);
    await client.logout();
  });

  it('rejects a wrong password with AUTHENTICATIONFAILED', async () => {
    const fake = await start();
    const client = imap(fake, { auth: { user: FAKE_USER, pass: 'wrong' } });
    await expect(client.connect()).rejects.toMatchObject({ authenticationFailed: true });
    expect(fake.stats.imapLogins).toEqual([{ user: FAKE_USER, ok: false, secure: true }]);
    expect(fake.stats.credentialsSeen).toBe(true);
  });

  it('works without AUTH=PLAIN (LOGIN) and never leaks arguments into the command log', async () => {
    const fake = await start({ imapCapabilities: { authPlain: false } });
    const client = imap(fake);
    await client.connect();
    expect(fake.stats.imapCommands).toContain('LOGIN');
    expect(JSON.stringify(fake.stats)).not.toContain(FAKE_PASSWORD);
    await client.logout();
  });

  it('does not see credentials when the client only asks for CAPABILITY', async () => {
    const fake = await start();
    const socket = tls.connect({ host: fake.imap.host, port: fake.imap.port, ca: fake.caPem });
    const answer = await exchange(socket, 'a1 CAPABILITY\r\n', 'a1 OK');
    socket.destroy();
    expect(answer).toContain('* CAPABILITY IMAP4rev1');
    expect(answer).not.toContain('STARTTLS');
    expect(fake.stats.credentialsSeen).toBe(false);
    expect(fake.stats.imapLogins).toEqual([]);
    expect(fake.stats.imapCommands).toEqual(['CAPABILITY']);
  });

  it('offers STARTTLS and LOGINDISABLED on a plaintext listener', async () => {
    const fake = await start({ imapSecurity: 'starttls' });
    const socket = net.connect({ host: fake.imap.host, port: fake.imap.port });
    const answer = await exchange(socket, 'a1 CAPABILITY\r\n', 'a1 OK');
    socket.destroy();
    expect(answer).toContain('STARTTLS');
    expect(answer).toContain('LOGINDISABLED');
    expect(answer).not.toContain('AUTH=PLAIN');
    expect(fake.stats.credentialsSeen).toBe(false);
  });

  it('answers unknown commands with BAD', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    await expect(rawCommand(client, 'FROBNICATE', [])).rejects.toThrow();
    await client.logout();
  });
});

describe('imap: folders', () => {
  it('lists folders with special use, children and a non-ASCII folder', async () => {
    const fake = await start();
    fake.store.createFolder('Entwürfe-Archiv');
    const client = imap(fake);
    await client.connect();
    const folders = await client.list();
    const byPath = new Map(folders.map((f) => [f.path, f]));
    expect(byPath.get('Sent')?.specialUse).toBe('\\Sent');
    expect(byPath.get('Drafts')?.specialUse).toBe('\\Drafts');
    expect(byPath.get('Trash')?.specialUse).toBe('\\Trash');
    expect(byPath.get('Junk')?.specialUse).toBe('\\Junk');
    expect(byPath.get('Archive')?.specialUse).toBe('\\Archive');
    expect(byPath.get('Projects')?.flags.has('\\HasChildren')).toBe(true);
    expect(byPath.get('Projects/Alpha')?.parent).toEqual(['Projects']);
    expect(byPath.get('Projects/Alpha')?.delimiter).toBe('/');
    expect(byPath.get('Entwürfe-Archiv')?.name).toBe('Entwürfe-Archiv');
    expect(byPath.get('Empty')?.flags.has('\\HasNoChildren')).toBe(true);
    expect(folders.map((f) => f.path)).toContain('INBOX');
    await client.logout();
  });

  it('omits special-use attributes when SPECIAL-USE is off', async () => {
    const fake = await start({ imapCapabilities: { specialUse: false } });
    const client = imap(fake);
    await client.connect();
    expect(client.capabilities.has('SPECIAL-USE')).toBe(false);
    const folders = await client.list();
    expect(folders.find((f) => f.path === 'Archive')?.specialUseSource).not.toBe('extension');
    await client.logout();
  });

  it('reports STATUS', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    const status = await client.status('INBOX', {
      messages: true,
      unseen: true,
      uidNext: true,
      uidValidity: true,
    });
    expect(status).toMatchObject({ path: 'INBOX', messages: 10, uidNext: 11 });
    expect(status && status.unseen).toBe(5);
    expect(Number(status && status.uidValidity)).toBe(fake.store.folder('INBOX')!.uidValidity);
    expect(await client.status('Empty', { messages: true })).toMatchObject({ messages: 0 });
    await client.logout();
  });

  it('creates and deletes folders', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    const created = await client.mailboxCreate('Neu/Ünterordner');
    expect(created.created).toBe(true);
    expect(fake.store.folder('Neu/Ünterordner')).toBeDefined();
    expect(fake.store.folder('Neu')).toBeDefined();
    await expect(client.mailboxDelete('Does/Not/Exist')).rejects.toMatchObject({
      serverResponseCode: 'NONEXISTENT',
    });
    await expect(client.mailboxDelete('INBOX')).rejects.toThrow();
    await client.mailboxDelete('Neu/Ünterordner');
    expect(fake.store.folder('Neu/Ünterordner')).toBeUndefined();
    await client.logout();
  });

  it('selects folders and reports mailbox data', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    const lock = await client.getMailboxLock('Projects');
    expect(client.mailbox && client.mailbox.exists).toBe(3);
    expect(client.mailbox && client.mailbox.uidNext).toBe(4);
    expect(Number(client.mailbox && client.mailbox.uidValidity)).toBe(
      fake.store.folder('Projects')!.uidValidity,
    );
    lock.release();
    await expect(client.getMailboxLock('Nope')).rejects.toMatchObject({
      serverResponseCode: 'NONEXISTENT',
    });
    await client.logout();
  });
});

describe('imap: folder details', () => {
  it('lists with STATUS counts, closes mailboxes and honours read-only selection', async () => {
    const fake = await start();
    fake.store.createFolder('Archive 2025 "final"');
    const client = imap(fake);
    await client.connect();
    const folders = await client.list({ statusQuery: { messages: true, unseen: true } });
    const byPath = new Map(folders.map((f) => [f.path, f]));
    expect(byPath.get('INBOX')?.status).toMatchObject({ messages: 10, unseen: 5 });
    expect(byPath.get('Projects')?.status).toMatchObject({ messages: 3, unseen: 0 });
    expect(byPath.get('Empty')?.status).toMatchObject({ messages: 0 });
    expect(byPath.has('Archive 2025 "final"')).toBe(true);

    const lock = await client.getMailboxLock('INBOX', { readOnly: true });
    expect(client.mailbox && client.mailbox.readOnly).toBe(true);
    expect(await client.messageFlagsAdd('2', ['\\Seen'], { uid: true })).toBe(false);
    expect(fake.store.messages('INBOX')[1]!.flags.has('\\Seen')).toBe(false);
    lock.release();
    await client.mailboxOpen('Projects');
    await client.mailboxClose();
    expect(client.mailbox).toBe(false);
    await client.logout();
  });

  it('serves 8-bit headers and quoted display names with correct literals', async () => {
    const fake = await start({ seed: false });
    fake.store.addMessage(
      'INBOX',
      [
        'From: "Quote \\"Q\\" Name" <q@example.com>',
        'To: Gruppe: a@example.com, "Zoë" <zoe@example.org>;',
        'Subject: Grüße direkt in UTF-8',
        'Message-ID: <raw8bit@example.com>',
        'Date: Mon, 03 Mar 2025 09:15:00 +0000',
        '',
        'body',
        '',
      ].join('\n'),
    );
    const client = imap(fake);
    await client.connect();
    await withInbox(client, async () => {
      const message = await client.fetchOne('1', { envelope: true }, { uid: true });
      expect(message && message.envelope?.subject).toBe('Grüße direkt in UTF-8');
      expect(message && message.envelope?.from).toEqual([
        { name: 'Quote "Q" Name', address: 'q@example.com' },
      ]);
      expect(message && message.envelope?.to?.map((a) => a.address)).toContain('zoe@example.org');
      expect(await client.search({ subject: 'direkt in utf-8' }, { uid: true })).toEqual([1]);
    });
    await client.logout();
  });
});

describe('imap: search', () => {
  it('searches flags, addresses, text, headers, dates and sizes', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    await withInbox(client, async () => {
      const search = (query: Parameters<ImapFlow['search']>[0]) =>
        client.search(query, { uid: true });
      expect(await search({ all: true })).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(await search({ seen: false })).toEqual([2, 3, 4, 7, 9]);
      expect(await search({ flagged: true })).toEqual([8]);
      expect(await search({ answered: true })).toEqual([6]);
      expect(await search({ from: 'bob@example.com' })).toEqual([3, 6, 7]);
      expect(await search({ to: 'assistant@example.test' })).toHaveLength(10);
      expect(await search({ cc: 'dave@example.org' })).toEqual([4]);
      expect(await search({ subject: 'project alpha' })).toEqual([6, 7]);
      expect(await search({ body: 'quarterly report' })).toEqual([1]);
      expect(await search({ text: 'spring offers' })).toEqual([2]);
      expect(await search({ header: { 'message-id': 'thread-1@' } })).toEqual([6]);
      expect(await search({ header: { 'in-reply-to': '' } })).toEqual([7]);
      expect(await search({ since: new Date('2025-03-10T00:00:00Z') })).toEqual([6, 7, 8, 9, 10]);
      expect(await search({ before: new Date('2025-03-05T00:00:00Z') })).toEqual([1, 2]);
      expect(
        await search({
          since: new Date('2025-03-05T00:00:00Z'),
          before: new Date('2025-03-08T00:00:00Z'),
        }),
      ).toEqual([3, 4, 5]);
      expect(await search({ sentSince: new Date('2025-03-13T00:00:00Z') })).toEqual([9, 10]);
      expect(await search({ larger: 150_000 })).toEqual([10]);
      expect(await search({ smaller: 1000 })).toContain(1);
      expect(await search({ uid: '3:5' })).toEqual([3, 4, 5]);
      expect(await search({ seq: '1,2' })).toEqual([1, 2]);
      expect(await search({ subject: 'no such subject' })).toEqual([]);
    });
    await client.logout();
  });

  it('searches non-ASCII values, OR and NOT', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    await withInbox(client, async () => {
      const search = (query: Parameters<ImapFlow['search']>[0]) =>
        client.search(query, { uid: true });
      expect(await search({ subject: 'Grüße' })).toEqual([5]);
      expect(await search({ from: 'Jörg' })).toEqual([5]);
      expect(await search({ body: 'Köln' })).toEqual([5]);
      expect(
        await search({ or: [{ from: 'alice@example.com' }, { subject: 'contract' }] }),
      ).toEqual([1, 8]);
      expect(await search({ seen: true, not: { flagged: true }, from: 'example.com' })).toEqual([
        1, 6, 10,
      ]);
    });
    await client.logout();
  });
});

describe('imap: fetch', () => {
  it('returns envelope, structure, flags, dates and source of the seeded messages', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    await withInbox(client, async () => {
      const messages = await client.fetchAll(
        '1:*',
        {
          uid: true,
          flags: true,
          envelope: true,
          internalDate: true,
          size: true,
          bodyStructure: true,
        },
        { uid: true },
      );
      expect(messages.map((m) => m.uid)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      const stored = fake.store.messages('INBOX');
      for (const message of messages) {
        const source = stored.find((s) => s.uid === message.uid)!;
        expect(message.size).toBe(source.size);
        expect(message.internalDate).toEqual(source.internalDate);
        expect([...message.flags!].sort()).toEqual([...source.flags].sort());
      }
      const byUid = new Map(messages.map((m) => [m.uid, m]));

      const plain = byUid.get(SEED.plain.uid)!;
      expect(plain.envelope?.subject).toBe(SEED.plain.subject);
      expect(plain.envelope?.messageId).toBe(SEED.plain.messageId);
      expect(plain.envelope?.from).toEqual([
        { name: 'Alice Example', address: 'alice@example.com' },
      ]);
      expect(plain.envelope?.to).toEqual([
        { name: 'Assistant', address: 'assistant@example.test' },
      ]);
      expect(plain.bodyStructure).toMatchObject({ type: 'text/plain' });
      expect(plain.bodyStructure?.parameters).toMatchObject({ charset: 'utf-8' });

      const attach = byUid.get(SEED.attachments.uid)!;
      expect(attach.bodyStructure?.type).toBe('multipart/mixed');
      expect(attach.envelope?.cc).toEqual([{ name: 'Dave', address: 'dave@example.org' }]);
      const names = attach.bodyStructure?.childNodes
        ?.filter((n) => n.disposition === 'attachment')
        .map((n) => n.dispositionParameters?.filename);
      expect(names).toEqual(['notes.txt', 'pixel.png']);
      expect(attach.bodyStructure?.childNodes?.[2]).toMatchObject({
        type: 'image/png',
        encoding: 'base64',
      });

      const alt = byUid.get(SEED.alternative.uid)!;
      expect(alt.bodyStructure?.type).toBe('multipart/alternative');
      expect(alt.bodyStructure?.childNodes?.map((n) => n.type)).toEqual([
        'text/plain',
        'text/html',
      ]);

      const unicode = byUid.get(SEED.unicode.uid)!;
      expect(unicode.envelope?.subject).toBe(SEED.unicode.subject);
      expect(unicode.envelope?.from).toEqual([
        { name: 'Jörg Müller', address: 'joerg@example.org' },
      ]);

      const injection = byUid.get(SEED.injection.uid)!;
      expect(injection.envelope?.subject).toBe(SEED.injection.subject);

      const thread = byUid.get(SEED.threadLast.uid)!;
      expect(thread.envelope?.inReplyTo).toBe(SEED.threadReply.messageId);

      expect(byUid.get(8)!.flags).toEqual(new Set(['\\Seen', '\\Flagged']));
      expect(byUid.get(2)!.flags).toEqual(new Set());
    });
    await client.logout();
  });

  it('downloads the source byte for byte, whole and partial', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    await withInbox(client, async () => {
      for (const uid of [1, 2, 4, 5, 9, 10]) {
        const message = await client.fetchOne(String(uid), { source: true }, { uid: true });
        const stored = fake.store.messages('INBOX').find((m) => m.uid === uid)!;
        expect(message && message.source?.equals(stored.raw)).toBe(true);
      }
      const partial = await client.fetchOne(
        '10',
        { source: { start: 5, maxLength: 100 } },
        { uid: true },
      );
      const raw = fake.store.messages('INBOX').find((m) => m.uid === 10)!.raw;
      expect(partial && partial.source?.equals(raw.subarray(5, 105))).toBe(true);
    });
    await client.logout();
  });

  it('fetches header fields, whole headers and body parts', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    await withInbox(client, async () => {
      const headers = await client.fetchOne(
        '6',
        { headers: ['message-id', 'subject'] },
        { uid: true },
      );
      const text = headers && headers.headers?.toString();
      expect(text).toContain(`Message-ID: ${SEED.threadRoot.messageId}`);
      expect(text).toContain('Subject: Project Alpha kickoff');
      expect(text).not.toContain('From:');

      const all = await client.fetchOne('4', { headers: true }, { uid: true });
      expect(all && all.headers?.toString()).toContain('MIME-Version: 1.0');

      const part = await client.fetchOne('4', { bodyParts: ['2', '3', '1.MIME'] }, { uid: true });
      expect(
        Buffer.from((part && part.bodyParts?.get('2')?.toString()) || '', 'base64').toString(),
      ).toContain('Review notes');
      expect(part && part.bodyParts?.get('3')).toBeDefined();
      expect(part && part.bodyParts?.get('1.mime')?.toString()).toContain(
        'Content-Type: text/plain',
      );

      const downloaded = await client.download('4', '3', { uid: true });
      const chunks: Buffer[] = [];
      for await (const chunk of downloaded.content!) chunks.push(chunk as Buffer);
      expect(Buffer.concat(chunks).subarray(0, 4).toString('hex')).toBe('89504e47');
    });
    await client.logout();
  });

  it('sets \\Seen on a non-peek fetch only', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    await withInbox(client, async () => {
      await client.fetchOne('2', { source: true }, { uid: true });
      expect(
        fake.store
          .messages('INBOX')
          .find((m) => m.uid === 2)!
          .flags.has('\\Seen'),
      ).toBe(false);
      await rawCommand(client, 'UID FETCH', [
        { type: 'SEQUENCE', value: '2' },
        [{ type: 'ATOM', value: 'BODY[TEXT]' }],
      ]);
      expect(
        fake.store
          .messages('INBOX')
          .find((m) => m.uid === 2)!
          .flags.has('\\Seen'),
      ).toBe(true);
    });
    await client.logout();
  });

  it('handles open-ended UID ranges like a real server', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    await withInbox(client, async () => {
      const newer = await client.fetchAll('11:*', { uid: true }, { uid: true });
      expect(newer.map((m) => m.uid)).toEqual([10]);
      const list = await client.fetchAll('2,4:6', { uid: true }, { uid: true });
      expect(list.map((m) => m.uid)).toEqual([2, 4, 5, 6]);
      const bySeq = await client.fetchAll('9:*', { uid: true });
      expect(bySeq.map((m) => m.uid)).toEqual([9, 10]);
    });
    await client.logout();
  });

  it('serves a raw message with a nested message/rfc822 part', async () => {
    const fake = await start({ seed: false });
    const inner = await buildRawMessage({
      from: 'a@example.com',
      to: 'b@example.com',
      subject: 'Inner',
      text: 'inner body\n',
      date: new Date('2025-01-02T00:00:00Z'),
      messageId: '<inner@example.com>',
    });
    const outer = await buildRawMessage({
      from: 'c@example.com',
      to: 'd@example.com',
      subject: 'Outer',
      text: 'see attached\n',
      date: new Date('2025-01-03T00:00:00Z'),
      messageId: '<outer@example.com>',
      attachments: [{ filename: 'inner.eml', content: inner, contentType: 'message/rfc822' }],
    });
    fake.store.addMessage('INBOX', outer);
    const client = imap(fake);
    await client.connect();
    await withInbox(client, async () => {
      const message = await client.fetchOne('1', { bodyStructure: true }, { uid: true });
      const node = message ? message.bodyStructure?.childNodes?.[1] : undefined;
      expect(node?.type).toBe('message/rfc822');
      expect(node?.dispositionParameters?.filename).toBe('inner.eml');
      const part = await client.fetchOne('1', { bodyParts: ['2.HEADER', '2.1'] }, { uid: true });
      expect(part && part.bodyParts?.get('2.header')?.toString()).toContain('Subject: Inner');
      expect(part && part.bodyParts?.get('2.1')?.toString()).toContain('inner body');
    });
    await client.logout();
  });
});

describe('imap: changing messages', () => {
  it('adds, removes and replaces flags', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    await withInbox(client, async () => {
      const flags = () => [...fake.store.messages('INBOX').find((m) => m.uid === 2)!.flags].sort();
      await client.messageFlagsAdd('2', ['\\Seen', '\\Flagged', 'Project'], { uid: true });
      expect(flags()).toEqual(['Project', '\\Flagged', '\\Seen']);
      await client.messageFlagsRemove('2', ['\\Flagged'], { uid: true });
      expect(flags()).toEqual(['Project', '\\Seen']);
      await client.messageFlagsSet('2', ['\\Answered'], { uid: true });
      expect(flags()).toEqual(['\\Answered']);
    });
    await client.logout();
  });

  it('copies with COPYUID', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    const result = await withInbox(client, () =>
      client.messageCopy('1:3', 'Archive', { uid: true }),
    );
    expect(result).toMatchObject({ path: 'INBOX', destination: 'Archive' });
    expect(result && result.uidMap?.get(2)).toBe(2);
    expect(fake.store.messages('Archive').map((m) => m.uid)).toEqual([1, 2, 3]);
    expect(
      fake.store.messages('Archive')[0]!.raw.equals(fake.store.messages('INBOX')[0]!.raw),
    ).toBe(true);
    expect(fake.store.messages('INBOX')).toHaveLength(10);
    await client.logout();
  });

  it('moves with MOVE and reports the new UIDs', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    const result = await withInbox(client, () =>
      client.messageMove('2,4', 'Archive', { uid: true }),
    );
    expect(result && result.uidMap?.size).toBe(2);
    expect(fake.store.messages('INBOX').map((m) => m.uid)).toEqual([1, 3, 5, 6, 7, 8, 9, 10]);
    expect(fake.store.messages('Archive')).toHaveLength(2);
    expect(fake.stats.imapCommands).toContain('UID MOVE');
    await client.logout();
  });

  it('moves with COPY + STORE + EXPUNGE when MOVE is not offered', async () => {
    const fake = await start({ imapCapabilities: { move: false } });
    const client = imap(fake);
    await client.connect();
    expect(client.capabilities.has('MOVE')).toBe(false);
    await withInbox(client, () => client.messageMove('2', 'Archive', { uid: true }));
    expect(fake.store.messages('INBOX').map((m) => m.uid)).not.toContain(2);
    expect(fake.store.messages('Archive')).toHaveLength(1);
    expect(fake.stats.imapCommands).not.toContain('UID MOVE');
    expect(fake.stats.imapCommands).toContain('UID COPY');
    await client.logout();
  });

  it('answers BAD to MOVE when it is disabled', async () => {
    const fake = await start({ imapCapabilities: { move: false } });
    const client = imap(fake);
    await client.connect();
    await withInbox(client, async () => {
      await expect(
        rawCommand(client, 'UID MOVE', [
          { type: 'SEQUENCE', value: '1' },
          { type: 'ATOM', value: 'Archive' },
        ]),
      ).rejects.toThrow();
    });
    await client.logout();
  });

  it('deletes with UID EXPUNGE when UIDPLUS is offered', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    await withInbox(client, async () => {
      // A message flagged \Deleted by someone else must survive a UID EXPUNGE of other UIDs.
      fake.store.messages('INBOX')[0]!.flags.add('\\Deleted');
      await client.messageDelete('3,4', { uid: true });
    });
    expect(fake.store.messages('INBOX').map((m) => m.uid)).toEqual([1, 2, 5, 6, 7, 8, 9, 10]);
    expect(fake.stats.imapCommands).toContain('UID EXPUNGE');
    await client.logout();
  });

  it('deletes with plain EXPUNGE when UIDPLUS is not offered', async () => {
    const fake = await start({ imapCapabilities: { uidplus: false } });
    const client = imap(fake);
    await client.connect();
    expect(client.capabilities.has('UIDPLUS')).toBe(false);
    await withInbox(client, () => client.messageDelete('3', { uid: true }));
    expect(fake.store.messages('INBOX').map((m) => m.uid)).not.toContain(3);
    expect(fake.stats.imapCommands).not.toContain('UID EXPUNGE');
    expect(fake.stats.imapCommands).toContain('EXPUNGE');
    await client.logout();
  });

  it('answers BAD to UID EXPUNGE without UIDPLUS', async () => {
    const fake = await start({ imapCapabilities: { uidplus: false } });
    const client = imap(fake);
    await client.connect();
    await withInbox(client, async () => {
      await expect(
        rawCommand(client, 'UID EXPUNGE', [{ type: 'SEQUENCE', value: '1' }]),
      ).rejects.toThrow();
    });
    await client.logout();
  });

  it('appends and returns the new UID, flags and date', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    const raw = await buildRawMessage({
      from: 'assistant@example.test',
      to: 'someone@example.org',
      subject: 'Draft für später',
      text: 'Entwurf\n',
      date: new Date('2025-04-01T10:00:00Z'),
      messageId: '<draft-1@example.test>',
    });
    const result = await client.append(
      'Drafts',
      raw,
      ['\\Draft', '\\Seen'],
      new Date('2025-04-01T10:00:00Z'),
    );
    expect(result).toMatchObject({ destination: 'Drafts', uid: 1 });
    expect(result && result.uidValidity).toBe(BigInt(fake.store.folder('Drafts')!.uidValidity));
    const stored = fake.store.messages('Drafts')[0]!;
    expect(stored.raw.equals(raw)).toBe(true);
    expect([...stored.flags].sort()).toEqual(['\\Draft', '\\Seen']);
    expect(stored.internalDate).toEqual(new Date('2025-04-01T10:00:00Z'));
    await expect(client.append('Missing', raw)).rejects.toMatchObject({
      serverResponseCode: 'TRYCREATE',
    });
    await client.logout();
  });

  it('appends without APPENDUID when UIDPLUS is off', async () => {
    const fake = await start({ imapCapabilities: { uidplus: false } });
    const client = imap(fake);
    await client.connect();
    const result = await client.append('Drafts', 'Subject: x\r\n\r\nbody\r\n');
    expect(result && result.uid).toBeUndefined();
    expect(fake.store.messages('Drafts')).toHaveLength(1);
    await client.logout();
  });

  it('tells a selected client about messages added by the test', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    await withInbox(client, async () => {
      const added = fake.store.addMessage('INBOX', 'Subject: late arrival\r\n\r\nhi\r\n');
      await client.noop();
      expect(client.mailbox && client.mailbox.exists).toBe(11);
      expect(await client.search({ subject: 'late arrival' }, { uid: true })).toEqual([added.uid]);
    });
    await client.logout();
  });
});

describe('imap: error injection', () => {
  it('answers NO with a response code', async () => {
    const fake = await start();
    fake.inject({
      protocol: 'imap',
      command: 'APPEND',
      respond: { status: 'NO', code: 'OVERQUOTA', text: 'Quota exceeded' },
    });
    const client = imap(fake);
    await client.connect();
    await expect(client.append('Drafts', 'Subject: x\r\n\r\ny\r\n')).rejects.toMatchObject({
      serverResponseCode: 'OVERQUOTA',
      responseText: expect.stringContaining('Quota exceeded'),
    });
    // The rule applied once; the next append works.
    expect(await client.append('Drafts', 'Subject: x\r\n\r\ny\r\n')).toMatchObject({ uid: 1 });
    await client.logout();
  });

  it('honours times, wildcards and clearInjections', async () => {
    const fake = await start();
    fake.inject({
      protocol: 'imap',
      command: 'STATUS',
      respond: { status: 'NO', text: 'busy' },
      times: Infinity,
    });
    const client = imap(fake);
    await client.connect();
    expect(await client.status('INBOX', { messages: true })).toBe(false);
    expect(await client.status('INBOX', { messages: true })).toBe(false);
    fake.clearInjections();
    expect(await client.status('INBOX', { messages: true })).toMatchObject({ messages: 10 });
    await client.logout();
  });

  it('applies a LOGIN rule to the authentication command', async () => {
    const fake = await start();
    fake.inject({
      protocol: 'imap',
      command: 'LOGIN',
      respond: { status: 'NO', code: 'UNAVAILABLE', text: 'Try later' },
    });
    const client = imap(fake);
    await expect(client.connect()).rejects.toThrow();
  });

  it('drops the socket without answering', async () => {
    const fake = await start();
    fake.inject({ protocol: 'imap', command: 'SELECT', drop: true });
    const client = imap(fake);
    await client.connect();
    await expect(client.getMailboxLock('INBOX')).rejects.toThrow();
    expect(client.usable).toBe(false);
  });

  it('sends BYE and closes', async () => {
    const fake = await start();
    fake.inject({ protocol: 'imap', command: 'UID SEARCH', bye: 'Server shutting down' });
    const client = imap(fake);
    await client.connect();
    await withInbox(client, async () => {
      await expect(client.search({ all: true }, { uid: true })).rejects.toThrow();
    }).catch(() => undefined);
    expect(client.usable).toBe(false);
  });

  it('delays an answer', async () => {
    const fake = await start();
    fake.inject({ protocol: 'imap', command: 'STATUS', delayMs: 150 });
    const client = imap(fake);
    await client.connect();
    const started = Date.now();
    const status = await client.status('INBOX', { messages: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(status).toMatchObject({ messages: 10 });
    await client.logout();
  });
});

describe('smtp', () => {
  it('delivers over implicit TLS', async () => {
    const fake = await start();
    const transport = smtp(fake);
    const info = await transport.sendMail({
      from: 'Assistant <assistant@example.test>',
      to: ['Bob <bob@example.com>'],
      cc: 'carol@example.com',
      bcc: 'hidden@example.org',
      subject: 'Grüße',
      text: 'Hallo Bob\n',
    });
    expect(info.accepted).toHaveLength(3);
    expect(fake.deliveries).toHaveLength(1);
    const delivery = fake.deliveries[0]!;
    expect(delivery.from).toBe('assistant@example.test');
    expect(delivery.to).toEqual(['bob@example.com', 'carol@example.com', 'hidden@example.org']);
    expect(delivery.user).toBe(FAKE_USER);
    expect(delivery.at).toBeInstanceOf(Date);
    expect(delivery.raw.toString()).toContain('Hallo Bob');
    expect(delivery.raw.toString()).not.toContain('hidden@example.org');
    expect(fake.stats.smtpAuths).toEqual([{ user: FAKE_USER, ok: true, secure: true }]);
    expect(fake.stats.smtpConnections).toBe(1);
    transport.close();
  });

  it('delivers over STARTTLS', async () => {
    const fake = await start({ smtpSecurity: 'starttls' });
    const transport = smtp(fake);
    await transport.sendMail({
      from: 'assistant@example.test',
      to: 'bob@example.com',
      subject: 'via starttls',
      text: 'hi\n',
    });
    expect(fake.deliveries.map((d) => d.to)).toEqual([['bob@example.com']]);
    expect(fake.stats.smtpAuths).toEqual([{ user: FAKE_USER, ok: true, secure: true }]);
    transport.close();
  });

  it('refuses AUTH before STARTTLS and flags the credentials', async () => {
    const fake = await start({ smtpSecurity: 'starttls' });
    const transport = smtp(fake, { secure: false, requireTLS: false, ignoreTLS: true });
    await expect(
      transport.sendMail({ from: 'assistant@example.test', to: 'bob@example.com', text: 'x' }),
    ).rejects.toThrow();
    expect(fake.stats.credentialsSeen).toBe(true);
    expect(fake.deliveries).toHaveLength(0);
    transport.close();
  });

  it('accepts plaintext AUTH when it does not offer STARTTLS', async () => {
    const fake = await start({ smtpSecurity: 'starttls', smtpCapabilities: { starttls: false } });
    const transport = smtp(fake, { secure: false, requireTLS: false, ignoreTLS: true });
    await transport.sendMail({ from: 'assistant@example.test', to: 'bob@example.com', text: 'x' });
    expect(fake.stats.smtpAuths).toEqual([{ user: FAKE_USER, ok: true, secure: false }]);
    transport.close();
  });

  it('rejects a wrong password with 535', async () => {
    const fake = await start();
    const transport = smtp(fake, { auth: { user: FAKE_USER, pass: 'wrong' } });
    await expect(
      transport.sendMail({ from: 'assistant@example.test', to: 'bob@example.com', text: 'x' }),
    ).rejects.toMatchObject({ code: 'EAUTH', responseCode: 535 });
    expect(fake.stats.smtpAuths).toEqual([{ user: FAKE_USER, ok: false, secure: true }]);
    expect(fake.stats.credentialsSeen).toBe(true);
    transport.close();
  });

  it('injects a 550 for one recipient and keeps the others', async () => {
    const fake = await start();
    fake.inject({
      protocol: 'smtp',
      stage: 'rcpt',
      rcpt: 'bad@example.org',
      code: 550,
      message: 'No such user',
    });
    const transport = smtp(fake);
    const info = await transport.sendMail({
      from: 'assistant@example.test',
      to: ['good@example.org', 'bad@example.org'],
      text: 'x',
    });
    expect(info.rejected).toEqual(['bad@example.org']);
    expect(info.accepted).toEqual(['good@example.org']);
    expect(fake.deliveries[0]!.to).toEqual(['good@example.org']);
    transport.close();
  });

  it('fails the transaction when every recipient is refused', async () => {
    const fake = await start();
    fake.inject({ protocol: 'smtp', stage: 'rcpt', code: 550, message: 'No such user' });
    const transport = smtp(fake);
    await expect(
      transport.sendMail({ from: 'assistant@example.test', to: 'x@example.org', text: 'x' }),
    ).rejects.toMatchObject({ responseCode: 550 });
    expect(fake.deliveries).toHaveLength(0);
    transport.close();
  });

  it('injects errors at mail, data and auth stages', async () => {
    const fake = await start();
    const transport = smtp(fake, { pool: false });
    fake.inject({ protocol: 'smtp', stage: 'mail', code: 553, message: 'Sender refused' });
    await expect(
      transport.sendMail({ from: 'assistant@example.test', to: 'a@example.org', text: 'x' }),
    ).rejects.toMatchObject({ responseCode: 553 });
    fake.inject({ protocol: 'smtp', stage: 'data', code: 554, message: 'Rejected as spam' });
    await expect(
      transport.sendMail({ from: 'assistant@example.test', to: 'a@example.org', text: 'x' }),
    ).rejects.toMatchObject({ responseCode: 554 });
    expect(fake.deliveries).toHaveLength(0);
    fake.inject({ protocol: 'smtp', stage: 'auth', code: 454, message: 'Temporary auth failure' });
    await expect(
      transport.sendMail({ from: 'assistant@example.test', to: 'a@example.org', text: 'x' }),
    ).rejects.toMatchObject({ responseCode: 454 });
    transport.close();
  });

  it('drops the connection after receiving the data (delivery uncertain)', async () => {
    const fake = await start();
    fake.inject({ protocol: 'smtp', stage: 'data', drop: true });
    const transport = smtp(fake);
    await expect(
      transport.sendMail({ from: 'assistant@example.test', to: 'a@example.org', text: 'x' }),
    ).rejects.toThrow();
    expect(fake.deliveries).toHaveLength(0);
    transport.close();
  });

  it('drops at connect and delays', async () => {
    const fake = await start();
    fake.inject({ protocol: 'smtp', stage: 'connect', drop: true });
    const transport = smtp(fake);
    await expect(
      transport.sendMail({ from: 'assistant@example.test', to: 'a@example.org', text: 'x' }),
    ).rejects.toThrow();
    fake.inject({ protocol: 'smtp', stage: 'mail', delayMs: 150 });
    const started = Date.now();
    await transport.sendMail({ from: 'assistant@example.test', to: 'a@example.org', text: 'x' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(fake.deliveries).toHaveLength(1);
    transport.close();
  });

  it('enforces the size limit with 552', async () => {
    const fake = await start({ smtpCapabilities: { sizeLimit: 2000 } });
    const transport = smtp(fake);
    await expect(
      transport.sendMail({
        from: 'assistant@example.test',
        to: 'a@example.org',
        text: 'x'.repeat(5000),
      }),
    ).rejects.toMatchObject({ responseCode: 552 });
    expect(fake.deliveries).toHaveLength(0);
    transport.close();
  });

  it('advertises SIZE and the authentication methods after TLS', async () => {
    const fake = await start({ smtpCapabilities: { sizeLimit: 2_000_000 } });
    const socket = tls.connect({ host: fake.smtp!.host, port: fake.smtp!.port, ca: fake.caPem });
    const answer = await exchange(socket, 'EHLO client.example.test\r\n', '250 ');
    socket.destroy();
    expect(answer).toContain('SIZE 2000000');
    expect(answer).toMatch(/AUTH PLAIN LOGIN/);
    expect(answer).not.toContain('STARTTLS');
    expect(fake.stats.credentialsSeen).toBe(false);
  });

  it('can run without an SMTP server', async () => {
    const fake = await start({ smtp: false });
    expect(fake.smtp).toBeUndefined();
    expect(fake.smtpCertificates).toBe(fake.certificates);
  });

  it('presents a separate certificate on SMTP when asked', async () => {
    const { createTestCertificates } = await import('@zorma/connector-sdk/testing');
    const smtpCertificates = createTestCertificates();
    const fake = await start({ smtpCertificates });
    expect(fake.smtpCertificates).toBe(smtpCertificates);
    expect(fake.smtpCertificates.leaf.fingerprintSha256).not.toBe(fake.fingerprintSha256);
    const transport = smtp(fake);
    await transport.sendMail({ from: 'assistant@example.test', to: 'a@example.org', text: 'x' });
    expect(fake.deliveries).toHaveLength(1);
    // The IMAP CA does not vouch for the SMTP certificate.
    const strict = smtp(fake, { tls: { ca: fake.caPem } });
    await expect(
      strict.sendMail({ from: 'assistant@example.test', to: 'a@example.org', text: 'x' }),
    ).rejects.toThrow();
    transport.close();
    strict.close();
  });
});

describe('fake mail', () => {
  it('describes TLS policies for the client', async () => {
    const fake = await start();
    expect(fake.tls()).toEqual({ mode: 'custom_ca', caPem: fake.caPem });
    expect(fake.tls('pinned')).toEqual({
      mode: 'pinned',
      fingerprintSha256: fake.certificates.leaf.fingerprintSha256,
    });
    expect(fake.tls('system')).toEqual({ mode: 'system' });
    expect(fake.fingerprintSha256).toBe(fake.certificates.leaf.fingerprintSha256);
  });

  it('seeds the standard mailbox deterministically', async () => {
    const first = await start();
    const bytes = first.store.messages('INBOX').map((m) => m.raw.toString('base64'));
    expect(first.store.folders().map((f) => f.path)).toEqual([
      'INBOX',
      'Sent',
      'Drafts',
      'Trash',
      'Junk',
      'Archive',
      'Projects',
      'Projects/Alpha',
      'Empty',
    ]);
    for (const seeded of Object.values(SEED)) {
      const message = first.store.messages(seeded.folder).find((m) => m.uid === seeded.uid);
      expect(message?.raw.toString()).toContain(`Message-ID: ${seeded.messageId}`);
    }
    expect(first.store.messages('Projects')).toHaveLength(3);
    expect(first.store.messages('Trash')).toHaveLength(1);
    expect(first.store.messages('Empty')).toHaveLength(0);
    await first.close();
    const second = await start();
    expect(second.store.messages('INBOX').map((m) => m.raw.toString('base64'))).toEqual(bytes);
  });

  it('starts empty without a seed and accepts seeds', async () => {
    const fake = await start({ seed: false });
    expect(fake.store.folders().map((f) => f.path)).toEqual(['INBOX']);
    const message = await fake.store.addSeed('INBOX', {
      subject: 'Seeded',
      text: 'body',
      date: new Date('2025-02-02T00:00:00Z'),
      messageId: '<seeded@example.com>',
    });
    expect(message.uid).toBe(1);
    expect(message.internalDate).toEqual(new Date('2025-02-02T00:00:00Z'));
    expect(message.raw.toString()).toContain('Subject: Seeded');
  });

  it('builds messages with attachments, threading headers and custom headers', async () => {
    const raw = (
      await buildRawMessage({
        from: 'a@example.com',
        to: ['b@example.com', 'c@example.com'],
        subject: 'S',
        text: 't',
        html: '<p>t</p>',
        date: new Date('2025-01-01T00:00:00Z'),
        messageId: '<m@example.com>',
        inReplyTo: '<p@example.com>',
        references: ['<p@example.com>', '<q@example.com>'],
        headers: { 'X-Test': 'yes' },
        attachments: [{ filename: 'a.txt', content: 'A' }],
      })
    ).toString();
    expect(raw).toContain('In-Reply-To: <p@example.com>');
    expect(raw).toContain('References: <p@example.com> <q@example.com>');
    expect(raw).toContain('X-Test: yes');
    expect(raw).toContain('filename=a.txt');
    expect(raw).toContain('Date: Wed, 01 Jan 2025 00:00:00 +0000');
  });

  it('keeps the password out of everything it records', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    await client.logout();
    expect(JSON.stringify(fake.stats)).not.toContain(FAKE_PASSWORD);
  });

  it('closes cleanly with open connections', async () => {
    const fake = await start();
    const client = imap(fake);
    await client.connect();
    const transport = smtp(fake, { pool: true });
    await transport.verify();
    await fake.close();
    open.fake = undefined;
    await vi.waitFor(() => expect(client.usable).toBe(false));
    transport.close();
  });
});
