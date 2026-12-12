import { randomUUID } from 'node:crypto';
import MailComposer from 'nodemailer/lib/mail-composer';
import addressparser from 'nodemailer/lib/addressparser';
import {
  allRecipients,
  assertSingleLine,
  dedupeRecipients,
  filenameProblem,
  formatAddress,
  isValidContentType,
  sameAddress,
  validateRecipient,
} from './addresses.ts';
import type { ComposeAttachment, Recipient, RecipientSet } from './addresses.ts';
import { capText, cleanHeader, validMessageId } from './content.ts';
import type { Address, ParsedOriginal } from './content.ts';
import { EmailError } from './errors.ts';
import {
  MAX_ATTACHMENT_FILENAME_CHARS,
  MAX_COMPOSE_BODY_CHARS,
  MAX_OUTGOING_MESSAGE_BYTES,
  MAX_QUOTE_CHARS,
  MAX_SUBJECT_CHARS,
  PREVIEW_BODY_CHARS,
} from './limits.ts';

export interface ComposeInput {
  /** From the instance configuration; never from tool arguments. */
  from: { address: string; name?: string | undefined };
  recipients: RecipientSet;
  subject: string;
  text: string;
  attachments?: ComposeAttachment[] | undefined;
  date?: Date | undefined;
  /** Domain of the generated Message-ID; default: the domain of the from address. */
  messageIdDomain?: string | undefined;
}

export interface ComposeSummary {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body_chars: number;
  body_preview: string;
  attachments: { filename: string; content_type: string; size: number }[];
  size_bytes: number;
  in_reply_to?: string;
}

export interface ComposedMessage {
  /** Bytes to transmit: no Bcc header. */
  raw: Buffer;
  /** Same message with the Bcc header, for the Sent copy and drafts. Equals `raw` without bcc. */
  rawWithBcc: Buffer;
  /** SMTP envelope: the configured from address and every validated recipient. */
  envelope: { from: string; to: string[] };
  messageId: string;
  summary: ComposeSummary;
}

export const QUOTE_TRUNCATED_MARKER = '[… quoted text truncated]';
export const FORWARD_SEPARATOR = '---------- Forwarded message ----------';
/** Longest References header value (RFC 5322 line limit minus the field name). */
const MAX_REFERENCES_CHARS = 995;

function invalid(field: string, problem: string): never {
  throw new EmailError('invalid_argument', `Invalid ${field}: ${problem}.`, {
    details: { fields: { [field]: problem } },
  });
}

function checkSet(set: RecipientSet): RecipientSet {
  const out: RecipientSet = { to: [], cc: [], bcc: [] };
  for (const field of ['to', 'cc', 'bcc'] as const) {
    set[field].forEach((r, i) => out[field].push(validateRecipient(r, `${field}[${i}]`)));
  }
  return dedupeRecipients(out);
}

function normaliseBody(text: string, field = 'text'): string {
  if (text.includes('\0')) invalid(field, 'the body must not contain NUL characters');
  return text.replace(/\r\n|\r|\n|\u2028|\u2029|\u0085/g, '\r\n');
}

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1);
}

function checkAttachments(list: ComposeAttachment[]): ComposeAttachment[] {
  return list.map((a, i) => {
    const problem = filenameProblem(a.filename);
    if (problem) invalid(`attachments[${i}]`, problem);
    if (!isValidContentType(a.content_type)) invalid(`attachments[${i}]`, 'invalid content type');
    if (!Buffer.isBuffer(a.content)) invalid(`attachments[${i}]`, 'content must be bytes');
    return a;
  });
}

interface BuildOptions {
  inReplyTo?: string | undefined;
  references?: string[] | undefined;
  maxTextChars?: number;
}

const ALLOWED_HEADERS = new Set([
  'from',
  'to',
  'cc',
  'bcc',
  'subject',
  'message-id',
  'date',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
  'in-reply-to',
  'references',
]);
const REQUIRED_ONCE = ['from', 'message-id', 'date', 'mime-version'];

function guardFailure(reason: string): never {
  throw new EmailError(
    'internal',
    `The composed message failed the header safety check (${reason}); nothing was sent.`,
  );
}

function headerAddresses(value: string | undefined): string[] {
  if (!value) return [];
  return addressparser(value, { flatten: true }).map((a) => a.address.toLowerCase());
}

/**
 * Re-reads the header block MailComposer produced and refuses the message unless it holds
 * exactly the headers this module sets, with exactly the validated addresses. Validation should
 * make this impossible to trip; if it trips, an injection got past validation.
 */
export function verifyHeaderBlock(
  raw: Buffer,
  expected: {
    from: string;
    messageId: string;
    to: string[];
    cc: string[];
    bcc: string[] | undefined;
    inReplyTo?: string | undefined;
    references?: boolean;
    /** False for a message without a subject (a draft may have none); default true. */
    subject?: boolean;
  },
): void {
  const text = raw.toString('latin1');
  const end = text.indexOf('\r\n\r\n');
  if (end < 0) guardFailure('no header end');
  const block = text.slice(0, end);
  if (/\r(?!\n)|(?<!\r)\n/.test(block)) guardFailure('bare CR or LF');
  if (/[^\t\r\n\x20-\x7E]/.test(block)) guardFailure('non-ASCII header bytes');
  const lines = block.split('\r\n');
  const headers: { key: string; value: string }[] = [];
  for (const line of lines) {
    if (line.length > 998) guardFailure('header line too long');
    if (/^[ \t]/.test(line)) {
      const last = headers[headers.length - 1];
      if (!last) guardFailure('continuation without header');
      last.value += line;
      continue;
    }
    const m = /^([!-9;-~]+):(.*)$/.exec(line);
    if (!m) guardFailure('malformed header line');
    headers.push({ key: m[1]!.toLowerCase(), value: m[2]!.trim() });
  }
  const counts = new Map<string, number>();
  for (const h of headers) {
    if (!ALLOWED_HEADERS.has(h.key)) guardFailure(`unexpected header ${h.key}`);
    counts.set(h.key, (counts.get(h.key) ?? 0) + 1);
  }
  for (const [key, n] of counts) if (n > 1) guardFailure(`duplicate header ${key}`);
  for (const key of REQUIRED_ONCE) if (counts.get(key) !== 1) guardFailure(`missing ${key}`);
  if (counts.has('subject') !== (expected.subject !== false)) {
    guardFailure(expected.subject === false ? 'unexpected subject' : 'missing subject');
  }
  const get = (key: string) => headers.find((h) => h.key === key)?.value;
  const same = (actual: string[], wanted: string[]) =>
    actual.length === wanted.length &&
    [...actual].sort().join('\n') ===
      wanted
        .map((w) => w.toLowerCase())
        .sort()
        .join('\n');
  if (!same(headerAddresses(get('from')), [expected.from])) guardFailure('from mismatch');
  if (get('message-id') !== expected.messageId) guardFailure('message-id mismatch');
  if (!same(headerAddresses(get('to')), expected.to)) guardFailure('to mismatch');
  if (!same(headerAddresses(get('cc')), expected.cc)) guardFailure('cc mismatch');
  if (expected.bcc === undefined) {
    if (counts.has('bcc')) guardFailure('bcc in transmitted headers');
  } else if (!same(headerAddresses(get('bcc')), expected.bcc)) {
    guardFailure('bcc mismatch');
  }
  if ((get('in-reply-to') ?? undefined) !== expected.inReplyTo)
    guardFailure('in-reply-to mismatch');
  if (counts.has('references') !== (expected.references === true)) {
    guardFailure('references mismatch');
  }
  const refs = get('references');
  if (refs !== undefined && !refs.split(/\s+/).every((r) => validMessageId(r))) {
    guardFailure('invalid references');
  }
}

async function build(input: ComposeInput, options: BuildOptions = {}): Promise<ComposedMessage> {
  const from = validateRecipient(input.from, 'from');
  const recipients = checkSet(input.recipients);
  const subject = assertSingleLine(input.subject, 'subject');
  if (subject.length > MAX_SUBJECT_CHARS) {
    invalid('subject', `longer than ${MAX_SUBJECT_CHARS} characters`);
  }
  const text = normaliseBody(input.text);
  if (text.length > (options.maxTextChars ?? MAX_COMPOSE_BODY_CHARS * 2 + MAX_QUOTE_CHARS * 2)) {
    invalid('text', 'the body is too long');
  }
  const attachments = checkAttachments(input.attachments ?? []);
  const idDomain = input.messageIdDomain ?? domainOf(from.address);
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i.test(idDomain)) {
    invalid('messageIdDomain', 'not a host name');
  }
  const messageId = `<${randomUUID()}@${idDomain.toLowerCase()}>`;
  const inReplyTo = validMessageId(options.inReplyTo);
  const references = (options.references ?? []).filter((r) => validMessageId(r));
  const toMail = (r: Recipient) => ({ address: r.address, name: r.name ?? '' });
  // MailComposer writes no Subject header for a blank subject and cannot take an empty text.
  const hasSubject = subject.trim() !== '';

  const composer = new MailComposer({
    from: toMail(from),
    ...(recipients.to.length ? { to: recipients.to.map(toMail) } : {}),
    ...(recipients.cc.length ? { cc: recipients.cc.map(toMail) } : {}),
    ...(recipients.bcc.length ? { bcc: recipients.bcc.map(toMail) } : {}),
    ...(hasSubject ? { subject } : {}),
    messageId,
    date: input.date ?? new Date(),
    ...(inReplyTo ? { inReplyTo } : {}),
    ...(references.length ? { references } : {}),
    text: { content: text === '' ? '\r\n' : text, contentType: 'text/plain; charset=utf-8' },
    attachments: attachments.map((a) => ({
      filename: a.filename,
      content: a.content,
      contentType: a.content_type,
      contentDisposition: 'attachment',
    })),
    disableFileAccess: true,
    disableUrlAccess: true,
    newline: 'win',
  });
  const node = composer.compile();
  const raw = await node.build();
  let rawWithBcc = raw;
  if (recipients.bcc.length > 0) {
    node.keepBcc = true;
    rawWithBcc = await node.build();
  }
  const size = Math.max(raw.length, rawWithBcc.length);
  if (size > MAX_OUTGOING_MESSAGE_BYTES) {
    throw new EmailError(
      'too_large',
      `The message would be ${size} bytes; at most ${MAX_OUTGOING_MESSAGE_BYTES} bytes can be sent.`,
      { details: { size_bytes: size, max_bytes: MAX_OUTGOING_MESSAGE_BYTES } },
    );
  }
  const expected = {
    from: from.address,
    messageId,
    to: recipients.to.map((r) => r.address),
    cc: recipients.cc.map((r) => r.address),
    inReplyTo,
    references: references.length > 0,
    subject: hasSubject,
  };
  verifyHeaderBlock(raw, { ...expected, bcc: undefined });
  if (rawWithBcc !== raw) {
    verifyHeaderBlock(rawWithBcc, { ...expected, bcc: recipients.bcc.map((r) => r.address) });
  }
  const plain = text.replace(/\r\n/g, '\n');
  return {
    raw,
    rawWithBcc,
    envelope: { from: from.address, to: allRecipients(recipients).map((r) => r.address) },
    messageId,
    summary: {
      from: formatAddress(from),
      to: recipients.to.map(formatAddress),
      cc: recipients.cc.map(formatAddress),
      bcc: recipients.bcc.map(formatAddress),
      subject: hasSubject ? subject : '',
      body_chars: plain.length,
      body_preview: capText(plain, PREVIEW_BODY_CHARS),
      attachments: attachments.map((a) => ({
        filename: a.filename,
        content_type: a.content_type,
        size: a.content.length,
      })),
      size_bytes: raw.length,
      ...(inReplyTo ? { in_reply_to: inReplyTo } : {}),
    },
  };
}

function checkCallerText(text: string): void {
  if (text.length > MAX_COMPOSE_BODY_CHARS) {
    invalid('text', `longer than ${MAX_COMPOSE_BODY_CHARS} characters`);
  }
}

/** A new message. Recipients may be empty (drafts); sending tools require one beforehand. */
export async function composeMessage(input: ComposeInput): Promise<ComposedMessage> {
  checkCallerText(input.text);
  return build(input);
}

// --- Reply -----------------------------------------------------------------------------------

/** `prefix + subject` unless the subject already starts with that prefix (or `alsoSkip`). */
function prefixedSubject(subject: string, prefix: 'Re:' | 'Fwd:', alreadyRe: RegExp): string {
  const clean = cleanHeader(subject, MAX_SUBJECT_CHARS);
  const result = alreadyRe.test(clean) ? clean : `${prefix} ${clean}`.trimEnd();
  return capText(result, MAX_SUBJECT_CHARS);
}

export function replySubject(subject: string): string {
  return prefixedSubject(subject, 'Re:', /^re\s*:/i);
}

export function forwardSubject(subject: string): string {
  return prefixedSubject(subject, 'Fwd:', /^fwd?\s*:/i);
}

/**
 * The References value of a reply: the original's References plus its Message-ID, valid msg-ids
 * only, without duplicates. When longer than 995 characters, ids are dropped from the middle;
 * the first (thread root) and the last ones are kept.
 */
export function buildReferences(
  original: Pick<ParsedOriginal, 'references' | 'message_id'>,
): string[] {
  const ids: string[] = [];
  for (const id of [...original.references, original.message_id]) {
    if (id && validMessageId(id) && !ids.includes(id)) ids.push(id);
  }
  const length = (list: string[]) => list.join(' ').length;
  while (ids.length > 2 && length(ids) > MAX_REFERENCES_CHARS) ids.splice(1, 1);
  while (ids.length > 1 && length(ids) > MAX_REFERENCES_CHARS) ids.shift();
  return length(ids) > MAX_REFERENCES_CHARS ? [] : ids;
}

export interface ReplyRecipientOptions {
  replyAll: boolean;
  /** The account's own addresses (from address, login name if it is an address). */
  self: string[];
  /** Additional recipients from the caller. */
  extra?: RecipientSet | undefined;
}

function fromOriginal(list: Address[], field: string): Recipient[] {
  return list.map((a, i) =>
    validateRecipient(
      a,
      `original.${field}[${i}]`,
      (problem) =>
        `The original message has an unusable ${field.replace('_', '-')} address (${problem}). Reply with a new message to a recipient you choose instead${field === 'to' || field === 'cc' ? ', or reply without reply_all' : ''}.`,
    ),
  );
}

/**
 * Who a reply goes to: the original Reply-To, else From; with `replyAll` also the original To
 * (as To) and Cc (as Cc). Own addresses are removed unless nobody else is left; when the original
 * was sent by this account, the reply goes to its original To recipients. Addresses from the
 * original are attacker-controlled and pass the same validation as caller input. The result is
 * deduplicated and within `MAX_RECIPIENTS`, so the tool can check the allow-list and show the
 * preview before composing.
 */
export function replyRecipients(
  original: ParsedOriginal,
  options: ReplyRecipientOptions,
): RecipientSet {
  const isSelf = (r: Recipient) => options.self.some((s) => sameAddress(s, r));
  const primary = fromOriginal(
    original.reply_to.length ? original.reply_to : original.from,
    original.reply_to.length ? 'reply_to' : 'from',
  );
  const origTo = options.replyAll || primary.every(isSelf) ? fromOriginal(original.to, 'to') : [];
  const origCc = options.replyAll ? fromOriginal(original.cc, 'cc') : [];
  let to = primary.filter((r) => !isSelf(r));
  if (options.replyAll || to.length === 0) to = [...to, ...origTo.filter((r) => !isSelf(r))];
  const cc = origCc.filter((r) => !isSelf(r));
  if (to.length === 0 && cc.length === 0) to = primary;
  const extra = options.extra ?? { to: [], cc: [], bcc: [] };
  return dedupeRecipients(
    { to: [...to, ...extra.to], cc: [...cc, ...extra.cc], bcc: [...extra.bcc] },
    options.replyAll ? ' Reply without reply_all or remove recipients.' : '',
  );
}

function capQuote(text: string): string {
  if (text.length <= MAX_QUOTE_CHARS) return text;
  return `${capText(text, MAX_QUOTE_CHARS + 1).slice(0, -1)}\n${QUOTE_TRUNCATED_MARKER}`;
}

function authorOf(original: ParsedOriginal): string {
  const first = original.from[0];
  if (!first) return 'Unknown sender';
  return cleanHeader(first.name, 100) || cleanHeader(first.address, 254) || 'Unknown sender';
}

function humanDate(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? undefined : date.toUTCString();
}

/** "On <date>, <name> wrote:" and the original text with `> ` prefixes, capped. */
export function quoteOriginal(original: ParsedOriginal): string {
  const date = humanDate(original.date);
  const intro = `${date ? `On ${date}, ` : ''}${authorOf(original)} wrote:`;
  const quoted = capQuote(original.text)
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
  return `${intro}\n${quoted}`;
}

export interface ReplyInput extends Omit<ComposeInput, 'subject'> {
  original: ParsedOriginal;
  /** Append the quoted original text. */
  quote: boolean;
  /** Default: `Re: <original subject>`. */
  subject?: string | undefined;
}

/**
 * A reply. `recipients` is the set from `replyRecipients` (after the tool's allow-list check),
 * so what the preview showed is exactly what is sent.
 */
export async function composeReply(input: ReplyInput): Promise<ComposedMessage> {
  checkCallerText(input.text);
  const body = input.quote ? joinBody(input.text, quoteOriginal(input.original)) : input.text;
  return build(
    { ...input, subject: input.subject ?? replySubject(input.original.subject), text: body },
    {
      inReplyTo: input.original.message_id,
      references: buildReferences(input.original),
    },
  );
}

function joinBody(text: string, appended: string): string {
  const head = text.replace(/\s+$/, '');
  return head ? `${head}\n\n${appended}` : appended;
}

// --- Forward ---------------------------------------------------------------------------------

export interface ForwardedAttachment {
  filename?: string | undefined;
  content_type: string;
  content: Buffer;
}

/**
 * A safe file name for a re-attached original attachment: invisible characters removed, path
 * separators and control characters replaced by `_`, capped; empty, `.` and `..` become
 * `attachment-<n>`.
 */
export function sanitizeFilename(name: string | undefined, n: number): string {
  const cleaned = cleanHeader(
    (name ?? '').replace(/[/\\\p{Cc}\u2028\u2029]/gu, '_'),
    MAX_ATTACHMENT_FILENAME_CHARS,
  )
    .replace(/[/\\]/g, '_')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..' || /^_+$/.test(cleaned)) {
    return `attachment-${n}`;
  }
  return cleaned;
}

const MAX_FORWARD_LISTED = 20;

function addressLine(list: Address[]): string {
  const shown = list.slice(0, MAX_FORWARD_LISTED).map((a) =>
    formatAddress({
      address: cleanHeader(a.address, 254),
      name: cleanHeader(a.name, 100) || undefined,
    }),
  );
  const more = list.length - shown.length;
  return `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** The "Forwarded message" block: cleaned header lines and the capped original text. */
export function forwardBlock(original: ParsedOriginal): string {
  const lines = [FORWARD_SEPARATOR, `From: ${addressLine(original.from)}`];
  const date = humanDate(original.date);
  if (date) lines.push(`Date: ${date}`);
  lines.push(`Subject: ${cleanHeader(original.subject, MAX_SUBJECT_CHARS)}`);
  if (original.to.length) lines.push(`To: ${addressLine(original.to)}`);
  if (original.cc.length) lines.push(`Cc: ${addressLine(original.cc)}`);
  return `${lines.join('\n')}\n\n${capQuote(original.text)}`;
}

export interface ForwardInput extends Omit<ComposeInput, 'subject'> {
  original: ParsedOriginal;
  includeAttachments: boolean;
  /** The original's attachments (from `parseMessage`), re-attached when `includeAttachments`. */
  originalAttachments?: ForwardedAttachment[] | undefined;
  /** Default: `Fwd: <original subject>`. */
  subject?: string | undefined;
}

/** A forward. Not threaded: no In-Reply-To or References. */
export async function composeForward(input: ForwardInput): Promise<ComposedMessage> {
  checkCallerText(input.text);
  const forwarded = input.includeAttachments
    ? (input.originalAttachments ?? []).map((a, i) => ({
        filename: sanitizeFilename(a.filename, i + 1),
        content_type: isValidContentType(a.content_type)
          ? a.content_type
          : 'application/octet-stream',
        content: a.content,
      }))
    : [];
  return build({
    ...input,
    subject: input.subject ?? forwardSubject(input.original.subject),
    text: joinBody(input.text, forwardBlock(input.original)),
    attachments: [...(input.attachments ?? []), ...forwarded],
  });
}
