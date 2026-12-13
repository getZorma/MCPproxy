import { z } from 'zod';

/**
 * Instance configuration of the e-mail connector. Everything here is non-secret and shown in the
 * dashboard; the mailbox password is the only secret. Both connections are always encrypted:
 * `tls` (TLS from the first byte) or `starttls` (upgrade, refused when the server does not offer
 * it). There is no plaintext mode, mirroring the gateway's refusal of plain `http://` upstreams.
 */

export const SECURITY_MODES = ['tls', 'starttls'] as const;
export type SecurityMode = (typeof SECURITY_MODES)[number];

/** A DNS host name or an IP literal (IPv6 without brackets). No scheme, port, path or user info. */
export const HOST_RE =
  /^(?:(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*\.?|[0-9A-Fa-f:.]{2,45})$/;

/** `local@domain` with a conservative ASCII local part; the full check lives in `addresses.ts`. */
export const ADDRESS_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9.-]{1,253}$/;

/** One line of printable text: no CR, LF, NUL or other control characters. */
export const SINGLE_LINE_RE = /^[^\p{Cc}]*$/u;

const host = (what: string) =>
  z.string().min(1).max(253).regex(HOST_RE, `${what} must be a host name or IP address`);

const port = z.number().int().min(1).max(65_535);

const folder = z.string().min(1).max(255).regex(SINGLE_LINE_RE, 'Must not contain line breaks');

export const emailConfigSchema = z.object({
  imapHost: host('IMAP server').meta({
    title: 'IMAP server',
    description: 'Host name of the IMAP server, e.g. imap.example.com (no protocol, no port).',
    placeholder: 'imap.example.com',
  }),
  imapPort: port.default(993).meta({
    title: 'IMAP port',
    description: '993 for TLS, 143 for STARTTLS.',
  }),
  imapSecurity: z.enum(SECURITY_MODES).default('tls').meta({
    title: 'IMAP encryption',
    description:
      'tls: encrypted from the start (port 993). starttls: upgraded with STARTTLS before login (port 143); refused if the server does not offer it. Unencrypted connections are not supported.',
  }),
  smtpHost: host('SMTP server').optional().meta({
    title: 'SMTP server',
    description:
      'Host name of the SMTP submission server, e.g. smtp.example.com. Leave empty to disable sending: the send, reply and forward tools then refuse to run.',
    placeholder: 'smtp.example.com',
  }),
  smtpPort: port.default(465).meta({
    title: 'SMTP port',
    description: '465 for TLS, 587 for STARTTLS.',
  }),
  smtpSecurity: z.enum(SECURITY_MODES).default('tls').meta({
    title: 'SMTP encryption',
    description:
      'tls: encrypted from the start (port 465). starttls: upgraded with STARTTLS before login (port 587); refused if the server does not offer it.',
  }),
  username: z.string().min(1).max(320).regex(SINGLE_LINE_RE, 'Must not contain line breaks').meta({
    title: 'Username',
    description: 'Login name for IMAP and SMTP, usually the full e-mail address.',
    placeholder: 'assistant@example.com',
  }),
  fromAddress: z
    .string()
    .max(254)
    .regex(ADDRESS_RE, 'Expected an address like name@example.com')
    .meta({
      title: 'From address',
      description:
        'Sender address of every message this server sends or drafts. Callers cannot choose another one.',
      placeholder: 'assistant@example.com',
    }),
  fromName: z
    .string()
    .max(100)
    .regex(SINGLE_LINE_RE, 'Must not contain line breaks')
    .optional()
    .meta({ title: 'From name', description: 'Display name shown next to the from address.' }),
  allowedRecipients: z
    .string()
    .max(2000)
    .regex(SINGLE_LINE_RE, 'Must not contain line breaks')
    .optional()
    .meta({
      title: 'Allowed recipients',
      description:
        'Optional allow-list for send, reply and forward: domains (example.com) and addresses (name@example.org), separated by commas or spaces. Empty: any recipient is allowed.',
      placeholder: 'example.com, partner@example.org',
    }),
  saveSentCopy: z.boolean().default(true).meta({
    title: 'Save sent messages',
    description:
      'Store a copy of every sent message in the Sent folder. Switch off for providers that do this themselves (e.g. Gmail), to avoid duplicates.',
  }),
  sentFolder: folder.optional().meta({
    title: 'Sent folder',
    description: 'Folder for sent copies. Empty: detected from the server (special-use \\Sent).',
  }),
  draftsFolder: folder.optional().meta({
    title: 'Drafts folder',
    description: 'Folder for drafts. Empty: detected from the server (special-use \\Drafts).',
  }),
});

export const emailSecretSchema = z.object({
  password: z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[^\r\n\0]+$/, 'The password must not contain line breaks')
    .meta({
      title: 'Password',
      description:
        'Mailbox password. Use an app password when the provider offers one; it is encrypted at rest and never shown again.',
    }),
});

export type EmailConfig = z.infer<typeof emailConfigSchema>;
export type EmailSecrets = z.infer<typeof emailSecretSchema>;

/**
 * Config keys that decide where the stored password is sent. The gateway asks for fresh
 * authentication and for the password again when one of them changes (see `endpointKeys` in the
 * connector SDK), so an edit cannot redirect a stored credential to another server.
 */
export const EMAIL_ENDPOINT_KEYS = ['imapHost', 'imapPort', 'smtpHost', 'smtpPort'] as const;

/** One allow-list entry: a whole domain or a single address (both lower case). */
export type AllowedRecipient =
  { kind: 'domain'; value: string } | { kind: 'address'; value: string };

/**
 * Parses the `allowedRecipients` setting. Returns `undefined` for "no restriction" (unset or
 * blank). Throws a plain `Error` naming the first entry that is neither a domain nor an address.
 */
export function parseAllowedRecipients(input: string | undefined): AllowedRecipient[] | undefined {
  const entries = (input ?? '').split(/[\s,;]+/).filter(Boolean);
  if (entries.length === 0) return undefined;
  return entries.map((raw) => {
    const entry = raw.toLowerCase().replace(/^@/, '');
    if (entry.includes('@')) {
      if (!ADDRESS_RE.test(entry)) throw new Error(`Invalid allowed recipient "${raw}"`);
      return { kind: 'address', value: entry };
    }
    if (!HOST_RE.test(entry) || !entry.includes('.') || /^[0-9.:]+$/.test(entry)) {
      throw new Error(`Invalid allowed recipient "${raw}"`);
    }
    return { kind: 'domain', value: entry.replace(/\.$/, '') };
  });
}

/** What a change of the allow-list asks for, in the words of the re-authentication prompt. */
export const ALLOW_LIST_LOOSENING = 'loosen the allowed recipients';

function allowListOf(value: unknown): AllowedRecipient[] | undefined | 'invalid' {
  if (value !== undefined && typeof value !== 'string') return 'invalid';
  try {
    return parseAllowedRecipients(value);
  } catch {
    return 'invalid';
  }
}

/**
 * Whether saving `after` over `before` widens who the server may send to: the allow-list is
 * removed, or it gains a domain or address the old list did not cover. Narrowing, reordering and
 * rewriting the same entries are not loosening. An unparseable new list refuses every send, so it
 * is not loosening either, but an unparseable stored list counts as "nothing allowed": any valid
 * list replacing it is loosening, so "break it, then replace it" is no way around the gate.
 */
export function allowListLoosening(
  before: Record<string, unknown>,
  after: { allowedRecipients?: string | undefined },
): string | undefined {
  const next = allowListOf(after.allowedRecipients);
  if (next === 'invalid') return undefined;
  const previous = allowListOf(before.allowedRecipients);
  if (previous === undefined) return undefined; // no restriction before: nothing to loosen
  if (next === undefined) return ALLOW_LIST_LOOSENING;
  if (previous === 'invalid') return ALLOW_LIST_LOOSENING;

  const domains = new Set(previous.filter((e) => e.kind === 'domain').map((e) => e.value));
  const addresses = new Set(previous.filter((e) => e.kind === 'address').map((e) => e.value));
  const covered = (entry: AllowedRecipient): boolean =>
    entry.kind === 'domain'
      ? domains.has(entry.value)
      : addresses.has(entry.value) ||
        domains.has(entry.value.slice(entry.value.lastIndexOf('@') + 1));
  return next.every(covered) ? undefined : ALLOW_LIST_LOOSENING;
}
