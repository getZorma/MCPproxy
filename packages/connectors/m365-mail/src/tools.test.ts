import { createTestToolContext } from '@zorma/connector-sdk/testing';
import type { ToolResult } from '@zorma/connector-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { M365MailClient } from './client.ts';
import { auditView } from './kit.ts';
import { RESULT_BUDGET } from './shape.ts';
import { buildDocx, buildPdf } from './testing/fixtures.ts';
import {
  createClientCertificate,
  fakeConnector,
  fakeInstance,
  FAKE_CLIENT_ID,
  FAKE_TENANT,
  startFakeGraph,
} from './testing.ts';
import type { FakeGraph, FakeGraphOptions } from './testing.ts';

let fake: FakeGraph;
let client: M365MailClient;
let connector: ReturnType<typeof fakeConnector>;

async function start(
  options: FakeGraphOptions = {},
  overrides: Parameters<typeof fakeInstance>[1] = {},
) {
  await client?.close();
  await fake?.close();
  fake = await startFakeGraph(options);
  connector = fakeConnector(fake);
  const inst = fakeInstance(fake, overrides);
  client = await connector.createClient(inst.config, inst.secrets, inst.tls);
}
beforeEach(() => start());
afterEach(async () => {
  await client.close();
  await fake.close();
});

type Data = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function call(name: string, args: Record<string, unknown> = {}) {
  const tool = connector.tools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const parsed = tool.input.parse(args);
  const result: ToolResult = await tool.handler(parsed, createTestToolContext(client));
  const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
  expect(text.length, `${name} result size`).toBeLessThanOrEqual(RESULT_BUDGET + 2_000);
  return { result, data: JSON.parse(text) as Data, isError: result.isError === true };
}
async function ok(name: string, args: Record<string, unknown> = {}): Promise<Data> {
  const r = await call(name, args);
  expect(r.isError, JSON.stringify(r.data)).toBe(false);
  return r.data;
}
async function fails(name: string, args: Record<string, unknown> = {}): Promise<Data> {
  const r = await call(name, args);
  expect(r.isError, JSON.stringify(r.data)).toBe(true);
  return r.data;
}
/** Runs a two-step tool: preview, then confirm with the token. */
async function confirmed(
  name: string,
  args: Record<string, unknown>,
): Promise<{ preview: Data; result: Data }> {
  const first = await ok(name, args);
  expect(first.confirmation_required).toBe(true);
  const result = await ok(name, { ...args, confirmation_token: first.confirmation_token });
  return { preview: first.preview as Data, result };
}

const SUPPORT = 'support@contoso.com';
const BOSS = 'boss@contoso.com';

describe('catalogue', () => {
  it('declares risks and audit views for every tool', () => {
    const risks = Object.fromEntries(connector.tools.map((t) => [t.name, t.risk]));
    expect(risks).toMatchObject({
      m365_mail_message_search: 'read',
      m365_mail_attachment_get: 'read',
      m365_mail_draft_create: 'write',
      m365_mail_message_move: 'write',
      m365_mail_message_send: 'destructive',
      m365_mail_message_reply: 'destructive',
      m365_mail_message_forward: 'destructive',
      m365_mail_draft_send: 'destructive',
      m365_mail_message_delete: 'destructive',
    });
    expect(connector.tools.every((t) => typeof t.redactForAudit === 'function')).toBe(true);
  });
});

describe('authentication', () => {
  it('signs in with a client secret once and reuses the token', async () => {
    await ok('m365_mail_folder_list', { mailbox: SUPPORT });
    await ok('m365_mail_folder_list', { mailbox: BOSS });
    expect(fake.tokenRequests).toBe(1);
    expect(
      fake.requests.every(
        (r) => !r.path.startsWith('/v1.0') || r.headers.prefer?.includes('IdType="ImmutableId"'),
      ),
    ).toBe(true);
  });

  it('signs in with a certificate (PS256 client assertion with x5t#S256)', async () => {
    const cert = createClientCertificate();
    await start({ clientCertificatePem: cert.certPem });
    const inst = fakeInstance(fake);
    await client.close();
    client = await connector.createClient(
      { ...inst.config, authMethod: 'certificate' },
      { certificatePem: cert.certPem, privateKeyPem: cert.keyPem },
      inst.tls,
    );
    await ok('m365_mail_folder_list', { mailbox: SUPPORT });
  });

  it('gets a new token once when Graph rejects the current one', async () => {
    await ok('m365_mail_folder_list', { mailbox: SUPPORT });
    fake.revokeTokens();
    await ok('m365_mail_folder_list', { mailbox: SUPPORT });
    expect(fake.tokenRequests).toBe(2);
  });

  it('explains a wrong secret with the AADSTS code', async () => {
    const inst = fakeInstance(fake);
    await client.close();
    client = await connector.createClient(inst.config, { clientSecret: 'wrong' }, inst.tls);
    const err = await fails('m365_mail_folder_list', { mailbox: SUPPORT });
    expect(err.code).toBe('unauthenticated');
    expect(err.message).toContain('AADSTS7000215: the client secret is wrong');
    expect(err.message).not.toContain('wrong"');
  });
});

describe('mailbox resolution and rights', () => {
  it('lists the configured mailboxes with their rights', async () => {
    const data = await ok('m365_mail_mailbox_list');
    expect(data.mailboxes).toEqual([
      { address: SUPPORT, label: 'Support (shared)', rights: ['read', 'modify', 'send', 'delete'] },
      { address: BOSS, label: 'Management', rights: ['read'] },
    ]);
  });

  it('refuses mailboxes that are not configured, case-insensitively matching the others', async () => {
    const err = await fails('m365_mail_folder_list', { mailbox: 'ceo@contoso.com' });
    expect(err.code).toBe('mailbox_not_allowed');
    expect(fake.requests.filter((r) => r.path.includes('ceo@'))).toHaveLength(0);
    await ok('m365_mail_folder_list', { mailbox: 'Support@CONTOSO.com' });
    expect(fake.requests.at(-1)!.path).toContain(`/users/${SUPPORT}/`);
  });

  it('requires the mailbox argument when several are configured', async () => {
    expect((await fails('m365_mail_folder_list')).code).toBe('invalid_argument');
    await start({}, { mailboxes: SUPPORT });
    await ok('m365_mail_folder_list');
  });

  it('enforces the per-mailbox rights before calling Graph', async () => {
    const m = fake.addMessage(BOSS, { subject: 'Board meeting' });
    const before = fake.requests.length;
    const err = await fails('m365_mail_message_update', {
      mailbox: BOSS,
      message_id: m.id,
      is_read: true,
    });
    expect(err).toMatchObject({ code: 'mailbox_right_missing' });
    expect(err.message).toContain('read only');
    expect(
      (
        await fails('m365_mail_message_send', {
          mailbox: BOSS,
          to: ['a@contoso.com'],
          subject: 's',
          body: 'b',
        })
      ).code,
    ).toBe('mailbox_right_missing');
    expect(fake.requests.length).toBe(before);
    // reading the read-only mailbox works
    await ok('m365_mail_message_get', { mailbox: BOSS, message_id: m.id });
  });

  it('explains missing Exchange access', async () => {
    await start({ mailboxes: { [SUPPORT]: ['Mail.Read'], [BOSS]: [] } });
    const err = await fails('m365_mail_folder_list', { mailbox: BOSS });
    expect(err.code).toBe('permission_denied');
    expect(err.message).toContain(BOSS);
    const m = fake.addMessage(SUPPORT, { subject: 'x' });
    const e2 = await fails('m365_mail_message_move', {
      mailbox: SUPPORT,
      message_id: m.id,
      destination: 'archive',
    });
    expect(e2.code).toBe('permission_denied');
  });
});

describe('reading', () => {
  it('lists folders with counts, two levels deep', async () => {
    fake.addMessage(SUPPORT, { subject: 'a' });
    await ok('m365_mail_folder_create', { mailbox: SUPPORT, name: 'Projects', parent: 'inbox' });
    const data = await ok('m365_mail_folder_list', { mailbox: SUPPORT });
    const inbox = data.folders.find((f: Data) => f.name === 'Inbox');
    expect(inbox).toMatchObject({ total: 1, unread: 1, has_children: true });
    expect(data.folders.find((f: Data) => f.name === 'Projects')).toMatchObject({
      parent_id: inbox.id,
    });
  });

  it('searches with filters newest first and pages with a cursor', async () => {
    for (let i = 0; i < 5; i++) {
      fake.addMessage(SUPPORT, {
        subject: `Ticket ${i}`,
        receivedDateTime: `2026-12-0${i + 1}T08:00:00Z`,
      });
    }
    fake.addMessage(SUPPORT, {
      subject: 'Read one',
      isRead: true,
      receivedDateTime: '2026-12-09T08:00:00Z',
    });
    const page1 = await ok('m365_mail_message_search', {
      mailbox: SUPPORT,
      is_read: false,
      limit: 3,
    });
    expect(page1.messages.map((m: Data) => m.subject)).toEqual([
      'Ticket 4',
      'Ticket 3',
      'Ticket 2',
    ]);
    expect(page1.messages[0]).toMatchObject({ from: 'Alice <alice@fabrikam.com>', is_read: false });
    expect(page1.next_cursor).toBeTypeOf('string');
    const page2 = await ok('m365_mail_message_search', {
      mailbox: SUPPORT,
      is_read: false,
      limit: 3,
      cursor: page1.next_cursor,
    });
    expect(page2.messages.map((m: Data) => m.subject)).toEqual(['Ticket 1', 'Ticket 0']);
    expect(page2.next_cursor).toBeUndefined();
    const filter = fake.requests.at(-1)!.query.get('$filter')!;
    expect(filter.startsWith('receivedDateTime ge ')).toBe(true);
    expect(filter).toContain('isRead eq false');
  });

  it('runs a keyword search and refuses mixing it with filters', async () => {
    fake.addMessage(SUPPORT, {
      subject: 'Invoice 42',
      body: { contentType: 'text', content: 'pay' },
    });
    fake.addMessage(SUPPORT, { subject: 'Hello' });
    const data = await ok('m365_mail_message_search', { mailbox: SUPPORT, query: 'invoice' });
    expect(data.messages.map((m: Data) => m.subject)).toEqual(['Invoice 42']);
    expect(fake.requests.at(-1)!.query.get('$search')).toBe('"invoice"');
    const tool = connector.tools.find((t) => t.name === 'm365_mail_message_search')!;
    expect(tool.input.safeParse({ query: 'x', is_read: true }).success).toBe(false);
  });

  it('refuses a forged cursor', async () => {
    const err = await fails('m365_mail_message_search', { mailbox: SUPPORT, cursor: 'garbage!!' });
    expect(err.code).toBe('invalid_argument');
  });

  it('reads a message with body, attachments and optional headers', async () => {
    const m = fake.addMessage(SUPPORT, {
      subject: 'Offer',
      body: { contentType: 'text', content: 'Dear team,\n\nplease see the offer.' },
      ccRecipients: [{ emailAddress: { address: 'bob@contoso.com', name: 'Bob' } }],
      internetMessageHeaders: [{ name: 'Received', value: 'from mx' }],
    });
    fake.addFileAttachment(SUPPORT, m.id, {
      name: 'offer.pdf',
      contentType: 'application/pdf',
      data: buildPdf(['x']),
    });
    const data = await ok('m365_mail_message_get', {
      mailbox: SUPPORT,
      message_id: m.id,
      include_headers: true,
    });
    expect(data.message).toMatchObject({
      subject: 'Offer',
      cc: ['Bob <bob@contoso.com>'],
      body: 'Dear team,\n\nplease see the offer.',
      headers: ['Received: from mx'],
    });
    expect(data.message.attachments[0]).toMatchObject({ name: 'offer.pdf', kind: 'file' });
    expect(fake.requests.at(-1)!.headers.prefer).toContain('outlook.body-content-type="text"');
    // reading does not mark as read
    expect(fake.mailboxes.get(SUPPORT)!.messages.get(m.id)!.isRead).toBe(false);
  });

  it('converts HTML bodies and truncates long ones', async () => {
    const m = fake.addMessage(SUPPORT, {
      subject: 'Html',
      body: { contentType: 'html', content: `<p>Hello <b>you</b></p><p>${'x'.repeat(3000)}</p>` },
    });
    const data = await ok('m365_mail_message_get', {
      mailbox: SUPPORT,
      message_id: m.id,
      max_chars: 500,
    });
    expect(data.message.body.startsWith('Hello you\nxxx')).toBe(true);
    expect(data.message.body_truncated).toBe(true);
  });

  it('reads a conversation oldest first', async () => {
    fake.addMessage(SUPPORT, {
      subject: 'RE: Q',
      conversationId: 'CONV1',
      receivedDateTime: '2026-12-02T00:00:00Z',
    });
    fake.addMessage(SUPPORT, {
      subject: 'Q',
      conversationId: 'CONV1',
      receivedDateTime: '2026-12-01T00:00:00Z',
    });
    fake.addMessage(SUPPORT, { subject: 'other' });
    const data = await ok('m365_mail_thread_get', { mailbox: SUPPORT, conversation_id: 'CONV1' });
    expect(data.messages.map((m: Data) => m.subject)).toEqual(['Q', 'RE: Q']);
  });
});

describe('attachments', () => {
  it('extracts PDF, DOCX and text attachments, returns images as images', async () => {
    const m = fake.addMessage(SUPPORT, { subject: 'files' });
    const pdf = fake.addFileAttachment(SUPPORT, m.id, {
      name: 'r.pdf',
      contentType: 'application/pdf',
      data: buildPdf(['Total 1190 EUR']),
    });
    const docx = fake.addFileAttachment(SUPPORT, m.id, {
      name: 'c.docx',
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data: buildDocx(['Vertrag §1']),
    });
    const csv = fake.addFileAttachment(SUPPORT, m.id, {
      name: 'd.csv',
      contentType: 'text/csv',
      data: Buffer.from('a;b\n1;2'),
    });
    const png = fake.addFileAttachment(SUPPORT, m.id, {
      name: 'i.png',
      contentType: 'image/png',
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    const zip = fake.addFileAttachment(SUPPORT, m.id, {
      name: 'x.zip',
      contentType: 'application/zip',
      data: buildDocx(['x']),
    });

    const get = (attachment_id: string) =>
      ok('m365_mail_attachment_get', { mailbox: SUPPORT, message_id: m.id, attachment_id });
    expect(await get(pdf.id)).toMatchObject({ extracted: true, format: 'pdf', pages: 1 });
    expect((await get(pdf.id)).text).toContain('Total 1190 EUR');
    expect(await get(docx.id)).toMatchObject({
      extracted: true,
      format: 'docx',
      text: 'Vertrag §1',
    });
    expect(await get(csv.id)).toMatchObject({ extracted: true, format: 'text', text: 'a;b\n1;2' });
    expect(await get(zip.id)).toMatchObject({ extracted: false, reason: 'unsupported_format' });
    const img = await call('m365_mail_attachment_get', {
      mailbox: SUPPORT,
      message_id: m.id,
      attachment_id: png.id,
    });
    expect(img.result.content[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
  });
});

describe('changing', () => {
  it('marks, flags, categorises and moves a message', async () => {
    const m = fake.addMessage(SUPPORT, { subject: 'todo' });
    const upd = await ok('m365_mail_message_update', {
      mailbox: SUPPORT,
      message_id: m.id,
      is_read: true,
      flag: 'flagged',
      categories: ['Red'],
    });
    expect(upd.message).toMatchObject({ is_read: true, flag: 'flagged', categories: ['Red'] });
    const mv = await ok('m365_mail_message_move', {
      mailbox: SUPPORT,
      message_id: m.id,
      destination: 'archive',
    });
    expect(mv).toMatchObject({
      moved: true,
      message_id: m.id,
      folder_id: fake.folderId(SUPPORT, 'archive'),
    });
  });

  it('deletes permanently only after confirmation, bound to the message state', async () => {
    const m = fake.addMessage(SUPPORT, { subject: 'spam' });
    const first = await ok('m365_mail_message_delete', { mailbox: SUPPORT, message_id: m.id });
    expect(first.preview).toMatchObject({ subject: 'spam', mailbox: SUPPORT });
    expect(fake.mailboxes.get(SUPPORT)!.messages.has(m.id)).toBe(true);
    // the message changes after the preview → the token no longer fits
    fake.mailboxes.get(SUPPORT)!.messages.get(m.id)!.changeKey = 'ck9';
    const err = await fails('m365_mail_message_delete', {
      mailbox: SUPPORT,
      message_id: m.id,
      confirmation_token: first.confirmation_token,
    });
    expect(err.code).toBe('confirmation_invalid');
    await confirmed('m365_mail_message_delete', { mailbox: SUPPORT, message_id: m.id });
    expect(fake.mailboxes.get(SUPPORT)!.messages.has(m.id)).toBe(false);
  });
});

describe('drafts', () => {
  it('creates, changes, attaches to and sends a draft', async () => {
    const created = await ok('m365_mail_draft_create', {
      mailbox: SUPPORT,
      to: ['carol@contoso.com'],
      subject: 'Hi',
      body: 'Hello <b>Carol</b><script>alert(1)</script>',
      body_type: 'html',
    });
    const id = created.draft.id;
    const stored = fake.mailboxes.get(SUPPORT)!.messages.get(id)!;
    expect(stored).toMatchObject({
      isDraft: true,
      parentFolderId: fake.folderId(SUPPORT, 'drafts'),
    });
    expect(stored.body.content).not.toContain('script');
    await ok('m365_mail_draft_update', { mailbox: SUPPORT, draft_id: id, subject: 'Hi Carol' });
    await ok('m365_mail_draft_attachment_add', {
      mailbox: SUPPORT,
      draft_id: id,
      file_name: 'note.txt',
      content_base64: Buffer.from('note').toString('base64'),
    });
    const { preview, result } = await confirmed('m365_mail_draft_send', {
      mailbox: SUPPORT,
      draft_id: id,
    });
    expect(preview).toMatchObject({
      from: SUPPORT,
      to: ['carol@contoso.com'],
      subject: 'Hi Carol',
    });
    expect(preview.attachments).toEqual(['note.txt (4 bytes)']);
    expect(result.sent).toBe(true);
    expect(fake.sent).toEqual([
      expect.objectContaining({ mailbox: SUPPORT, kind: 'send', to: ['carol@contoso.com'] }),
    ]);
  });

  it('creates a reply draft that quotes the original', async () => {
    const m = fake.addMessage(SUPPORT, {
      subject: 'Question',
      body: { contentType: 'text', content: 'original' },
    });
    const created = await ok('m365_mail_draft_create', {
      mailbox: SUPPORT,
      reply_to_message_id: m.id,
      body: 'Answer',
    });
    expect(created.draft).toMatchObject({ subject: 'RE: Question', to: ['alice@fabrikam.com'] });
    expect(JSON.parse(fake.requests.at(-1)!.body)).toEqual({ comment: 'Answer' });
  });

  it('refuses changing something that is not a draft', async () => {
    const m = fake.addMessage(SUPPORT, { subject: 'received' });
    expect(
      (await fails('m365_mail_draft_update', { mailbox: SUPPORT, draft_id: m.id, subject: 'x' }))
        .code,
    ).toBe('invalid_argument');
    expect((await fails('m365_mail_draft_send', { mailbox: SUPPORT, draft_id: m.id })).code).toBe(
      'invalid_argument',
    );
  });
});

describe('sending', () => {
  it('sends a new message from a shared mailbox after confirmation', async () => {
    const args = {
      mailbox: SUPPORT,
      to: [{ address: 'dave@fabrikam.com', name: 'Dave' }],
      cc: ['eve@contoso.com'],
      subject: 'Status',
      body: 'All good.',
    };
    const first = await ok('m365_mail_message_send', args);
    expect(fake.sent).toHaveLength(0);
    expect(first.preview).toMatchObject({
      from: SUPPORT,
      to: ['Dave <dave@fabrikam.com>'],
      cc: ['eve@contoso.com'],
      body_preview: 'All good.',
    });
    // changed arguments do not fit the token
    const err = await fails('m365_mail_message_send', {
      ...args,
      to: ['mallory@evil.com'],
      confirmation_token: first.confirmation_token,
    });
    expect(err.code).toBe('confirmation_invalid');
    await confirmed('m365_mail_message_send', args);
    expect(fake.sent).toEqual([
      {
        mailbox: SUPPORT,
        kind: 'sendMail',
        subject: 'Status',
        to: ['dave@fabrikam.com'],
        cc: ['eve@contoso.com'],
        bcc: [],
        body: 'All good.',
      },
    ]);
    const req = fake.requests.find((r) => r.path.endsWith('/sendMail'))!;
    expect(req.path).toBe(`/v1.0/users/${SUPPORT}/sendMail`);
    expect(JSON.parse(req.body).saveToSentItems).toBe(true);
  });

  it('enforces the recipient domain allow-list and the maximum count', async () => {
    await start({}, { allowedRecipientDomains: 'contoso.com', maxRecipients: 2 });
    const err = await fails('m365_mail_message_send', {
      mailbox: SUPPORT,
      to: ['x@contoso.com', 'y@gmail.com'],
      subject: 's',
      body: 'b',
    });
    expect(err).toMatchObject({
      code: 'recipient_not_allowed',
      details: { refused: ['y@gmail.com'] },
    });
    const tooMany = await fails('m365_mail_message_send', {
      mailbox: SUPPORT,
      to: ['a@contoso.com', 'b@contoso.com'],
      cc: ['c@sub.contoso.com'],
      subject: 's',
      body: 'b',
    });
    expect(tooMany.code).toBe('recipient_not_allowed');
    await confirmed('m365_mail_message_send', {
      mailbox: SUPPORT,
      to: ['a@contoso.com'],
      cc: ['c@sub.contoso.com'],
      subject: 's',
      body: 'b',
    });
    // also applied to drafts and to the actual recipients of a reply
    expect(
      (await fails('m365_mail_draft_create', { mailbox: SUPPORT, to: ['y@gmail.com'], body: 'b' }))
        .code,
    ).toBe('recipient_not_allowed');
    const m = fake.addMessage(SUPPORT, { subject: 'from outside' });
    expect(
      (await fails('m365_mail_message_reply', { mailbox: SUPPORT, message_id: m.id, body: 'b' }))
        .code,
    ).toBe('recipient_not_allowed');
  });

  it('previews the actual reply-all recipients without the own mailbox', async () => {
    const m = fake.addMessage(SUPPORT, {
      subject: 'Plan',
      toRecipients: [
        { emailAddress: { address: SUPPORT } },
        { emailAddress: { address: 'bob@contoso.com' } },
      ],
      ccRecipients: [{ emailAddress: { address: 'carol@contoso.com' } }],
    });
    const { preview } = await confirmed('m365_mail_message_reply', {
      mailbox: SUPPORT,
      message_id: m.id,
      body: 'Agreed',
      reply_all: true,
    });
    expect(preview).toMatchObject({
      to: ['alice@fabrikam.com', 'bob@contoso.com'],
      cc: ['carol@contoso.com'],
      action: 'Reply to all',
    });
    expect(fake.sent[0]).toMatchObject({ kind: 'replyAll', body: 'Agreed' });
  });

  it('forwards to new recipients', async () => {
    const m = fake.addMessage(SUPPORT, { subject: 'Invoice' });
    await confirmed('m365_mail_message_forward', {
      mailbox: SUPPORT,
      message_id: m.id,
      to: ['acct@contoso.com'],
      comment: 'FYI',
    });
    expect(fake.sent[0]).toMatchObject({ kind: 'forward', to: ['acct@contoso.com'], body: 'FYI' });
  });
});

describe('Graph failures', () => {
  it('retries throttled requests that ask for a short wait', async () => {
    fake.injectError({
      path: '/mailFolders',
      status: 429,
      headers: { 'retry-after': '0' },
      body: { error: { code: 'TooManyRequests', message: 'slow down' } },
    });
    await ok('m365_mail_folder_list', { mailbox: SUPPORT });
  });

  it('reports long throttling with the wait time', async () => {
    fake.injectError({ path: '/mailFolders', status: 429, headers: { 'retry-after': '120' } });
    const err = await fails('m365_mail_folder_list', { mailbox: SUPPORT });
    expect(err).toMatchObject({
      code: 'unavailable',
      retryable: true,
      details: { retryAfterSeconds: 120 },
    });
  });

  it('names a mailbox without Exchange Online mailbox', async () => {
    await start({ mailboxes: { [SUPPORT]: 'missing', [BOSS]: ['Mail.Read'] } });
    const err = await fails('m365_mail_folder_list', { mailbox: SUPPORT });
    expect(err.message).toBe(`${SUPPORT} has no Exchange Online mailbox.`);
  });
});

describe('auditView', () => {
  it('keeps recipients and ids, hashes bodies and attachment contents', () => {
    const view = auditView({
      mailbox: SUPPORT,
      to: ['a@contoso.com'],
      subject: 's'.repeat(150),
      body: 'secret body',
      content_base64: 'QUJD',
      confirmation_token: 't',
    }) as Data;
    expect(view.to).toEqual(['a@contoso.com']);
    expect(view.subject).toHaveLength(101);
    expect(view.body).toEqual({ chars: 11, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(JSON.stringify(view)).not.toContain('secret body');
    expect(view.content_base64).toMatchObject({ chars: 4 });
  });
});

describe('connector', () => {
  it('builds a client from config and refuses bad mailbox text', async () => {
    const inst = fakeInstance(fake);
    expect(inst.config.tenantId).toBe(FAKE_TENANT);
    expect(inst.config.clientId).toBe(FAKE_CLIENT_ID);
    await expect(
      connector.createClient({ ...inst.config, mailboxes: 'nope' }, inst.secrets, inst.tls),
    ).rejects.toThrow(/not a valid/);
  });
});
