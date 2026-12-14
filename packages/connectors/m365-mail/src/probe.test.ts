import { afterEach, describe, expect, it } from 'vitest';
import type { ProbeResult } from '@zorma/connector-sdk';
import { createClientCertificate, fakeConnector, fakeInstance, startFakeGraph } from './testing.ts';
import type { FakeGraph, FakeGraphOptions } from './testing.ts';

let fake: FakeGraph;
afterEach(async () => {
  await fake.close();
});

async function probeWith(
  opts: FakeGraphOptions = {},
  overrides: Parameters<typeof fakeInstance>[1] = {},
  secrets?: Record<string, string>,
  configPatch: Record<string, unknown> = {},
): Promise<ProbeResult> {
  fake = await startFakeGraph(opts);
  const connector = fakeConnector(fake);
  const inst = fakeInstance(fake, overrides);
  const client = await connector.createClient(
    { ...inst.config, ...configPatch },
    secrets ?? inst.secrets,
    inst.tls,
  );
  try {
    return await connector.testConnection(client, AbortSignal.timeout(10_000));
  } finally {
    await connector.disposeClient!(client);
  }
}

const byTool = (r: ProbeResult) =>
  Object.fromEntries((r.capabilities ?? []).map((c) => [c.tool, c.status]));
const codes = (r: ProbeResult) => (r.warnings ?? []).map((w) => w.code);

describe('testConnection', () => {
  it('signs in, reads every mailbox and maps rights to tools', async () => {
    const r = await probeWith();
    expect(r.ok).toBe(true);
    expect(r.steps!.map((s) => [s.name, s.status])).toEqual([
      ['token', 'ok'],
      ['mailboxes', 'ok'],
    ]);
    expect(r.facts).toMatchObject({
      mailboxes: 2,
      mailboxes_reachable: 2,
      credential: 'client_secret',
    });
    const t = byTool(r);
    expect(t.m365_mail_message_search).toBe('allowed');
    // only support@ has modify/send/delete
    expect(t.m365_mail_message_send).toBe('partial');
    expect(t.m365_mail_message_delete).toBe('partial');
    expect(codes(r)).toContain('roles_not_verifiable');
    expect(codes(r)).not.toContain('tenant_wide_mail_access');
    // nothing was changed or sent
    expect(fake.requests.every((q) => q.method === 'GET' || q.path.endsWith('/token'))).toBe(true);
  });

  it('warns about tenant-wide Entra mail permissions', async () => {
    const r = await probeWith({ tokenRoles: ['Mail.ReadWrite', 'User.Read.All'] });
    expect(r.ok).toBe(true);
    expect(codes(r)).toContain('tenant_wide_mail_access');
    expect(r.facts?.app_roles).toBe('Mail.ReadWrite, User.Read.All');
  });

  it('reports mailboxes outside the Exchange scope', async () => {
    const r = await probeWith({
      mailboxes: { 'support@contoso.com': ['Mail.Read'], 'boss@contoso.com': [] },
    });
    expect(r.ok).toBe(true);
    expect(codes(r)).toContain('mailboxes_unreachable');
    expect(r.steps![1]!.message).toContain('boss@contoso.com');
    expect(byTool(r).m365_mail_message_get).toBe('partial');
  });

  it('fails when no mailbox can be read', async () => {
    const r = await probeWith({ mailboxes: { 'support@contoso.com': [], 'boss@contoso.com': [] } });
    expect(r).toMatchObject({ ok: false, kind: 'auth' });
    expect(r.message).toContain('none of the 2 mailboxes');
  });

  it('fails with the Entra reason for bad credentials', async () => {
    const r = await probeWith({}, {}, { clientSecret: 'wrong' });
    expect(r).toMatchObject({ ok: false, kind: 'auth' });
    expect(r.message).toContain('AADSTS7000215');
    expect(r.steps!.map((s) => s.status)).toEqual(['failed', 'skipped']);
  });

  it('flags tools no mailbox may use', async () => {
    const r = await probeWith({}, { mailboxes: 'support@contoso.com | modify\nboss@contoso.com' });
    expect(codes(r)).toContain('tool_unusable');
    expect(byTool(r).m365_mail_message_send).toBe('denied');
    expect(byTool(r).m365_mail_message_move).toBe('partial');
  });

  it('reports the certificate and warns before it expires', async () => {
    const cert = createClientCertificate(10);
    const r = await probeWith(
      { clientCertificatePem: cert.certPem },
      {},
      { certificatePem: cert.certPem, privateKeyPem: cert.keyPem },
      { authMethod: 'certificate' },
    );
    expect(r.ok).toBe(true);
    expect(r.facts?.credential).toBe('certificate');
    expect(codes(r)).toContain('certificate_expiring');
  });
});
