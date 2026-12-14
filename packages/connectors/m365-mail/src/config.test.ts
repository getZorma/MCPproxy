import { describe, expect, it } from 'vitest';
import {
  checkM365MailInput,
  domainAllowed,
  m365MailConfigSchema,
  M365_MAIL_LOOSENING,
  m365MailConfigLoosening,
  parseDomains,
  parseMailboxes,
} from './config.ts';
import type { M365MailConfig } from './config.ts';
import { createClientCertificate } from './testing.ts';

describe('parseMailboxes', () => {
  it('reads address, rights and label per line', () => {
    const r = parseMailboxes(
      '# comment\nSupport@Contoso.com | modify, send | Support (shared)\n\nboss@contoso.com\ninvoices@contoso.com | read delete',
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.map((m) => [m.address, [...m.rights], m.label])).toEqual([
      ['support@contoso.com', ['modify', 'send'], 'Support (shared)'],
      ['boss@contoso.com', [], undefined],
      ['invoices@contoso.com', ['delete'], undefined],
    ]);
  });

  it('accepts ; as separator for single-line input', () => {
    const r = parseMailboxes('a@contoso.com|send; b@contoso.com');
    expect(r.ok && r.value.map((m) => m.address)).toEqual(['a@contoso.com', 'b@contoso.com']);
  });

  it('reports bad addresses, unknown rights, duplicates and empty lists', () => {
    expect(parseMailboxes('nope')).toMatchObject({ ok: false });
    expect(parseMailboxes('a@contoso.com | admin')).toEqual({
      ok: false,
      errors: ['Entry 1: unknown right "admin" (allowed: modify, send, delete)'],
    });
    expect(parseMailboxes('a@contoso.com\nA@contoso.com')).toMatchObject({
      ok: false,
      errors: ['Entry 2: a@contoso.com is listed twice'],
    });
    expect(parseMailboxes(' \n# only a comment')).toEqual({
      ok: false,
      errors: ['Enter at least one mailbox'],
    });
  });
});

describe('recipient domains', () => {
  it('parses and matches subdomains', () => {
    const r = parseDomains('contoso.com, @Fabrikam.com\nsub.example.org');
    expect(r).toEqual({ ok: true, value: ['contoso.com', 'fabrikam.com', 'sub.example.org'] });
    expect(domainAllowed('mail.contoso.com', ['contoso.com'])).toBe(true);
    expect(domainAllowed('evilcontoso.com', ['contoso.com'])).toBe(false);
    expect(parseDomains('not a domain!')).toMatchObject({ ok: false });
  });
});

const base: M365MailConfig = m365MailConfigSchema.parse({
  tenantId: 'contoso.onmicrosoft.com',
  clientId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  authMethod: 'client_secret',
  mailboxes: 'support@contoso.com | modify\nboss@contoso.com',
  allowedRecipientDomains: 'contoso.com',
});

describe('config schema', () => {
  it('normalises tenant and client id and reports mailbox errors on the field', () => {
    const r = m365MailConfigSchema.safeParse({
      tenantId: ' Contoso.OnMicrosoft.com ',
      clientId: 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE',
      mailboxes: 'x',
    });
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.path.join('.'))).toEqual(['mailboxes']);
    expect(base.tenantId).toBe('contoso.onmicrosoft.com');
    expect(base.maxRecipients).toBe(20);
    expect(base.authMethod).toBe('client_secret');
  });
});

describe('checkM365MailInput', () => {
  it('requires the secret that matches the credential type', () => {
    expect(checkM365MailInput(base, {})).toEqual({
      'secrets.clientSecret': ['Required for a client secret'],
    });
    expect(checkM365MailInput(base, { clientSecret: 'x' })).toBeNull();
    const cert = { ...base, authMethod: 'certificate' as const };
    expect(Object.keys(checkM365MailInput(cert, {}) ?? {})).toEqual([
      'secrets.certificatePem',
      'secrets.privateKeyPem',
    ]);
  });

  it('accepts a matching certificate and key, even with the line breaks lost', () => {
    const cert = { ...base, authMethod: 'certificate' as const };
    const a = createClientCertificate();
    expect(
      checkM365MailInput(cert, { certificatePem: a.certPem, privateKeyPem: a.keyPem }),
    ).toBeNull();
    const flat = (pem: string) => pem.replace(/\n/g, ' ');
    expect(
      checkM365MailInput(cert, { certificatePem: flat(a.certPem), privateKeyPem: flat(a.keyPem) }),
    ).toBeNull();
    const b = createClientCertificate();
    expect(
      checkM365MailInput(cert, { certificatePem: a.certPem, privateKeyPem: b.keyPem }),
    ).toEqual({
      'secrets.privateKeyPem': ['The private key does not belong to the certificate'],
    });
  });
});

describe('m365MailConfigLoosening', () => {
  const next = (patch: Partial<M365MailConfig>) => ({ ...base, ...patch });
  const loosens = (before: Record<string, unknown>, after: M365MailConfig) =>
    m365MailConfigLoosening(before, after) !== undefined;
  it('is true for added mailboxes, added rights, another app and looser recipient rules', () => {
    expect(loosens(base, next({ mailboxes: `${base.mailboxes}\nnew@contoso.com` }))).toBe(true);
    expect(
      loosens(base, next({ mailboxes: 'support@contoso.com | modify send\nboss@contoso.com' })),
    ).toBe(true);
    expect(loosens(base, next({ clientId: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee' }))).toBe(true);
    expect(loosens(base, next({ allowedRecipientDomains: '' }))).toBe(true);
    expect(loosens(base, next({ allowedRecipientDomains: 'contoso.com, gmail.com' }))).toBe(true);
    expect(loosens(base, next({ maxRecipients: 50 }))).toBe(true);
  });

  it('is false for narrowing changes and labels', () => {
    expect(loosens(base, next({ mailboxes: 'support@contoso.com | | Support' }))).toBe(false);
    expect(loosens(base, next({ mailboxes: 'boss@contoso.com' }))).toBe(false);
    expect(loosens(base, next({ allowedRecipientDomains: 'sales.contoso.com' }))).toBe(false);
    expect(loosens(base, next({ maxRecipients: 5 }))).toBe(false);
    expect(loosens(base, base)).toBe(false);
  });

  it('names the change for the re-authentication prompt', () => {
    expect(m365MailConfigLoosening(base, next({ maxRecipients: 50 }))).toBe(M365_MAIL_LOOSENING);
    expect(m365MailConfigLoosening(base, next({ maxRecipients: 5 }))).toBeUndefined();
  });

  it('tolerates a stored config that does not parse and treats it as the narrowest', () => {
    const { tenantId, clientId } = base;
    // No readable mailbox list: every mailbox is new.
    expect(loosens({ tenantId, clientId, mailboxes: 42, maxRecipients: 20 }, base)).toBe(true);
    // No readable recipient limit: counts as raised.
    expect(loosens({ ...base, maxRecipients: 'many' }, base)).toBe(true);
    expect(() => m365MailConfigLoosening({}, base)).not.toThrow();
  });
});
