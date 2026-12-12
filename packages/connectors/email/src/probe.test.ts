import { formatFingerprint } from '@zorma/connector-sdk';
import { createTestCertificates } from '@zorma/connector-sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { capabilityMatrix, toolRequirements } from './capabilities.ts';
import type { CapabilityState } from './capabilities.ts';
import type { EmailClient } from './client.ts';
import { probe } from './probe.ts';
import { createFakeClient, FAKE_PASSWORD, startFakeMail } from './testing.ts';
import type { FakeClientOverrides, FakeMail, FakeMailOptions } from './testing.ts';

const TOOLS = [
  'email_folder_list',
  'email_message_list',
  'email_message_get',
  'email_attachment_get',
  'email_thread_get',
  'email_message_mark',
  'email_message_move',
  'email_message_copy',
  'email_folder_create',
  'email_draft_save',
  'email_message_send',
  'email_message_reply',
  'email_message_forward',
  'email_message_delete',
  'email_folder_delete',
];

const certs = createTestCertificates({ hosts: ['127.0.0.1', 'localhost'] });
const otherCa = createTestCertificates({ hosts: ['127.0.0.1'] });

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

const signal = () => new AbortController().signal;
const stepStatus = (r: { steps?: { name: string; status: string }[] }) =>
  Object.fromEntries((r.steps ?? []).map((s) => [s.name, s.status]));
const warningCodes = (r: { warnings?: { code: string }[] }) =>
  (r.warnings ?? []).map((w) => w.code);

describe('probe', () => {
  it('runs every step and reports facts, capabilities and the certificate', async () => {
    const { client, fake } = await setup();
    const result = await probe(client, signal(), TOOLS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(stepStatus(result)).toEqual({
      imap_connect: 'ok',
      imap_login: 'ok',
      imap_folders: 'ok',
      smtp_connect: 'ok',
      smtp_login: 'ok',
    });
    expect(result.message).toBe(
      'Connected to 127.0.0.1 as assistant@example.test (9 folders); SMTP submission ready; 15 of 15 tools usable.',
    );
    expect(result.version).toBe('zorma-fake-imap 1.0');
    expect(result.facts).toMatchObject({
      imap_host: '127.0.0.1',
      folders: 9,
      inbox_messages: 10,
      sent_folder: 'Sent',
      drafts_folder: 'Drafts',
      trash_folder: 'Trash',
      smtp_configured: true,
      smtp_size_limit: 30 * 1024 * 1024,
      imap_move: true,
      imap_uidplus: true,
      imap_special_use: true,
    });
    expect(result.capabilities?.every((c) => c.status === 'allowed')).toBe(true);
    expect(result.certificate?.fingerprintSha256).toBe(certs.leaf.fingerprintSha256);
    expect(warningCodes(result)).toEqual(['recipients_unrestricted']);
    // nothing sent, nothing changed
    expect(fake.deliveries).toHaveLength(0);
    expect(fake.store.messages('INBOX')).toHaveLength(10);
    expect(fake.stats.imapCommands).not.toEqual(
      expect.arrayContaining(['APPEND', 'UID STORE', 'STORE', 'EXPUNGE', 'CREATE', 'DELETE']),
    );
  });

  it('skips SMTP when it is not configured', async () => {
    const { client } = await setup(
      { smtp: false },
      { config: { allowedRecipients: 'example.com' } },
    );
    const result = await probe(client, signal(), TOOLS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(stepStatus(result)).toMatchObject({ smtp_connect: 'skipped', smtp_login: 'skipped' });
    expect(result.message).toContain('sending disabled');
    expect(result.message).toContain('12 of 15 tools usable');
    expect(warningCodes(result)).toEqual(['smtp_not_configured']);
    const send = result.capabilities?.find((c) => c.tool === 'email_message_send');
    expect(send).toEqual({
      tool: 'email_message_send',
      status: 'denied',
      missing: ['SMTP server is not configured or not working'],
    });
    expect(result.facts?.smtp_configured).toBe(false);
  });

  it('warns about missing folders, UIDPLUS, insecure TLS and a differing from address', async () => {
    const { client } = await setup(
      { seed: false, imapCapabilities: { uidplus: false, move: false } },
      {
        mode: 'insecure',
        config: { fromAddress: 'team@example.test', allowedRecipients: 'example.com' },
      },
    );
    const result = await probe(client, signal(), TOOLS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(warningCodes(result)).toEqual([
      'tls_insecure',
      'no_sent_folder',
      'no_drafts_folder',
      'no_uidplus',
      'from_differs_from_username',
    ]);
    const insecure = result.warnings!.find((w) => w.code === 'tls_insecure')!;
    expect(insecure.message).toContain(formatFingerprint(certs.leaf.fingerprintSha256));
    const caps = Object.fromEntries(result.capabilities!.map((c) => [c.tool, c.status]));
    expect(caps).toMatchObject({
      email_draft_save: 'denied',
      email_message_delete: 'partial',
      email_message_move: 'partial',
      email_message_copy: 'allowed',
    });
  });

  it('warns when a configured folder does not exist', async () => {
    const { client } = await setup(
      {},
      { config: { sentFolder: 'Gesendet', allowedRecipients: 'example.com' } },
    );
    const result = await probe(client, signal(), TOOLS);
    expect(result.ok).toBe(true);
    expect(warningCodes(result)).toEqual(['sent_folder_missing', 'no_sent_folder']);
  });

  it('fails with kind tls in system mode and shows the presented certificate', async () => {
    const { client, fake } = await setup({}, { mode: 'system' });
    const result = await probe(client, signal(), TOOLS);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('tls');
    expect(result.observedFingerprintSha256).toBe(certs.leaf.fingerprintSha256);
    expect(result.certificate?.fingerprintSha256).toBe(certs.leaf.fingerprintSha256);
    expect(result.message).toContain(`Presented certificate: issuer "`);
    expect(result.message).toContain(formatFingerprint(certs.leaf.fingerprintSha256));
    expect(stepStatus(result)).toEqual({
      imap_connect: 'failed',
      imap_login: 'skipped',
      imap_folders: 'skipped',
      smtp_connect: 'skipped',
      smtp_login: 'skipped',
    });
    expect(fake.stats.credentialsSeen).toBe(false);
  });

  it('fails with kind auth on a wrong password', async () => {
    const { client } = await setup({ seed: false }, { password: `${FAKE_PASSWORD}x` });
    const result = await probe(client, signal(), TOOLS);
    expect(result).toMatchObject({ ok: false, kind: 'auth' });
    expect(stepStatus(result)).toMatchObject({
      imap_connect: 'ok',
      imap_login: 'failed',
      imap_folders: 'skipped',
    });
    expect(JSON.stringify(result)).not.toContain(FAKE_PASSWORD);
  });

  it('fails with kind network and timeout', async () => {
    const { fake } = await setup({ seed: false });
    const down = createFakeClient(fake, { config: { imapPort: 1 } });
    clients.push(down);
    const network = await probe(down, signal(), TOOLS);
    expect(network).toMatchObject({ ok: false, kind: 'network' });
    expect(network.message).toContain('ECONNREFUSED');

    const slow = createFakeClient(fake, { operationTimeoutMs: 500 });
    clients.push(slow);
    fake.inject({ protocol: 'imap', command: 'LOGIN', delayMs: 2_000 });
    expect(await probe(slow, signal(), TOOLS)).toMatchObject({ ok: false, kind: 'timeout' });
  });

  it('reports SMTP failures as such', async () => {
    const { client, fake } = await setup({ seed: false });
    fake.inject({
      protocol: 'smtp',
      stage: 'auth',
      code: 535,
      message: '5.7.8 Authentication failed',
    });
    const auth = await probe(client, signal(), TOOLS);
    expect(auth).toMatchObject({ ok: false, kind: 'auth' });
    expect(auth.message).toMatch(/^SMTP: The SMTP server rejected the username or password/);
    expect(stepStatus(auth)).toMatchObject({
      imap_folders: 'ok',
      smtp_connect: 'ok',
      smtp_login: 'failed',
    });

    const down = createFakeClient(fake, { config: { smtpPort: 1 } });
    clients.push(down);
    const network = await probe(down, signal(), TOOLS);
    expect(network).toMatchObject({ ok: false, kind: 'network' });
    expect(network.message).toBe('SMTP: Could not reach the SMTP server (ECONNREFUSED).');
    expect(stepStatus(network)).toMatchObject({ smtp_connect: 'failed', smtp_login: 'skipped' });
  });

  it('reports an untrusted SMTP certificate with its details', async () => {
    const { client } = await setup({ seed: false, smtpCertificates: otherCa });
    const result = await probe(client, signal(), TOOLS);
    expect(result).toMatchObject({
      ok: false,
      kind: 'tls',
      observedFingerprintSha256: otherCa.leaf.fingerprintSha256,
    });
    expect(result.message).toMatch(/^SMTP: The SMTP server certificate is not trusted/);
    expect(result.message).toContain('Presented certificate');
  });

  it('explains a pinned SMTP certificate that differs from the IMAP one', async () => {
    const { client } = await setup({ seed: false, smtpCertificates: otherCa }, { mode: 'pinned' });
    const result = await probe(client, signal(), TOOLS);
    expect(result).toMatchObject({
      ok: false,
      kind: 'tls',
      observedFingerprintSha256: otherCa.leaf.fingerprintSha256,
    });
    expect(result.message).toContain('presents a different certificate than the pinned one');
    expect(result.message).toContain('custom CA');
    expect(result.message).toContain(formatFingerprint(otherCa.leaf.fingerprintSha256));
  });
});

describe('capability matrix', () => {
  const full: CapabilityState = {
    imap: true,
    smtp: true,
    draftsFolder: true,
    uidplus: true,
    move: true,
  };

  it('covers every tool of the catalogue', () => {
    expect(Object.keys(toolRequirements()).sort()).toEqual([...TOOLS].sort());
    expect(capabilityMatrix(full, TOOLS).every((c) => c.status === 'allowed')).toBe(true);
  });

  it('denies, restricts and passes unknown tools', () => {
    const m = capabilityMatrix({ ...full, smtp: false, draftsFolder: false, uidplus: false }, [
      ...TOOLS,
      'email_future_tool',
    ]);
    const by = Object.fromEntries(m.map((c) => [c.tool, c]));
    expect(by.email_message_reply).toMatchObject({ status: 'denied' });
    expect(by.email_draft_save!.missing![0]).toMatch(/Drafts folder/);
    expect(by.email_message_delete).toMatchObject({ status: 'partial' });
    expect(by.email_message_delete!.missing![0]).toMatch(/UIDPLUS/);
    expect(by.email_message_move).toMatchObject({ status: 'allowed' });
    expect(by.email_future_tool).toEqual({ tool: 'email_future_tool', status: 'allowed' });
    expect(capabilityMatrix({ ...full, imap: false }, ['email_folder_list'])[0]!.status).toBe(
      'denied',
    );
    expect(
      capabilityMatrix({ ...full, uidplus: false, move: false }, ['email_message_move'])[0]!.status,
    ).toBe('partial');
  });
});
