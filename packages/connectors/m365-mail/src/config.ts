import { z } from 'zod';
import { isDomain, isGuid, normalizeAddress } from './ids.ts';
import { parsePrivateKey, parseCertificate } from './pem.ts';

/** Rights a mailbox can have in addition to reading (which is always allowed). */
export const MAILBOX_RIGHTS = ['modify', 'send', 'delete'] as const;
export type MailboxRight = (typeof MAILBOX_RIGHTS)[number];

export interface MailboxEntry {
  /** Lower-cased primary SMTP address; this value, never the caller's, goes into URLs. */
  address: string;
  label?: string;
  rights: ReadonlySet<MailboxRight>;
}

export const MAX_MAILBOXES = 50;

/**
 * Parses the mailbox list of the instance config. One mailbox per line (`;` also separates
 * entries, for single-line inputs):
 *
 *     support@contoso.com | modify, send | Support (shared)
 *     management@contoso.com
 *
 * Fields: address, rights (comma- or space-separated subset of `modify`, `send`, `delete`;
 * empty = read only), label. Blank lines and lines starting with `#` are ignored.
 */
export function parseMailboxes(
  text: string,
): { ok: true; value: MailboxEntry[] } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const out: MailboxEntry[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n|;/);
  lines.forEach((raw, idx) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const where = `Entry ${idx + 1}`;
    const [addrPart = '', rightsPart = '', ...labelParts] = line.split('|');
    const address = normalizeAddress(addrPart);
    if (!address) {
      errors.push(`${where}: "${addrPart.trim().slice(0, 80)}" is not a valid e-mail address`);
      return;
    }
    if (seen.has(address)) {
      errors.push(`${where}: ${address} is listed twice`);
      return;
    }
    const rights = new Set<MailboxRight>();
    for (const token of rightsPart.split(/[\s,]+/).filter(Boolean)) {
      const t = token.toLowerCase();
      if (t === 'read') continue;
      if (!(MAILBOX_RIGHTS as readonly string[]).includes(t)) {
        errors.push(
          `${where}: unknown right "${token.slice(0, 40)}" (allowed: ${MAILBOX_RIGHTS.join(', ')})`,
        );
        return;
      }
      rights.add(t as MailboxRight);
    }
    const label = labelParts.join('|').replace(/\s+/g, ' ').trim().slice(0, 100);
    seen.add(address);
    out.push({ address, rights, ...(label ? { label } : {}) });
  });
  if (errors.length === 0 && out.length === 0) errors.push('Enter at least one mailbox');
  if (out.length > MAX_MAILBOXES) errors.push(`At most ${MAX_MAILBOXES} mailboxes`);
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: out };
}

/** Parses the recipient-domain allow-list (separated by commas, spaces or line breaks). */
export function parseDomains(
  text: string,
): { ok: true; value: string[] } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const out = new Set<string>();
  for (const token of text.split(/[\s,;]+/).filter(Boolean)) {
    const d = token.toLowerCase().replace(/^@/, '');
    if (!isDomain(d)) errors.push(`"${token.slice(0, 80)}" is not a domain`);
    else out.add(d);
  }
  if (out.size > 100) errors.push('At most 100 domains');
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: [...out] };
}

/** True when `domain` is one of `allowed` or a subdomain of one. */
export function domainAllowed(domain: string, allowed: readonly string[]): boolean {
  return allowed.some((a) => domain === a || domain.endsWith(`.${a}`));
}

export const m365MailConfigSchema = z.object({
  tenantId: z
    .string()
    .trim()
    .toLowerCase()
    .refine(
      (v) => isGuid(v) || isDomain(v),
      'Enter the directory (tenant) ID or a verified domain such as contoso.onmicrosoft.com',
    )
    .meta({
      title: 'Tenant',
      description:
        'Directory (tenant) ID of your Microsoft 365 tenant, or its verified domain (contoso.onmicrosoft.com). Shown on the Overview page of the app registration.',
    }),
  clientId: z
    .string()
    .trim()
    .toLowerCase()
    .refine(isGuid, 'Enter the application (client) ID, a GUID')
    .meta({
      title: 'Application (client) ID',
      description: 'From the Overview page of the app registration in Microsoft Entra ID.',
    }),
  authMethod: z.enum(['certificate', 'client_secret']).default('certificate').meta({
    title: 'Credential type',
    description:
      '"certificate" (recommended by Microsoft): upload the certificate to the app registration and enter it and its private key below. "client_secret": a secret from "Certificates & secrets".',
  }),
  mailboxes: z
    .string()
    .max(20_000)
    .superRefine((v, ctx) => {
      const r = parseMailboxes(v);
      if (!r.ok) for (const message of r.errors) ctx.addIssue({ code: 'custom', message });
    })
    .meta({
      title: 'Mailboxes',
      multiline: true,
      placeholder:
        'support@contoso.com | modify, send | Support (shared)\nmanagement@contoso.com | | Management',
      description:
        'One mailbox per line: address | rights | label. Reading is always allowed; rights adds "modify" (flags, move, folders, drafts), "send" (send, reply, forward) and "delete" (permanent delete). Leave rights empty for read-only. User and shared mailboxes are entered the same way, by their primary SMTP address. The app must also be allowed to reach each mailbox in Exchange Online (RBAC for Applications).',
    }),
  allowedRecipientDomains: z
    .string()
    .max(5_000)
    .default('')
    .superRefine((v, ctx) => {
      const r = parseDomains(v);
      if (!r.ok) for (const message of r.errors) ctx.addIssue({ code: 'custom', message });
    })
    .meta({
      title: 'Allowed recipient domains',
      placeholder: 'contoso.com, fabrikam.com',
      description:
        'Optional. When set, mail can only be sent, replied or forwarded to addresses in these domains (and their subdomains), and drafts can only address them. Leave empty to allow any recipient.',
    }),
  maxRecipients: z.number().int().min(1).max(100).default(20).meta({
    title: 'Maximum recipients per message',
    description: 'To, Cc and Bcc together.',
  }),
});

export const m365MailSecretSchema = z.object({
  certificatePem: z.string().max(20_000).optional().meta({
    title: 'Certificate (PEM)',
    multiline: true,
    description:
      'Certificate credential only: the public certificate uploaded to the app registration, "-----BEGIN CERTIFICATE-----" … "-----END CERTIFICATE-----".',
  }),
  privateKeyPem: z.string().max(20_000).optional().meta({
    title: 'Private key (PEM)',
    multiline: true,
    description:
      'Certificate credential only: the unencrypted RSA private key of the certificate (PKCS#8 "BEGIN PRIVATE KEY" or PKCS#1 "BEGIN RSA PRIVATE KEY").',
  }),
  clientSecret: z
    .string()
    .max(1024)
    .regex(/^[\x21-\x7e]+$/, 'Visible characters only, without spaces')
    .optional()
    .meta({
      title: 'Client secret',
      description: 'Client secret credential only: the secret value (not the secret ID).',
    }),
});

export type M365MailConfig = z.infer<typeof m365MailConfigSchema>;
export type M365MailSecrets = z.infer<typeof m365MailSecretSchema>;

/** Cross-field rules (`ConnectorDefinition.checkInput`). */
export function checkM365MailInput(
  cfg: M365MailConfig,
  secrets: M365MailSecrets,
): Record<string, string[]> | null {
  const errors: Record<string, string[]> = {};
  if (cfg.authMethod === 'client_secret') {
    if (!secrets.clientSecret) errors['secrets.clientSecret'] = ['Required for a client secret'];
  } else {
    const cert = secrets.certificatePem ? parseCertificate(secrets.certificatePem) : undefined;
    const key = secrets.privateKeyPem ? parsePrivateKey(secrets.privateKeyPem) : undefined;
    if (!secrets.certificatePem) {
      errors['secrets.certificatePem'] = ['Required for a certificate credential'];
    } else if (!cert?.ok) {
      errors['secrets.certificatePem'] = [cert?.error ?? 'Not a PEM certificate'];
    }
    if (!secrets.privateKeyPem) {
      errors['secrets.privateKeyPem'] = ['Required for a certificate credential'];
    } else if (!key?.ok) {
      errors['secrets.privateKeyPem'] = [key?.error ?? 'Not a PEM private key'];
    }
    if (cert?.ok && key?.ok && !cert.value.checkPrivateKey(key.value)) {
      errors['secrets.privateKeyPem'] = ['The private key does not belong to the certificate'];
    }
  }
  return Object.keys(errors).length > 0 ? errors : null;
}

/** How the re-authentication prompt names a config change that widens the reach. */
export const M365_MAIL_LOOSENING = 'extend what the server can reach';

/**
 * Whether saving `after` over `before` lets the instance reach more than before
 * (`ConnectorDefinition.configLoosening`): another tenant or app, an added mailbox, an added
 * right, a lifted or loosened recipient rule. `before` is the stored config and may not parse: an
 * unreadable mailbox list counts as "no mailbox", so every mailbox that replaces it is new, and
 * an unreadable recipient limit counts as raised.
 */
export function m365MailConfigLoosening(
  before: Record<string, unknown>,
  after: M365MailConfig,
): string | undefined {
  return widensReach(before, after) ? M365_MAIL_LOOSENING : undefined;
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function widensReach(prev: Record<string, unknown>, next: M365MailConfig): boolean {
  if (prev.tenantId !== next.tenantId || prev.clientId !== next.clientId) return true;
  const before = parseMailboxes(textOf(prev.mailboxes));
  const after = parseMailboxes(next.mailboxes);
  if (!after.ok) return false; // rejected by the schema anyway
  const old = new Map(before.ok ? before.value.map((m) => [m.address, m.rights]) : []);
  for (const m of after.value) {
    const had = old.get(m.address);
    if (!had) return true;
    for (const r of m.rights) if (!had.has(r)) return true;
  }
  const domainsBefore = parseDomains(textOf(prev.allowedRecipientDomains));
  const domainsAfter = parseDomains(next.allowedRecipientDomains);
  if (domainsBefore.ok && domainsAfter.ok) {
    const was = domainsBefore.value;
    const now = domainsAfter.value;
    if (was.length > 0 && now.length === 0) return true;
    if (was.length > 0 && now.some((d) => !domainAllowed(d, was))) return true;
  }
  return typeof prev.maxRecipients !== 'number' || next.maxRecipients > prev.maxRecipients;
}
