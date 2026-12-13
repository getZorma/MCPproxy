import { domainToASCII } from 'node:url';
import addressparser from 'nodemailer/lib/addressparser';
import { detectMimeType } from 'nodemailer/lib/mime-funcs';
import { z } from 'zod';
import type { AllowedRecipient } from './config.ts';
import { stripInvisible } from './content.ts';
import { EmailError } from './errors.ts';
import {
  MAX_ATTACHMENT_FILENAME_CHARS,
  MAX_COMPOSE_ATTACHMENT_BYTES,
  MAX_COMPOSE_ATTACHMENTS,
  MAX_COMPOSE_BODY_CHARS,
  MAX_RECIPIENTS,
  MAX_SUBJECT_CHARS,
} from './limits.ts';

/** One validated mailbox. `address` has a lower-case ASCII (punycode) domain. */
export interface Recipient {
  address: string;
  name?: string;
}

export interface RecipientSet {
  to: Recipient[];
  cc: Recipient[];
  bcc: Recipient[];
}

export const MAX_DISPLAY_NAME_CHARS = 100;
const MAX_ADDRESS_CHARS = 254;
const MAX_LOCAL_PART_CHARS = 64;

/** Control characters and the Unicode line/paragraph separators. */
const LINE_BREAKING_RE = /[\p{Cc}\u2028\u2029]/u;
const LOCAL_PART_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Characters of an unquoted display name (RFC 5322 atext, spaces, dots and non-ASCII). */
const PLAIN_NAME_RE = /^[^()<>[\]:;@\\,"]*$/;

/** A short, escaped rendering of caller input for error messages. */
function preview(value: string): string {
  const cut = value.length > 80 ? `${value.slice(0, 80)}…` : value;
  return JSON.stringify(cut).replace(
    /[\u0080-\u009F\u2028\u2029\p{Cf}]/gu,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

class RecipientProblem extends Error {}

function fail(problem: string): never {
  throw new RecipientProblem(problem);
}

/** Validates the domain and returns its lower-case ASCII form. */
function normaliseDomain(domain: string): string {
  if (!domain) fail('the domain is missing');
  if (domain.startsWith('[')) fail('IP address literals are not accepted as domain');
  if (/\p{Cf}/u.test(domain)) fail('the domain contains invisible formatting characters');
  if (domain.endsWith('.')) fail('the domain must not end with a dot');
  const ascii = domainToASCII(domain).toLowerCase();
  if (!ascii) fail('the domain is not a valid host name');
  const labels = ascii.split('.');
  if (labels.length < 2) fail('the domain needs at least one dot (e.g. example.com)');
  if (ascii.length > 253) fail('the domain is longer than 253 characters');
  // The label is not quoted: for a reply the address comes from the original message, and this
  // text ends up in an error result, which carries no untrusted-content notice.
  for (const label of labels) {
    if (!LABEL_RE.test(label)) {
      fail('a domain label is not a valid host name label (letters, digits, inner hyphens)');
    }
  }
  if (/^[0-9]+$/.test(labels[labels.length - 1]!)) fail('IP addresses are not accepted as domain');
  return ascii;
}

/** Validates an addr-spec (`local@domain`) and returns it with a normalised domain. */
function normaliseAddrSpec(spec: string): string {
  if (!spec) fail('the address is empty');
  if (spec.startsWith('@')) fail('route addresses (@host:…) are not accepted');
  const at = spec.lastIndexOf('@');
  if (at < 0) fail('the address has no @');
  const local = spec.slice(0, at);
  const domain = spec.slice(at + 1);
  if (!local) fail('the local part (before @) is empty');
  if (local.startsWith('"')) fail('quoted local parts are not accepted');
  if (local.includes('@')) fail('the address contains more than one @');
  if (/[^\x21-\x7E]/.test(local)) fail('the local part must be ASCII without spaces');
  if (local.length > MAX_LOCAL_PART_CHARS) {
    fail(`the local part is longer than ${MAX_LOCAL_PART_CHARS} characters`);
  }
  if (!LOCAL_PART_RE.test(local)) fail('the local part contains characters that are not accepted');
  const address = `${local}@${normaliseDomain(domain)}`;
  if (address.length > MAX_ADDRESS_CHARS) {
    fail(`the address is longer than ${MAX_ADDRESS_CHARS} characters`);
  }
  return address;
}

/**
 * Cleans a display name: invisible and bidi characters are removed (they only disguise text),
 * whitespace is collapsed. Control characters are rejected, never removed.
 */
export function cleanDisplayName(name: string): string | undefined {
  if (LINE_BREAKING_RE.test(name))
    fail('the display name contains a control character or line break');
  const cleaned = stripInvisible(name).normalize('NFC').replace(/\s+/g, ' ').trim();
  if (cleaned.length > MAX_DISPLAY_NAME_CHARS) {
    fail(`the display name is longer than ${MAX_DISPLAY_NAME_CHARS} characters`);
  }
  return cleaned || undefined;
}

function unquote(quoted: string): string {
  let out = '';
  for (let i = 1; i < quoted.length - 1; i++) {
    const c = quoted[i]!;
    if (c === '\\') {
      i += 1;
      if (i >= quoted.length - 1) fail('the quoted display name ends with a backslash');
      out += quoted[i];
    } else if (c === '"') {
      fail('the display name has an unescaped quote');
    } else {
      out += c;
    }
  }
  return out;
}

function parseOne(input: string): Recipient {
  if (LINE_BREAKING_RE.test(input)) fail('it contains a control character or line break');
  const value = input.trim();
  if (!value) fail('it is empty');
  let name: string | undefined;
  let spec: string;
  const angle = /^(.*?)\s*<([^<>]*)>$/s.exec(value);
  if (angle) {
    const rawName = angle[1]!.trim();
    spec = angle[2]!.trim();
    if (rawName.startsWith('"')) {
      if (!/^"(?:[^"\\]|\\.)*"$/s.test(rawName)) fail('the quoted display name is malformed');
      name = unquote(rawName);
    } else {
      if (rawName.includes('"')) fail('the display name has an unbalanced quote');
      if (rawName.includes('(')) fail('comments in parentheses are not accepted');
      if (/[:;]/.test(rawName)) fail('group syntax (name: a@x, b@y;) is not accepted');
      if (rawName.includes(',')) {
        fail('it contains more than one address or a comma in the name (quote the name)');
      }
      if (!PLAIN_NAME_RE.test(rawName)) {
        fail('the display name contains special characters; put it in double quotes');
      }
      name = rawName;
    }
  } else {
    if (value.startsWith('"')) fail('quoted local parts are not accepted');
    if (/[<>]/.test(value)) fail('it has unbalanced angle brackets');
    if (value.includes('(')) fail('comments in parentheses are not accepted');
    if (/[:;]/.test(value) && !value.startsWith('@')) {
      fail('group syntax (name: a@x, b@y;) is not accepted');
    }
    if (/[,\s]/.test(value)) {
      fail('it contains more than one address or spaces; use one entry per address');
    }
    spec = value;
  }
  if (spec.includes('(') || spec.includes(')')) fail('comments in parentheses are not accepted');
  if (/[,;\s]/.test(spec)) fail('it contains more than one address');
  const address = normaliseAddrSpec(spec);
  const display = name === undefined ? undefined : cleanDisplayName(name);
  // Cross-check with nodemailer's parser: it must see exactly this one mailbox, nothing else.
  const parsed = addressparser(value);
  const first = parsed[0];
  if (parsed.length !== 1 || !first || first.group || !first.address) {
    fail('it is not exactly one mailbox');
  }
  if (first.address.toLowerCase() !== spec.toLowerCase()) fail('it is not exactly one mailbox');
  return { address, ...(display ? { name: display } : {}) };
}

/**
 * Parses exactly one mailbox: `a@b.example` or `Display Name <a@b.example>` (the name may be
 * quoted). Anything unusual is rejected with the reason rather than repaired, because a repaired
 * address is one the caller did not write. `field` names the argument in the error.
 */
export function parseRecipient(input: string, field = 'recipient'): Recipient {
  try {
    return parseOne(input);
  } catch (err) {
    if (!(err instanceof RecipientProblem)) throw err;
    throw new EmailError(
      'invalid_argument',
      `Invalid ${field} ${preview(input)}: ${err.message}.`,
      {
        details: { fields: { [field]: err.message } },
      },
    );
  }
}

/** Validates an already split mailbox (e.g. from a parsed message or a `RecipientSet`). */
export function checkRecipient(recipient: {
  address: string;
  name?: string | undefined;
}): Recipient {
  if (LINE_BREAKING_RE.test(recipient.address)) {
    fail('the address contains a control character or line break');
  }
  const address = normaliseAddrSpec(recipient.address.trim());
  const name = recipient.name === undefined ? undefined : cleanDisplayName(recipient.name);
  return { address, ...(name ? { name } : {}) };
}

/** `checkRecipient` that throws `EmailError('invalid_argument')` with `message(problem)`. */
export function validateRecipient(
  recipient: { address: string; name?: string | undefined },
  field: string,
  message: (problem: string) => string = (p) => `Invalid ${field}: ${p}.`,
): Recipient {
  try {
    return checkRecipient(recipient);
  } catch (err) {
    if (!(err instanceof RecipientProblem)) throw err;
    throw new EmailError('invalid_argument', message(err.message), {
      details: { fields: { [field]: err.message } },
    });
  }
}

const FIELDS = ['to', 'cc', 'bcc'] as const;
export type RecipientField = (typeof FIELDS)[number];

/** All recipients of a set in to, cc, bcc order. */
export function allRecipients(set: RecipientSet): Recipient[] {
  return [...set.to, ...set.cc, ...set.bcc];
}

/**
 * Removes duplicates across to, cc and bcc (case-insensitive; the first occurrence wins in the
 * order to, cc, bcc) and enforces `MAX_RECIPIENTS`.
 */
export function dedupeRecipients(set: RecipientSet, hint = ''): RecipientSet {
  const seen = new Set<string>();
  const out: RecipientSet = { to: [], cc: [], bcc: [] };
  for (const field of FIELDS) {
    for (const r of set[field]) {
      const key = r.address.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out[field].push(r);
    }
  }
  if (seen.size > MAX_RECIPIENTS) {
    throw new EmailError(
      'invalid_argument',
      `Too many recipients: ${seen.size} (at most ${MAX_RECIPIENTS} across to, cc and bcc).${hint}`,
      { details: { recipients: seen.size, max_recipients: MAX_RECIPIENTS } },
    );
  }
  return out;
}

/**
 * Parses the `to`, `cc` and `bcc` arguments. Every invalid entry is reported at once in
 * `details.fields` (`'to[1]': reason`).
 */
export function parseRecipientList(
  fields: { to?: string[] | undefined; cc?: string[] | undefined; bcc?: string[] | undefined },
  options: { requireOne: boolean },
): RecipientSet {
  const set: RecipientSet = { to: [], cc: [], bcc: [] };
  const problems: Record<string, string> = {};
  for (const field of FIELDS) {
    (fields[field] ?? []).forEach((entry, i) => {
      try {
        set[field].push(parseOne(entry));
      } catch (err) {
        if (!(err instanceof RecipientProblem)) throw err;
        problems[`${field}[${i}]`] = err.message;
      }
    });
  }
  const keys = Object.keys(problems);
  if (keys.length > 0) {
    throw new EmailError(
      'invalid_argument',
      `Invalid recipients: ${keys.map((k) => `${k}: ${problems[k]}`).join('; ')}.`,
      { details: { fields: problems } },
    );
  }
  const deduped = dedupeRecipients(set);
  if (options.requireOne && allRecipients(deduped).length === 0) {
    throw new EmailError(
      'invalid_argument',
      'At least one recipient (to, cc or bcc) is required.',
      {
        details: { fields: { to: 'at least one recipient is required' } },
      },
    );
  }
  return deduped;
}

/**
 * Enforces the instance's `allowedRecipients` setting. Domain entries match that exact domain
 * (no subdomains), address entries that exact address; both case-insensitive.
 */
export function checkAllowedRecipients(
  recipients: Recipient[],
  allowed: AllowedRecipient[] | undefined,
): void {
  if (!allowed) return;
  const domains = new Set(
    allowed.filter((a) => a.kind === 'domain').map((a) => a.value.toLowerCase()),
  );
  const addresses = new Set(
    allowed.filter((a) => a.kind === 'address').map((a) => a.value.toLowerCase()),
  );
  const refused = recipients
    .map((r) => r.address.toLowerCase())
    .filter((address) => {
      const domain = address.slice(address.lastIndexOf('@') + 1);
      return !addresses.has(address) && !domains.has(domain);
    });
  if (refused.length > 0) {
    throw new EmailError(
      'recipient_not_allowed',
      `The server's administrator restricts who this server may send to. Not allowed: ${refused.join(', ')}.`,
      { details: { refused } },
    );
  }
}

/** `Name <address>` for previews and quote headers; the name is quoted when it needs to be. */
export function formatAddress(recipient: { address: string; name?: string | undefined }): string {
  if (!recipient.name) return recipient.address;
  const name = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~ .\u0080-\uFFFF-]+$/u.test(recipient.name)
    ? recipient.name
    : `"${recipient.name.replace(/[\\"]/g, '\\$&')}"`;
  return `${name} <${recipient.address}>`;
}

function addressKey(value: string | { address: string }): string {
  const address = (typeof value === 'string' ? value : value.address).trim();
  const at = address.lastIndexOf('@');
  if (at < 0) return address.toLowerCase();
  const domain = address.slice(at + 1);
  return `${address.slice(0, at)}@${domainToASCII(domain) || domain}`.toLowerCase();
}

/** Same mailbox, ignoring case and IDN spelling of the domain. */
export function sameAddress(
  a: string | { address: string },
  b: string | { address: string },
): boolean {
  return addressKey(a) === addressKey(b);
}

/** Throws `invalid_argument` when `value` contains a line break or other control character. */
export function assertSingleLine(value: string, field: string): string {
  if (LINE_BREAKING_RE.test(value)) {
    throw new EmailError(
      'invalid_argument',
      `${field} must be a single line without control characters.`,
      {
        details: { fields: { [field]: 'contains a line break or control character' } },
      },
    );
  }
  return value;
}

// --- Tool arguments --------------------------------------------------------------------------

const SINGLE_LINE_ARG_RE = /^[^\p{Cc}\u2028\u2029]*$/u;
const CONTENT_TYPE_RE =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_BASE64_CHARS = Math.ceil(MAX_COMPOSE_ATTACHMENT_BYTES / 3) * 4;

const recipientList = (field: string, what: string) =>
  z
    .array(
      z
        .string()
        .min(3)
        .max(320)
        .regex(SINGLE_LINE_ARG_RE, 'Must not contain line breaks or control characters'),
    )
    .max(MAX_RECIPIENTS)
    .optional()
    .describe(
      `${what} Each entry is exactly one address: "name@example.com" or "Display Name <name@example.com>". No groups, comments or several addresses in one entry. At most ${MAX_RECIPIENTS} recipients across to, cc and bcc together.${field === 'bcc' ? ' Bcc recipients receive the message but are not shown to the other recipients.' : ''}`,
    );

export const recipientsArgs = {
  to: recipientList('to', 'Main recipients.'),
  cc: recipientList('cc', 'Copy recipients, visible to everyone.'),
  bcc: recipientList('bcc', 'Blind copy recipients.'),
};

export const subjectArg = z
  .string()
  .max(MAX_SUBJECT_CHARS)
  .regex(SINGLE_LINE_ARG_RE, 'The subject must be a single line')
  .describe(`Subject line: one line of plain text, at most ${MAX_SUBJECT_CHARS} characters.`);

export const bodyArg = z
  .string()
  .max(MAX_COMPOSE_BODY_CHARS)
  .describe(
    `Message body as plain text (no HTML, no Markdown rendering), at most ${MAX_COMPOSE_BODY_CHARS} characters. Use blank lines between paragraphs.`,
  );

const FILENAME_FORBIDDEN_RE = /[/\\\p{Cc}\u2028\u2029]/u;

/** Problem with a caller-supplied attachment file name, or undefined when it is fine. */
export function filenameProblem(filename: string): string | undefined {
  if (!filename.trim()) return 'the file name is empty';
  if (filename.length > MAX_ATTACHMENT_FILENAME_CHARS) {
    return `the file name is longer than ${MAX_ATTACHMENT_FILENAME_CHARS} characters`;
  }
  if (FILENAME_FORBIDDEN_RE.test(filename)) {
    return 'the file name must not contain /, \\, line breaks or control characters';
  }
  if (filename === '.' || filename === '..') return 'the file name must not be . or ..';
  return undefined;
}

export function isValidContentType(value: string): boolean {
  return CONTENT_TYPE_RE.test(value);
}

const attachmentSchema = z
  .object({
    filename: z
      .string()
      .min(1)
      .max(MAX_ATTACHMENT_FILENAME_CHARS)
      .refine((v) => filenameProblem(v) === undefined, {
        message: 'One line, no path separators (/ or \\), not "." or ".."',
      })
      .describe('File name shown to the recipient, e.g. "report.pdf". No directories.'),
    content_type: z
      .string()
      .max(255)
      .regex(CONTENT_TYPE_RE, 'Expected a MIME type like text/plain or application/pdf')
      .optional()
      .describe(
        'MIME type, e.g. "application/pdf". Default: derived from the file name extension, else application/octet-stream.',
      ),
    content_base64: z
      .string()
      .max(MAX_BASE64_CHARS)
      .regex(BASE64_RE, 'Expected standard base64 without line breaks')
      .optional()
      .describe('File content as standard base64 (no line breaks). Give this or content_text.'),
    content_text: z
      .string()
      .max(MAX_COMPOSE_ATTACHMENT_BYTES)
      .optional()
      .describe('File content as text, stored as UTF-8. Give this or content_base64.'),
  })
  .refine((a) => (a.content_base64 === undefined) !== (a.content_text === undefined), {
    message: 'Give exactly one of content_base64 and content_text',
  });

export type AttachmentArg = z.infer<typeof attachmentSchema>;

function decodedSize(a: AttachmentArg): number {
  if (a.content_text !== undefined) return Buffer.byteLength(a.content_text, 'utf8');
  const b64 = a.content_base64 ?? '';
  return Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
}

export const attachmentsArg = z
  .array(attachmentSchema)
  .max(MAX_COMPOSE_ATTACHMENTS)
  .optional()
  .refine(
    (list) =>
      (list ?? []).reduce((sum, a) => sum + decodedSize(a), 0) <= MAX_COMPOSE_ATTACHMENT_BYTES,
    {
      message: `Attachments may total at most ${MAX_COMPOSE_ATTACHMENT_BYTES} bytes`,
    },
  )
  .describe(
    `Files to attach, at most ${MAX_COMPOSE_ATTACHMENTS} and ${MAX_COMPOSE_ATTACHMENT_BYTES / 1024} KiB in total (decoded). Each item: filename plus exactly one of content_base64 or content_text.`,
  );

/** An attachment ready for composing. */
export interface ComposeAttachment {
  filename: string;
  content_type: string;
  content: Buffer;
}

/** Default MIME type for a file name: from its extension, else application/octet-stream. */
export function contentTypeFor(filename: string): string {
  const dot = filename.lastIndexOf('.');
  const detected = dot > 0 ? detectMimeType(filename.slice(dot + 1).toLowerCase()) : '';
  return detected && CONTENT_TYPE_RE.test(detected) ? detected : 'application/octet-stream';
}

/**
 * Turns validated attachment arguments into compose attachments. Repeats the checks of
 * `attachmentsArg` so it is safe on unvalidated input too.
 */
export function resolveAttachments(list: AttachmentArg[] | undefined): ComposeAttachment[] {
  const items = list ?? [];
  if (items.length > MAX_COMPOSE_ATTACHMENTS) {
    throw new EmailError('invalid_argument', `At most ${MAX_COMPOSE_ATTACHMENTS} attachments.`);
  }
  let total = 0;
  const out = items.map((a, i) => {
    const field = `attachments[${i}]`;
    const bad = (problem: string): never => {
      throw new EmailError('invalid_argument', `Invalid ${field}: ${problem}.`, {
        details: { fields: { [field]: problem } },
      });
    };
    const problem = filenameProblem(a.filename);
    if (problem) bad(problem);
    if (a.content_type !== undefined && !CONTENT_TYPE_RE.test(a.content_type)) {
      bad('content_type is not a valid MIME type');
    }
    if ((a.content_base64 === undefined) === (a.content_text === undefined)) {
      bad('give exactly one of content_base64 and content_text');
    }
    if (a.content_base64 !== undefined && !BASE64_RE.test(a.content_base64)) {
      bad('content_base64 is not valid base64');
    }
    const content =
      a.content_text !== undefined
        ? Buffer.from(a.content_text, 'utf8')
        : Buffer.from(a.content_base64 ?? '', 'base64');
    total += content.length;
    return {
      filename: a.filename,
      content_type: a.content_type ?? contentTypeFor(a.filename),
      content,
    };
  });
  if (total > MAX_COMPOSE_ATTACHMENT_BYTES) {
    throw new EmailError(
      'too_large',
      `Attachments total ${total} bytes; at most ${MAX_COMPOSE_ATTACHMENT_BYTES} are allowed.`,
      { details: { size_bytes: total, max_bytes: MAX_COMPOSE_ATTACHMENT_BYTES } },
    );
  }
  return out;
}
