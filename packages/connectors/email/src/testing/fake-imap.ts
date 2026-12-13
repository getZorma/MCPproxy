import net from 'node:net';
import tls from 'node:tls';
import { simpleParser } from 'mailparser';
import addressparser from 'nodemailer/lib/addressparser';
import { buildRawMessage } from './fixtures.ts';
import type { MessageSeed } from './fixtures.ts';

/**
 * In-process IMAP4rev1 server for tests: the subset of the protocol that imapflow uses, over real
 * sockets (implicit TLS or STARTTLS), with an in-memory mailbox store, capability toggles and
 * error injection. It is hand-written (tokenizer, one function per command) so tests exercise the
 * real client library against a server that behaves like a small Dovecot. Never use it outside
 * tests.
 */

// --- Store -----------------------------------------------------------------------------------

export interface FakeMessage {
  uid: number;
  flags: Set<string>;
  internalDate: Date;
  raw: Buffer;
  size: number;
}

export type FakeSpecialUse =
  '\\Sent' | '\\Drafts' | '\\Trash' | '\\Junk' | '\\Archive' | '\\All' | '\\Flagged';

export interface FakeFolder {
  path: string;
  delimiter: '/';
  specialUse?: FakeSpecialUse;
  uidValidity: number;
  uidNext: number;
  /** Ascending by UID. */
  messages: FakeMessage[];
  subscribed: boolean;
}

export interface FakeMailStore {
  folders(): FakeFolder[];
  folder(path: string): FakeFolder | undefined;
  /** Creates the folder and any missing parents. Throws when it exists. */
  createFolder(path: string, options?: { specialUse?: FakeFolder['specialUse'] }): FakeFolder;
  /** Removes the folder only; subfolders stay. Throws when it does not exist. */
  deleteFolder(path: string): void;
  /** Appends a raw message (strings get CRLF line ends). The internal date defaults to the Date header. */
  addMessage(
    path: string,
    message: Buffer | string,
    options?: { flags?: string[]; internalDate?: Date },
  ): FakeMessage;
  /** Builds the message from a seed (see `buildRawMessage`) and appends it. */
  addSeed(
    path: string,
    seed: MessageSeed,
    options?: { flags?: string[]; internalDate?: Date },
  ): Promise<FakeMessage>;
  /** Live array of the folder's messages, ascending UID. */
  messages(path: string): FakeMessage[];
}

const SYSTEM_FLAGS = ['\\Seen', '\\Answered', '\\Flagged', '\\Deleted', '\\Draft'];

/** `\seen` → `\Seen`; keywords are kept as given. */
function canonicalFlag(flag: string): string {
  const system = SYSTEM_FLAGS.find((f) => f.toLowerCase() === flag.toLowerCase());
  return system ?? flag;
}

const isInbox = (path: string) => path.toUpperCase() === 'INBOX';

let nextUidValidity = 1_700_000_000;

export class MemoryMailStore implements FakeMailStore {
  readonly #folders = new Map<string, FakeFolder>();

  constructor() {
    this.createFolder('INBOX');
  }

  folders(): FakeFolder[] {
    return [...this.#folders.values()];
  }

  folder(path: string): FakeFolder | undefined {
    return this.#folders.get(isInbox(path) ? 'INBOX' : path);
  }

  createFolder(path: string, options: { specialUse?: FakeFolder['specialUse'] } = {}): FakeFolder {
    if (this.folder(path)) throw new Error(`folder already exists: ${path}`);
    const slash = path.lastIndexOf('/');
    if (slash > 0 && !this.folder(path.slice(0, slash))) this.createFolder(path.slice(0, slash));
    const folder: FakeFolder = {
      path: isInbox(path) ? 'INBOX' : path,
      delimiter: '/',
      uidValidity: nextUidValidity++,
      uidNext: 1,
      messages: [],
      subscribed: true,
      ...(options.specialUse ? { specialUse: options.specialUse } : {}),
    };
    this.#folders.set(folder.path, folder);
    return folder;
  }

  deleteFolder(path: string): void {
    if (!this.#folders.delete(isInbox(path) ? 'INBOX' : path)) {
      throw new Error(`no such folder: ${path}`);
    }
  }

  addMessage(
    path: string,
    message: Buffer | string,
    options: { flags?: string[]; internalDate?: Date } = {},
  ): FakeMessage {
    const folder = this.folder(path);
    if (!folder) throw new Error(`no such folder: ${path}`);
    const raw =
      typeof message === 'string' ? Buffer.from(message.replace(/\r?\n/g, '\r\n')) : message;
    const stored: FakeMessage = {
      uid: folder.uidNext++,
      flags: new Set((options.flags ?? []).map(canonicalFlag)),
      internalDate: options.internalDate ?? dateHeader(raw) ?? new Date(),
      raw,
      size: raw.length,
    };
    folder.messages.push(stored);
    return stored;
  }

  async addSeed(
    path: string,
    seed: MessageSeed,
    options: { flags?: string[]; internalDate?: Date } = {},
  ): Promise<FakeMessage> {
    const raw = await buildRawMessage(seed);
    return this.addMessage(path, raw, {
      ...options,
      internalDate: options.internalDate ?? seed.date,
    });
  }

  messages(path: string): FakeMessage[] {
    const folder = this.folder(path);
    if (!folder) throw new Error(`no such folder: ${path}`);
    return folder.messages;
  }
}

function dateHeader(raw: Buffer): Date | undefined {
  const head = raw.subarray(0, 8192).toString('latin1');
  const match = /^date:[ \t]*(.+)$/im.exec(head);
  const parsed = match?.[1] ? new Date(match[1]) : undefined;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : undefined;
}

// --- Modified UTF-7 (folder names) -------------------------------------------------------------

export function encodeMutf7(text: string): string {
  let out = '';
  let pending = '';
  const flush = () => {
    if (!pending) return;
    const bytes = Buffer.alloc(pending.length * 2);
    for (let i = 0; i < pending.length; i++) bytes.writeUInt16BE(pending.charCodeAt(i), i * 2);
    out += `&${bytes.toString('base64').replace(/=+$/, '').replace(/\//g, ',')}-`;
    pending = '';
  };
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (ch.length === 1 && code >= 0x20 && code <= 0x7e) {
      flush();
      out += ch === '&' ? '&-' : ch;
    } else {
      pending += ch;
    }
  }
  flush();
  return out;
}

export function decodeMutf7(text: string): string {
  return text.replace(/&([^-]*)-/g, (_match, body: string) => {
    if (body === '') return '&';
    return Buffer.from(body.replace(/,/g, '/'), 'base64').swap16().toString('utf16le');
  });
}

// --- MIME walker -------------------------------------------------------------------------------

interface MimeHeader {
  name: string;
  /** Unfolded, trimmed. */
  value: string;
  /** As in the message, including folding and the line end. */
  raw: string;
}

interface MimeNode {
  headers: MimeHeader[];
  /** Header block including the blank line that ends it. */
  headerBytes: Buffer;
  body: Buffer;
  type: string;
  subtype: string;
  params: [string, string][];
  encoding: string;
  children: MimeNode[];
  embedded?: MimeNode;
}

const CRLF = Buffer.from('\r\n');

function splitHeader(buf: Buffer): { head: Buffer; body: Buffer } {
  if (buf[0] === 0x0d && buf[1] === 0x0a)
    return { head: buf.subarray(0, 2), body: buf.subarray(2) };
  if (buf[0] === 0x0a) return { head: buf.subarray(0, 1), body: buf.subarray(1) };
  const crlf = buf.indexOf('\r\n\r\n');
  const lf = buf.indexOf('\n\n');
  if (crlf >= 0 && (lf < 0 || crlf <= lf)) {
    return { head: buf.subarray(0, crlf + 4), body: buf.subarray(crlf + 4) };
  }
  if (lf >= 0) return { head: buf.subarray(0, lf + 2), body: buf.subarray(lf + 2) };
  return { head: buf, body: Buffer.alloc(0) };
}

function parseHeaders(head: Buffer): MimeHeader[] {
  const text = head.toString('utf8');
  const lines = text.split(/(?<=\n)/);
  const headers: MimeHeader[] = [];
  let current: string | undefined;
  const flush = () => {
    if (current === undefined) return;
    const colon = current.indexOf(':');
    if (colon > 0) {
      headers.push({
        name: current.slice(0, colon).trim(),
        value: current
          .slice(colon + 1)
          .replace(/\r?\n(?=[ \t])/g, '')
          .trim(),
        raw: current,
      });
    }
    current = undefined;
  };
  for (const line of lines) {
    if (line === '\r\n' || line === '\n') break;
    if (/^[ \t]/.test(line) && current !== undefined) current += line;
    else {
      flush();
      current = line;
    }
  }
  flush();
  return headers;
}

/** Splits `value; a=b; c="d e"` into the main value and its parameters. */
function parseParams(value: string): { main: string; params: [string, string][] } {
  const pieces: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === '\\' && quoted) {
      current += ch + (value[++i] ?? '');
      continue;
    }
    if (ch === '"') quoted = !quoted;
    if (ch === ';' && !quoted) {
      pieces.push(current);
      current = '';
    } else current += ch;
  }
  pieces.push(current);
  const params: [string, string][] = [];
  for (const piece of pieces.slice(1)) {
    const eq = piece.indexOf('=');
    if (eq < 1) continue;
    let val = piece.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1).replace(/\\(.)/g, '$1');
    }
    params.push([piece.slice(0, eq).trim().toLowerCase(), val]);
  }
  return { main: (pieces[0] ?? '').trim(), params };
}

function splitMultipart(body: Buffer, boundary: string): Buffer[] {
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: Buffer[] = [];
  let start = -1;
  let lineStart = 0;
  let closed = false;
  while (lineStart < body.length) {
    const lineEnd = body.indexOf('\n', lineStart);
    const next = lineEnd < 0 ? body.length : lineEnd + 1;
    if (body.subarray(lineStart, lineStart + delimiter.length).equals(delimiter)) {
      const tail = body
        .subarray(lineStart + delimiter.length, lineStart + delimiter.length + 2)
        .toString('latin1');
      const isClose = tail === '--';
      if (isClose || tail === '' || /^[\r\n \t]/.test(tail)) {
        if (start >= 0) {
          let end = lineStart;
          if (body[end - 1] === 0x0a) end--;
          if (body[end - 1] === 0x0d) end--;
          parts.push(body.subarray(start, Math.max(start, end)));
        }
        if (isClose) {
          closed = true;
          break;
        }
        start = next;
      }
    }
    lineStart = next;
  }
  if (!closed && start >= 0 && start <= body.length) parts.push(body.subarray(start));
  return parts;
}

function parseMime(buf: Buffer): MimeNode {
  const { head, body } = splitHeader(buf);
  const headers = parseHeaders(head);
  const header = (name: string) =>
    headers.find((h) => h.name.toLowerCase() === name)?.value ?? undefined;
  const { main, params } = parseParams(header('content-type') ?? 'text/plain');
  const [type = 'text', subtype = 'plain'] = main.toLowerCase().split('/');
  const node: MimeNode = {
    headers,
    headerBytes: head,
    body,
    type: type || 'text',
    subtype: subtype || 'plain',
    params: header('content-type') ? params : [['charset', 'us-ascii']],
    encoding: (header('content-transfer-encoding') ?? '7bit').toLowerCase(),
    children: [],
  };
  const boundary = params.find(([k]) => k === 'boundary')?.[1];
  if (node.type === 'multipart' && boundary) {
    node.children = splitMultipart(body, boundary).map(parseMime);
  } else if (node.type === 'message' && node.subtype === 'rfc822') {
    node.embedded = parseMime(body);
  }
  return node;
}

function countLines(buf: Buffer): number {
  if (buf.length === 0) return 0;
  let n = 0;
  for (const byte of buf) if (byte === 0x0a) n++;
  return buf[buf.length - 1] === 0x0a ? n : n + 1;
}

/** Child parts of a node as IMAP part numbers see them. */
function numberedChildren(node: MimeNode): MimeNode[] | undefined {
  if (node.type === 'multipart') return node.children;
  if (node.embedded)
    return node.embedded.type === 'multipart' ? node.embedded.children : [node.embedded];
  return undefined;
}

/** Resolves `1.2.3` to a node. A non-multipart message has the single part `1` (itself). */
function resolvePart(root: MimeNode, path: number[]): MimeNode | undefined {
  let node = root;
  for (let i = 0; i < path.length; i++) {
    const n = path[i]!;
    const children = numberedChildren(node);
    if (!children) return n === 1 && i === path.length - 1 ? node : undefined;
    const child = children[n - 1];
    if (!child) return undefined;
    node = child;
  }
  return node;
}

// --- IMAP value formatting ---------------------------------------------------------------------

/** Quoted string, or a literal when the text cannot be quoted safely. */
function nstring(value: string | undefined): string {
  if (value === undefined) return 'NIL';
  if (/^[\x20-\x21\x23-\x5b\x5d-\x7e]*$/.test(value)) return `"${value}"`;
  return `{${Buffer.byteLength(value)}}\r\n${value}`;
}

function quoted(value: string): string {
  return nstring(value);
}

function paramList(params: [string, string][]): string {
  if (params.length === 0) return 'NIL';
  return `(${params.map(([k, v]) => `${quoted(k)} ${quoted(v)}`).join(' ')})`;
}

function dispositionOf(node: MimeNode): string {
  const raw = node.headers.find((h) => h.name.toLowerCase() === 'content-disposition')?.value;
  if (!raw) return 'NIL';
  const { main, params } = parseParams(raw);
  return `(${quoted(main.toLowerCase())} ${paramList(params)})`;
}

function headerValue(node: MimeNode, name: string): string | undefined {
  return node.headers.find((h) => h.name.toLowerCase() === name)?.value;
}

function addressList(value: string | undefined): string {
  if (!value) return 'NIL';
  const out: string[] = [];
  const mailbox = (name: string, address: string) => {
    const at = address.lastIndexOf('@');
    const local = at >= 0 ? address.slice(0, at) : address;
    const domain = at >= 0 ? address.slice(at + 1) : undefined;
    return `(${nstring(name || undefined)} NIL ${nstring(local)} ${nstring(domain)})`;
  };
  for (const entry of addressparser(value)) {
    if ('group' in entry && entry.group) {
      out.push(`(NIL NIL ${nstring(entry.name)} NIL)`);
      for (const member of entry.group) {
        if ('address' in member && member.address) out.push(mailbox(member.name, member.address));
      }
      out.push('(NIL NIL NIL NIL)');
    } else if (entry.address) {
      out.push(mailbox(entry.name, entry.address));
    }
  }
  return out.length ? `(${out.join('')})` : 'NIL';
}

function envelope(node: MimeNode): string {
  const from = headerValue(node, 'from');
  const sender = headerValue(node, 'sender') ?? from;
  const replyTo = headerValue(node, 'reply-to') ?? from;
  return `(${[
    nstring(headerValue(node, 'date')),
    nstring(headerValue(node, 'subject')),
    addressList(from),
    addressList(sender),
    addressList(replyTo),
    addressList(headerValue(node, 'to')),
    addressList(headerValue(node, 'cc')),
    addressList(headerValue(node, 'bcc')),
    nstring(headerValue(node, 'in-reply-to')),
    nstring(headerValue(node, 'message-id')),
  ].join(' ')})`;
}

function bodyStructure(node: MimeNode, extended: boolean): string {
  if (node.type === 'multipart') {
    const parts = node.children.map((c) => bodyStructure(c, extended)).join('');
    const tail = extended ? ` ${paramList(node.params)} ${dispositionOf(node)} NIL NIL` : '';
    return `(${parts || 'NIL'} ${quoted(node.subtype)}${tail})`;
  }
  const fields = [
    quoted(node.type),
    quoted(node.subtype),
    paramList(node.params),
    nstring(headerValue(node, 'content-id')),
    nstring(headerValue(node, 'content-description')),
    quoted(node.encoding),
    String(node.body.length),
  ];
  if (node.type === 'text') fields.push(String(countLines(node.body)));
  if (node.embedded) {
    fields.push(
      envelope(node.embedded),
      bodyStructure(node.embedded, extended),
      String(countLines(node.body)),
    );
  }
  if (extended) fields.push('NIL', dispositionOf(node), 'NIL', 'NIL');
  return `(${fields.join(' ')})`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatInternalDate(date: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(date.getUTCDate())}-${MONTHS[date.getUTCMonth()]}-${date.getUTCFullYear()} ${p(date.getUTCHours())}:${p(date.getUTCMinutes())}:${p(date.getUTCSeconds())} +0000`;
}

function parseImapDate(text: string): Date | undefined {
  const m =
    /^\s*(\d{1,2})-([A-Za-z]{3})-(\d{4})(?:\s+(\d{2}):(\d{2}):(\d{2})\s+([+-])(\d{2})(\d{2}))?\s*$/.exec(
      text,
    );
  if (!m) return undefined;
  const month = MONTHS.findIndex((x) => x.toLowerCase() === m[2]!.toLowerCase());
  if (month < 0) return undefined;
  const ms = Date.UTC(
    Number(m[3]),
    month,
    Number(m[1]),
    Number(m[4] ?? 0),
    Number(m[5] ?? 0),
    Number(m[6] ?? 0),
  );
  const offset = m[7] ? (m[7] === '-' ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9])) * 60_000 : 0;
  return new Date(ms - offset);
}

function formatFlags(flags: Iterable<string>): string {
  return `(${[...flags].join(' ')})`;
}

/** `1,3,4,5` → `1,3:5`; keeps the order of the input. */
function compressUids(uids: number[]): string {
  const ranges: string[] = [];
  for (let i = 0; i < uids.length;) {
    let j = i;
    while (j + 1 < uids.length && uids[j + 1] === uids[j]! + 1) j++;
    ranges.push(j > i ? `${uids[i]}:${uids[j]}` : String(uids[i]));
    i = j + 1;
  }
  return ranges.join(',');
}

// --- Sets and search ---------------------------------------------------------------------------

function parseSet(set: string, star: number): [number, number][] | undefined {
  const ranges: [number, number][] = [];
  for (const part of set.split(',')) {
    const m = /^(\d+|\*)(?::(\d+|\*))?$/.exec(part);
    if (!m) return undefined;
    const a = m[1] === '*' ? star : Number(m[1]);
    const b = m[2] === undefined ? a : m[2] === '*' ? star : Number(m[2]);
    ranges.push([Math.min(a, b), Math.max(a, b)]);
  }
  return ranges;
}

const inRanges = (ranges: [number, number][], n: number) =>
  ranges.some(([lo, hi]) => n >= lo && n <= hi);

interface MessageIndex {
  from: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  body: string;
  /** Every header value, decoded and raw, lower-cased, by lower-case name. */
  headers: Map<string, string[]>;
  sent?: Date;
}

const indexes = new WeakMap<FakeMessage, Promise<MessageIndex>>();

function textOf(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(textOf).join(', ');
  if (typeof value === 'object') {
    const o = value as { text?: unknown; value?: unknown };
    if (typeof o.text === 'string') return o.text;
    if (o.value !== undefined) return textOf(o.value);
  }
  return String(value as string);
}

function indexMessage(message: FakeMessage): Promise<MessageIndex> {
  let pending = indexes.get(message);
  if (!pending) {
    pending = (async () => {
      const parsed = await simpleParser(message.raw);
      const root = parseMime(message.raw);
      const headers = new Map<string, string[]>();
      const add = (name: string, value: string) => {
        const key = name.toLowerCase();
        headers.set(key, [...(headers.get(key) ?? []), value.toLowerCase()]);
      };
      for (const h of root.headers) add(h.name, h.value);
      for (const [name, value] of parsed.headers) add(name, textOf(value));
      const addresses = (key: 'from' | 'to' | 'cc' | 'bcc') => {
        const value = parsed[key];
        return textOf(
          Array.isArray(value) ? value.map((v) => v.text).join(', ') : value?.text,
        ).toLowerCase();
      };
      return {
        from: addresses('from'),
        to: addresses('to'),
        cc: addresses('cc'),
        bcc: addresses('bcc'),
        subject: (parsed.subject ?? '').toLowerCase(),
        body: (parsed.text ?? '').toLowerCase(),
        headers,
        ...(parsed.date ? { sent: parsed.date } : {}),
      };
    })();
    indexes.set(message, pending);
  }
  return pending;
}

interface SearchContext {
  message: FakeMessage;
  seq: number;
  index?: MessageIndex;
  /** Largest UID / sequence number, for `*`. */
  maxUid: number;
  count: number;
}

type Predicate = (ctx: SearchContext) => boolean;

interface CompiledSearch {
  predicate: Predicate;
  needsIndex: boolean;
}

class SearchSyntaxError extends Error {}

const startOfDay = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());

function compileSearch(tokens: Tok[]): CompiledSearch {
  let needsIndex = false;
  let pos = 0;
  const need = (): Tok => {
    const t = tokens[pos++];
    if (!t) throw new SearchSyntaxError('missing search argument');
    return t;
  };
  const str = (): string => {
    const t = need();
    if (t.kind === 'list') throw new SearchSyntaxError('expected string');
    return t.value;
  };
  const flag =
    (name: string, expected: boolean): Predicate =>
    ({ message }) =>
      [...message.flags].some((f) => f.toLowerCase() === name.toLowerCase()) === expected;
  const contains = (pick: (i: MessageIndex) => string): Predicate => {
    const needle = str().toLowerCase();
    needsIndex = true;
    return ({ index }) => (index ? pick(index).includes(needle) : false);
  };
  const date = (): Date => {
    const d = parseImapDate(str());
    if (!d) throw new SearchSyntaxError('bad date');
    return d;
  };
  const sequence = (value: string, byUid: boolean): Predicate => {
    return (ctx) => {
      const ranges = parseSet(value, byUid ? ctx.maxUid : ctx.count);
      return ranges ? inRanges(ranges, byUid ? ctx.message.uid : ctx.seq) : false;
    };
  };

  const key = (): Predicate => {
    const t = need();
    if (t.kind === 'list') return group(t.items);
    const name = t.value.toUpperCase();
    switch (name) {
      case 'ALL':
        return () => true;
      case 'SEEN':
        return flag('\\Seen', true);
      case 'UNSEEN':
        return flag('\\Seen', false);
      case 'FLAGGED':
        return flag('\\Flagged', true);
      case 'UNFLAGGED':
        return flag('\\Flagged', false);
      case 'ANSWERED':
        return flag('\\Answered', true);
      case 'UNANSWERED':
        return flag('\\Answered', false);
      case 'DELETED':
        return flag('\\Deleted', true);
      case 'UNDELETED':
        return flag('\\Deleted', false);
      case 'DRAFT':
        return flag('\\Draft', true);
      case 'UNDRAFT':
        return flag('\\Draft', false);
      case 'RECENT':
      case 'NEW':
        return () => false;
      case 'OLD':
        return () => true;
      case 'KEYWORD':
        return flag(str(), true);
      case 'UNKEYWORD':
        return flag(str(), false);
      case 'FROM':
        return contains((i) => i.from);
      case 'TO':
        return contains((i) => i.to);
      case 'CC':
        return contains((i) => i.cc);
      case 'BCC':
        return contains((i) => i.bcc);
      case 'SUBJECT':
        return contains((i) => i.subject);
      case 'BODY':
        return contains((i) => i.body);
      case 'TEXT':
        return contains((i) => `${[...i.headers.values()].flat().join('\n')}\n${i.body}`);
      case 'HEADER': {
        const field = str().toLowerCase();
        const needle = str().toLowerCase();
        needsIndex = true;
        return ({ index }) =>
          (index?.headers.get(field) ?? []).some((v) => needle === '' || v.includes(needle));
      }
      case 'SINCE': {
        const d = startOfDay(date());
        return ({ message }) => startOfDay(message.internalDate) >= d;
      }
      case 'BEFORE': {
        const d = startOfDay(date());
        return ({ message }) => startOfDay(message.internalDate) < d;
      }
      case 'ON': {
        const d = startOfDay(date());
        return ({ message }) => startOfDay(message.internalDate) === d;
      }
      case 'SENTSINCE': {
        const d = startOfDay(date());
        needsIndex = true;
        return ({ index }) => (index?.sent ? startOfDay(index.sent) >= d : false);
      }
      case 'SENTBEFORE': {
        const d = startOfDay(date());
        needsIndex = true;
        return ({ index }) => (index?.sent ? startOfDay(index.sent) < d : false);
      }
      case 'SENTON': {
        const d = startOfDay(date());
        needsIndex = true;
        return ({ index }) => (index?.sent ? startOfDay(index.sent) === d : false);
      }
      case 'LARGER': {
        const n = Number(str());
        return ({ message }) => message.size > n;
      }
      case 'SMALLER': {
        const n = Number(str());
        return ({ message }) => message.size < n;
      }
      case 'UID':
        return sequence(str(), true);
      case 'NOT': {
        const inner = key();
        return (ctx) => !inner(ctx);
      }
      case 'OR': {
        const a = key();
        const b = key();
        return (ctx) => a(ctx) || b(ctx);
      }
      default:
        if (/^[\d*][\d*:,]*$/.test(t.value)) return sequence(t.value, false);
        throw new SearchSyntaxError(`unknown search key ${t.value}`);
    }
  };

  const group = (items: Tok[]): Predicate => {
    const saved = { tokens, pos };
    tokens = items;
    pos = 0;
    const predicates: Predicate[] = [];
    while (pos < tokens.length) predicates.push(key());
    tokens = saved.tokens;
    pos = saved.pos;
    return (ctx) => predicates.every((p) => p(ctx));
  };

  const predicates: Predicate[] = [];
  while (pos < tokens.length) predicates.push(key());
  return { predicate: (ctx) => predicates.every((p) => p(ctx)), needsIndex };
}

// --- Tokenizer ---------------------------------------------------------------------------------

export interface Tok {
  kind: 'atom' | 'string' | 'literal' | 'list';
  value: string;
  buf?: Buffer;
  items: Tok[];
}

class ParseError extends Error {}

/** Literal data is replaced by `\0<index>\0` markers in the command text. */
function tokenize(text: string, literals: Buffer[]): Tok[] {
  let i = 0;
  const sequence = (closing: boolean): Tok[] => {
    const out: Tok[] = [];
    while (i < text.length) {
      const c = text[i]!;
      if (c === ' ' || c === '\t') {
        i++;
      } else if (c === ')') {
        if (!closing) throw new ParseError('unexpected )');
        i++;
        return out;
      } else if (c === '(') {
        i++;
        out.push({ kind: 'list', value: '', items: sequence(true) });
      } else if (c === '"') {
        let value = '';
        i++;
        for (;;) {
          const ch = text[i++];
          if (ch === undefined) throw new ParseError('unterminated string');
          if (ch === '\\') value += text[i++] ?? '';
          else if (ch === '"') break;
          else value += ch;
        }
        out.push({ kind: 'string', value, items: [] });
      } else if (c === '\0') {
        const end = text.indexOf('\0', i + 1);
        const buf = literals[Number(text.slice(i + 1, end))];
        if (end < 0 || !buf) throw new ParseError('bad literal');
        i = end + 1;
        out.push({ kind: 'literal', value: buf.toString('utf8'), buf, items: [] });
      } else {
        const start = i;
        while (i < text.length) {
          const ch = text[i]!;
          if (ch === '[') {
            const close = text.indexOf(']', i);
            if (close < 0) throw new ParseError('unterminated section');
            i = close + 1;
          } else if (ch === ' ' || ch === '(' || ch === ')') break;
          else i++;
        }
        out.push({ kind: 'atom', value: text.slice(start, i), items: [] });
      }
    }
    if (closing) throw new ParseError('unterminated list');
    return out;
  };
  return sequence(false);
}

// --- Server ------------------------------------------------------------------------------------

export interface ImapCapabilities {
  move: boolean;
  uidplus: boolean;
  specialUse: boolean;
  starttls: boolean;
  authPlain: boolean;
  loginDisabledBeforeTls: boolean;
}

export interface ImapRule {
  respond?: { status: 'NO' | 'BAD'; code?: string; text?: string };
  bye?: string;
  drop?: boolean;
  delayMs?: number;
}

export interface ImapHooks {
  /** A client reached the greeting. */
  connected(): void;
  /** Called with the upper-case command name; never with arguments of LOGIN/AUTHENTICATE. */
  command(name: string): void;
  /** A LOGIN/AUTHENTICATE attempt was received (also when it is refused). */
  credentials(): void;
  login(entry: { user: string; ok: boolean; secure: boolean }): void;
  /** Takes (and counts) the injection rule for a command, if any. */
  rule(name: string): ImapRule | undefined;
}

export interface FakeImapOptions {
  security: 'tls' | 'starttls';
  store: MemoryMailStore;
  users: Record<string, string>;
  key: string;
  cert: string;
  capabilities: ImapCapabilities;
  hooks: ImapHooks;
}

export interface FakeImapServer {
  readonly port: number;
  close(): Promise<void>;
}

const MAX_LINE = 64 * 1024;
const MAX_LITERAL = 40 * 1024 * 1024;

interface Selected {
  folder: FakeFolder;
  readOnly: boolean;
  /** UIDs in sequence-number order as the client knows them. */
  uids: number[];
}

interface PendingCommand {
  text: string;
  literals: Buffer[];
}

class Session {
  socket: net.Socket;
  secure: boolean;
  user?: string;
  selected?: Selected;
  #buffer: Buffer = Buffer.alloc(0);
  #pending?: PendingCommand;
  #literalRemaining?: number;
  #lineWaiter?: (line: string) => void;
  #queue: PendingCommand[] = [];
  #running = false;
  #upgrading = false;
  #dead = false;
  readonly #server: ServerState;

  constructor(server: ServerState, socket: net.Socket, secure: boolean) {
    this.#server = server;
    this.socket = socket;
    this.secure = secure;
    this.#attach(socket);
    server.hooks.connected();
    this.#write(`* OK [CAPABILITY ${this.#capabilities().join(' ')}] IMAP ready\r\n`);
  }

  #attach(socket: net.Socket): void {
    socket.on('data', (chunk: Buffer) => this.#onData(chunk));
    socket.on('error', () => undefined);
    socket.on('close', () => {
      this.#dead = true;
    });
  }

  #write(data: string | Buffer): void {
    if (!this.socket.destroyed) this.socket.write(data);
  }

  #untagged(text: string): void {
    this.#write(`* ${text}\r\n`);
  }

  #tagged(tag: string, status: 'OK' | 'NO' | 'BAD', text: string, code?: string): void {
    this.#write(`${tag} ${status} ${code ? `[${code}] ` : ''}${text}\r\n`);
  }

  #fatal(text: string): void {
    this.#write(`* BYE ${text}\r\n`);
    this.socket.destroy();
  }

  #capabilities(): string[] {
    const caps = this.#server.capabilities;
    const loginDisabled = caps.loginDisabledBeforeTls && !this.secure;
    const list = ['IMAP4rev1'];
    if (!this.secure && this.#server.security === 'starttls' && caps.starttls)
      list.push('STARTTLS');
    if (loginDisabled) list.push('LOGINDISABLED');
    else if (!this.user && caps.authPlain) list.push('AUTH=PLAIN', 'SASL-IR');
    if (caps.uidplus) list.push('UIDPLUS');
    if (caps.move) list.push('MOVE');
    if (caps.specialUse) list.push('SPECIAL-USE');
    list.push('ID', 'NAMESPACE', 'UNSELECT', 'ENABLE');
    return list;
  }

  // Input: lines, literals, and the command queue.

  #onData(chunk: Buffer): void {
    if (this.#upgrading) return;
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    this.#parse();
  }

  #parse(): void {
    while (!this.#upgrading && !this.#dead) {
      if (this.#literalRemaining !== undefined) {
        if (this.#buffer.length < this.#literalRemaining) return;
        const pending = this.#pending!;
        pending.text += `\0${pending.literals.length}\0`;
        pending.literals.push(this.#buffer.subarray(0, this.#literalRemaining));
        this.#buffer = this.#buffer.subarray(this.#literalRemaining);
        this.#literalRemaining = undefined;
      }
      const eol = this.#buffer.indexOf('\n');
      if (eol < 0) {
        if (this.#buffer.length > MAX_LINE) this.#fatal('Command line too long');
        return;
      }
      if (eol > MAX_LINE) return this.#fatal('Command line too long');
      const line = this.#buffer.subarray(0, eol).toString('utf8').replace(/\r$/, '');
      this.#buffer = this.#buffer.subarray(eol + 1);
      if (this.#lineWaiter) {
        const waiter = this.#lineWaiter;
        this.#lineWaiter = undefined;
        waiter(line);
        continue;
      }
      const pending = (this.#pending ??= { text: '', literals: [] });
      const literal = /\{(\d+)(\+)?\}$/.exec(line);
      if (literal) {
        const size = Number(literal[1]);
        if (size > MAX_LITERAL) return this.#fatal('Literal too large');
        pending.text += line.slice(0, literal.index);
        this.#literalRemaining = size;
        if (!literal[2]) this.#write('+ Ready for literal data\r\n');
        continue;
      }
      pending.text += line;
      this.#pending = undefined;
      this.#queue.push(pending);
      void this.#drain();
    }
  }

  async #drain(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      for (let next = this.#queue.shift(); next && !this.#dead; next = this.#queue.shift()) {
        await this.#execute(next);
      }
    } finally {
      this.#running = false;
    }
  }

  #readLine(): Promise<string> {
    return new Promise((resolve) => {
      this.#lineWaiter = resolve;
      this.#parse();
    });
  }

  async #execute(command: PendingCommand): Promise<void> {
    let tokens: Tok[];
    try {
      tokens = tokenize(command.text, command.literals);
    } catch (error) {
      this.#tagged('*', 'BAD', error instanceof Error ? error.message : 'Syntax error');
      return;
    }
    const tag = tokens[0]?.value ?? '*';
    const name = (tokens[1]?.value ?? '').toUpperCase();
    if (!tokens[1]) return this.#tagged(tag, 'BAD', 'Missing command');
    const sub = (tokens[2]?.value ?? '').toUpperCase();
    const label = name === 'UID' ? `UID ${sub}` : name;
    const hooks = this.#server.hooks;
    hooks.command(label);
    if (name === 'LOGIN' || name === 'AUTHENTICATE') hooks.credentials();

    const rule = hooks.rule(label) ?? (label === 'AUTHENTICATE' ? hooks.rule('LOGIN') : undefined);
    if (rule) {
      if (rule.delayMs) await this.#server.sleep(rule.delayMs);
      if (this.#dead) return;
      if (rule.drop) {
        this.socket.destroy();
        return;
      }
      if (rule.bye !== undefined) {
        this.#untagged(`BYE ${rule.bye}`);
        this.socket.end();
        return;
      }
      if (rule.respond) {
        this.#tagged(
          tag,
          rule.respond.status,
          rule.respond.text ?? 'Injected error',
          rule.respond.code,
        );
        return;
      }
    }

    try {
      await this.#dispatch(tag, name, tokens.slice(2), label);
    } catch (error) {
      if (error instanceof ParseError || error instanceof SearchSyntaxError) {
        this.#tagged(tag, 'BAD', error.message);
      } else {
        this.#tagged(
          tag,
          'NO',
          `Internal error: ${error instanceof Error ? error.message : 'unknown'}`,
          'SERVERBUG',
        );
      }
    }
  }

  // Dispatch ---------------------------------------------------------------------------------

  async #dispatch(tag: string, name: string, args: Tok[], label: string): Promise<void> {
    const caps = this.#server.capabilities;
    switch (name) {
      case 'CAPABILITY':
        this.#untagged(`CAPABILITY ${this.#capabilities().join(' ')}`);
        return this.#tagged(tag, 'OK', 'CAPABILITY completed');
      case 'NOOP':
      case 'CHECK':
        if (this.selected) this.#sync(true);
        return this.#tagged(tag, 'OK', `${name} completed`);
      case 'LOGOUT':
        this.#untagged('BYE Logging out');
        this.#tagged(tag, 'OK', 'Logout completed');
        this.socket.end();
        return;
      case 'ID':
        this.#untagged('ID ("name" "zorma-fake-imap" "version" "1.0")');
        return this.#tagged(tag, 'OK', 'ID completed');
      case 'STARTTLS':
        return this.#startTls(tag);
      case 'LOGIN':
        return this.#login(tag, args);
      case 'AUTHENTICATE':
        return this.#authenticate(tag, args);
      default:
    }
    if (!this.user) return this.#tagged(tag, 'BAD', 'Authenticate first');

    switch (name) {
      case 'ENABLE':
        this.#untagged('ENABLED');
        return this.#tagged(tag, 'OK', 'ENABLE completed');
      case 'NAMESPACE':
        this.#untagged('NAMESPACE (("" "/")) NIL NIL');
        return this.#tagged(tag, 'OK', 'NAMESPACE completed');
      case 'LIST':
      case 'LSUB':
        return this.#list(tag, name, args);
      case 'STATUS':
        return this.#status(tag, args);
      case 'CREATE':
        return this.#create(tag, args);
      case 'DELETE':
        return this.#delete(tag, args);
      case 'SUBSCRIBE':
      case 'UNSUBSCRIBE': {
        const folder = this.#store.folder(this.#folderArg(args[0]));
        if (!folder) return this.#tagged(tag, 'NO', "Mailbox doesn't exist", 'NONEXISTENT');
        folder.subscribed = name === 'SUBSCRIBE';
        return this.#tagged(tag, 'OK', `${name} completed`);
      }
      case 'SELECT':
      case 'EXAMINE':
        return this.#select(tag, name === 'EXAMINE', args);
      case 'APPEND':
        return this.#append(tag, args);
      case 'UNSELECT':
      case 'CLOSE':
        if (!this.selected) return this.#tagged(tag, 'BAD', 'No mailbox selected');
        if (name === 'CLOSE' && !this.selected.readOnly) this.#expunge(undefined, false);
        this.selected = undefined;
        return this.#tagged(tag, 'OK', `${name} completed`);
      default:
    }

    const uid = name === 'UID';
    const command = uid ? (args[0]?.value ?? '').toUpperCase() : name;
    const rest = uid ? args.slice(1) : args;
    const selectedOnly = ['FETCH', 'STORE', 'SEARCH', 'COPY', 'MOVE', 'EXPUNGE'];
    if (!selectedOnly.includes(command)) {
      return this.#tagged(tag, 'BAD', `Unknown command ${label}`);
    }
    if (!this.selected) return this.#tagged(tag, 'BAD', 'No mailbox selected');
    if (command === 'MOVE' && !caps.move) return this.#tagged(tag, 'BAD', 'MOVE is not supported');
    if (uid && command === 'EXPUNGE' && !caps.uidplus) {
      return this.#tagged(tag, 'BAD', 'UID EXPUNGE is not supported');
    }
    this.#sync(false);
    switch (command) {
      case 'FETCH':
        await this.#fetch(tag, rest, uid);
        return this.#sync(false);
      case 'STORE':
        this.#storeFlags(tag, rest, uid);
        return this.#sync(false);
      case 'SEARCH':
        await this.#search(tag, rest, uid);
        return this.#sync(false);
      case 'COPY':
        this.#copy(tag, rest, uid, false);
        return this.#sync(true);
      case 'MOVE':
        this.#copy(tag, rest, uid, true);
        return;
      default:
        this.#expungeCommand(tag, rest, uid);
    }
  }

  get #store(): MemoryMailStore {
    return this.#server.store;
  }

  #folderArg(tok: Tok | undefined): string {
    if (!tok || tok.kind === 'list') throw new ParseError('Missing mailbox name');
    return decodeMutf7(tok.value);
  }

  // Authentication ---------------------------------------------------------------------------

  #loginDisabled(): boolean {
    return this.#server.capabilities.loginDisabledBeforeTls && !this.secure;
  }

  #finishLogin(tag: string, user: string, password: string): void {
    const ok = Object.hasOwn(this.#server.users, user) && this.#server.users[user] === password;
    this.#server.hooks.login({ user, ok, secure: this.secure });
    if (!ok) return this.#tagged(tag, 'NO', 'Invalid credentials', 'AUTHENTICATIONFAILED');
    this.user = user;
    this.#tagged(tag, 'OK', 'Logged in', `CAPABILITY ${this.#capabilities().join(' ')}`);
  }

  #login(tag: string, args: Tok[]): void {
    if (this.user) return this.#tagged(tag, 'BAD', 'Already authenticated');
    if (this.#loginDisabled()) {
      this.#server.hooks.login({ user: args[0]?.value ?? '', ok: false, secure: this.secure });
      return this.#tagged(tag, 'NO', 'Plaintext authentication disallowed', 'PRIVACYREQUIRED');
    }
    if (args.length !== 2) return this.#tagged(tag, 'BAD', 'LOGIN needs user and password');
    this.#finishLogin(tag, args[0]!.value, args[1]!.value);
  }

  async #authenticate(tag: string, args: Tok[]): Promise<void> {
    if (this.user) return this.#tagged(tag, 'BAD', 'Already authenticated');
    if (this.#loginDisabled()) {
      this.#server.hooks.login({ user: '', ok: false, secure: this.secure });
      return this.#tagged(tag, 'NO', 'Plaintext authentication disallowed', 'PRIVACYREQUIRED');
    }
    if (!this.#server.capabilities.authPlain || args[0]?.value.toUpperCase() !== 'PLAIN') {
      return this.#tagged(tag, 'NO', 'Unsupported authentication mechanism', 'CANNOT');
    }
    let encoded = args[1]?.value;
    if (encoded === undefined) {
      this.#write('+ \r\n');
      encoded = await this.#readLine();
      if (encoded.trim() === '*') return this.#tagged(tag, 'BAD', 'Authentication cancelled');
    }
    const decoded = Buffer.from(encoded === '=' ? '' : encoded, 'base64').toString('utf8');
    const [, user = '', password = ''] = decoded.split('\0');
    this.#finishLogin(tag, user, password);
  }

  #startTls(tag: string): void {
    if (
      this.secure ||
      this.#server.security !== 'starttls' ||
      !this.#server.capabilities.starttls
    ) {
      return this.#tagged(tag, 'BAD', 'STARTTLS not available');
    }
    this.#upgrading = true;
    const raw = this.socket;
    raw.write(`${tag} OK Begin TLS negotiation now\r\n`, () => {
      raw.removeAllListeners('data');
      this.#buffer = Buffer.alloc(0);
      const secureSocket = new tls.TLSSocket(raw, {
        isServer: true,
        secureContext: this.#server.secureContext,
      });
      this.#server.track(secureSocket);
      this.socket = secureSocket;
      this.secure = true;
      this.#upgrading = false;
      this.#attach(secureSocket);
    });
  }

  // Mailbox commands ---------------------------------------------------------------------------

  #folderFlags(folder: FakeFolder): string[] {
    const flags: string[] = [];
    const hasChildren = this.#store.folders().some((f) => f.path.startsWith(`${folder.path}/`));
    flags.push(hasChildren ? '\\HasChildren' : '\\HasNoChildren');
    if (folder.specialUse && this.#server.capabilities.specialUse) flags.push(folder.specialUse);
    return flags;
  }

  #list(tag: string, name: string, args: Tok[]): void {
    let rest = args;
    let specialOnly = false;
    if (rest[0]?.kind === 'list' && rest.length >= 3) {
      specialOnly = rest[0].items.some((t) => t.value.toUpperCase() === 'SPECIAL-USE');
      rest = rest.slice(1);
    }
    const reference = decodeMutf7(rest[0]?.value ?? '');
    const patternTok = rest[1];
    if (!patternTok) return this.#tagged(tag, 'BAD', 'LIST needs reference and pattern');
    const patterns = (patternTok.kind === 'list' ? patternTok.items : [patternTok]).map(
      (p) => reference + decodeMutf7(p.value),
    );
    if (patterns.length === 1 && patterns[0] === '') {
      this.#untagged(`${name} (\\Noselect) "/" ""`);
      return this.#tagged(tag, 'OK', `${name} completed`);
    }
    const matchers = patterns.map((p) => {
      const source = p
        .split(/([*%])/)
        .map((piece) =>
          piece === '*'
            ? '.*'
            : piece === '%'
              ? '[^/]*'
              : piece.replace(/[.+?^${}()|[\]\\]/g, '\\$&'),
        )
        .join('');
      return new RegExp(`^${source}$`, isInbox(p) ? 'i' : '');
    });
    const folders = [...this.#store.folders()].sort((a, b) =>
      a.path === 'INBOX' ? -1 : b.path === 'INBOX' ? 1 : a.path < b.path ? -1 : 1,
    );
    for (const folder of folders) {
      if (!matchers.some((m) => m.test(folder.path))) continue;
      if (name === 'LSUB' && !folder.subscribed) continue;
      if (specialOnly && !(folder.specialUse && this.#server.capabilities.specialUse)) continue;
      this.#untagged(
        `${name} ${formatFlags(this.#folderFlags(folder))} "/" ${quotePath(folder.path)}`,
      );
    }
    this.#tagged(tag, 'OK', `${name} completed`);
  }

  #status(tag: string, args: Tok[]): void {
    const folder = this.#store.folder(this.#folderArg(args[0]));
    if (!folder) return this.#tagged(tag, 'NO', "Mailbox doesn't exist", 'NONEXISTENT');
    const items = args[1]?.items ?? [];
    const out: string[] = [];
    for (const item of items) {
      switch (item.value.toUpperCase()) {
        case 'MESSAGES':
          out.push(`MESSAGES ${folder.messages.length}`);
          break;
        case 'RECENT':
          out.push('RECENT 0');
          break;
        case 'UIDNEXT':
          out.push(`UIDNEXT ${folder.uidNext}`);
          break;
        case 'UIDVALIDITY':
          out.push(`UIDVALIDITY ${folder.uidValidity}`);
          break;
        case 'UNSEEN':
          out.push(`UNSEEN ${folder.messages.filter((m) => !m.flags.has('\\Seen')).length}`);
          break;
        default:
      }
    }
    this.#untagged(`STATUS ${quotePath(folder.path)} (${out.join(' ')})`);
    this.#tagged(tag, 'OK', 'STATUS completed');
  }

  #create(tag: string, args: Tok[]): void {
    const path = this.#folderArg(args[0]).replace(/\/$/, '');
    if (!path || [...path].some((c) => c.charCodeAt(0) < 0x20))
      return this.#tagged(tag, 'NO', 'Invalid mailbox name');
    if (this.#store.folder(path)) {
      return this.#tagged(tag, 'NO', 'Mailbox already exists', 'ALREADYEXISTS');
    }
    this.#store.createFolder(path);
    this.#tagged(tag, 'OK', 'CREATE completed');
  }

  #delete(tag: string, args: Tok[]): void {
    const path = this.#folderArg(args[0]);
    if (isInbox(path)) return this.#tagged(tag, 'NO', 'Cannot delete INBOX', 'NOPERM');
    if (!this.#store.folder(path)) {
      return this.#tagged(tag, 'NO', "Mailbox doesn't exist", 'NONEXISTENT');
    }
    if (this.selected?.folder.path === path) this.selected = undefined;
    this.#store.deleteFolder(path);
    this.#tagged(tag, 'OK', 'DELETE completed');
  }

  #select(tag: string, readOnly: boolean, args: Tok[]): void {
    this.selected = undefined;
    const folder = this.#store.folder(this.#folderArg(args[0]));
    if (!folder) return this.#tagged(tag, 'NO', "Mailbox doesn't exist", 'NONEXISTENT');
    this.selected = { folder, readOnly, uids: folder.messages.map((m) => m.uid) };
    const keywords = new Set<string>();
    for (const m of folder.messages)
      for (const f of m.flags) if (!f.startsWith('\\')) keywords.add(f);
    this.#untagged(`FLAGS ${formatFlags([...SYSTEM_FLAGS, ...keywords])}`);
    this.#untagged(`${folder.messages.length} EXISTS`);
    this.#untagged('0 RECENT');
    const firstUnseen = folder.messages.findIndex((m) => !m.flags.has('\\Seen'));
    if (firstUnseen >= 0) this.#untagged(`OK [UNSEEN ${firstUnseen + 1}] First unseen`);
    this.#untagged(`OK [UIDVALIDITY ${folder.uidValidity}] UIDs valid`);
    this.#untagged(`OK [UIDNEXT ${folder.uidNext}] Predicted next UID`);
    this.#untagged(
      `OK [PERMANENTFLAGS ${readOnly ? '()' : `(${SYSTEM_FLAGS.join(' ')} \\*)`}] Flags permitted`,
    );
    this.#tagged(
      tag,
      'OK',
      `${readOnly ? 'EXAMINE' : 'SELECT'} completed`,
      readOnly ? 'READ-ONLY' : 'READ-WRITE',
    );
  }

  #append(tag: string, args: Tok[]): void {
    const path = this.#folderArg(args[0]);
    const folder = this.#store.folder(path);
    const data = args[args.length - 1];
    if (!data || data.kind !== 'literal' || !data.buf) {
      return this.#tagged(tag, 'BAD', 'APPEND needs a message literal');
    }
    if (!folder) return this.#tagged(tag, 'NO', "Mailbox doesn't exist", 'TRYCREATE');
    const flags = args[1]?.kind === 'list' ? args[1].items.map((t) => t.value) : [];
    const dateTok = args.slice(1, -1).find((t) => t.kind === 'string');
    const internalDate = dateTok ? parseImapDate(dateTok.value) : undefined;
    const message = this.#store.addMessage(folder.path, Buffer.from(data.buf), {
      flags,
      ...(internalDate ? { internalDate } : {}),
    });
    if (this.selected?.folder === folder) this.#sync(false);
    this.#tagged(
      tag,
      'OK',
      'APPEND completed',
      this.#server.capabilities.uidplus
        ? `APPENDUID ${folder.uidValidity} ${message.uid}`
        : undefined,
    );
  }

  // Selected state ------------------------------------------------------------------------------

  /**
   * Tells the client about messages added (and, when allowed, removed) by someone else since it
   * last heard, so sequence numbers stay consistent.
   */
  #sync(allowExpunge: boolean): void {
    const sel = this.selected;
    if (!sel) return;
    const live = new Set(sel.folder.messages.map((m) => m.uid));
    if (allowExpunge) {
      for (let i = 0; i < sel.uids.length;) {
        if (live.has(sel.uids[i]!)) i++;
        else {
          sel.uids.splice(i, 1);
          this.#untagged(`${i + 1} EXPUNGE`);
        }
      }
    }
    const known = new Set(sel.uids);
    const added = sel.folder.messages.filter((m) => !known.has(m.uid));
    if (added.length) {
      sel.uids.push(...added.map((m) => m.uid));
      this.#untagged(`${sel.uids.length} EXISTS`);
    }
  }

  /** Messages addressed by a sequence or UID set, with their sequence numbers. */
  #resolve(set: string, byUid: boolean): { seq: number; message: FakeMessage }[] {
    const sel = this.selected!;
    const star = byUid
      ? (sel.folder.messages[sel.folder.messages.length - 1]?.uid ?? 0)
      : sel.uids.length;
    const ranges = parseSet(set, star);
    if (!ranges) throw new ParseError('Invalid message set');
    const byUidMap = new Map(sel.folder.messages.map((m) => [m.uid, m]));
    const out: { seq: number; message: FakeMessage }[] = [];
    sel.uids.forEach((uid, i) => {
      const message = byUidMap.get(uid);
      if (message && inRanges(ranges, byUid ? uid : i + 1)) out.push({ seq: i + 1, message });
    });
    return out;
  }

  #requireWritable(tag: string): boolean {
    if (this.selected?.readOnly) {
      this.#tagged(tag, 'NO', 'Mailbox is read-only', 'READ-ONLY');
      return false;
    }
    return true;
  }

  async #search(tag: string, args: Tok[], uid: boolean): Promise<void> {
    let rest = args;
    if (rest[0]?.value.toUpperCase() === 'CHARSET') rest = rest.slice(2);
    const compiled = compileSearch(rest);
    const sel = this.selected!;
    const messages = sel.uids
      .map((u, i) => ({ seq: i + 1, message: sel.folder.messages.find((m) => m.uid === u) }))
      .filter((e): e is { seq: number; message: FakeMessage } => e.message !== undefined);
    const maxUid = sel.folder.messages[sel.folder.messages.length - 1]?.uid ?? 0;
    const hits: number[] = [];
    for (const { seq, message } of messages) {
      const index = compiled.needsIndex ? await indexMessage(message) : undefined;
      if (
        compiled.predicate({
          message,
          seq,
          maxUid,
          count: sel.uids.length,
          ...(index ? { index } : {}),
        })
      ) {
        hits.push(uid ? message.uid : seq);
      }
    }
    this.#untagged(`SEARCH${hits.map((n) => ` ${n}`).join('')}`);
    this.#tagged(tag, 'OK', 'SEARCH completed');
  }

  #storeFlags(tag: string, args: Tok[], uid: boolean): void {
    if (!this.#requireWritable(tag)) return;
    const [setTok, modeTok, flagsTok] = args;
    const mode = /^([+-]?)FLAGS(\.SILENT)?$/i.exec(modeTok?.value ?? '');
    if (!setTok || !mode || !flagsTok) return this.#tagged(tag, 'BAD', 'Invalid STORE arguments');
    const flags = (flagsTok.kind === 'list' ? flagsTok.items : [flagsTok])
      .map((t) => canonicalFlag(t.value))
      .filter((f) => f.toLowerCase() !== '\\recent');
    for (const { seq, message } of this.#resolve(setTok.value, uid)) {
      if (mode[1] === '+') for (const f of flags) message.flags.add(f);
      else if (mode[1] === '-') for (const f of flags) message.flags.delete(f);
      else message.flags = new Set(flags);
      if (!mode[2]) {
        this.#untagged(
          `${seq} FETCH (${uid ? `UID ${message.uid} ` : ''}FLAGS ${formatFlags(message.flags)})`,
        );
      }
    }
    this.#tagged(tag, 'OK', 'STORE completed');
  }

  #copy(tag: string, args: Tok[], uid: boolean, move: boolean): void {
    if (move && !this.#requireWritable(tag)) return;
    const [setTok, destTok] = args;
    if (!setTok || !destTok) return this.#tagged(tag, 'BAD', 'Missing arguments');
    const target = this.#store.folder(this.#folderArg(destTok));
    if (!target) return this.#tagged(tag, 'NO', "Mailbox doesn't exist", 'TRYCREATE');
    const source = this.#resolve(setTok.value, uid);
    const srcUids: number[] = [];
    const dstUids: number[] = [];
    for (const { message } of source) {
      const copy = this.#store.addMessage(target.path, Buffer.from(message.raw), {
        flags: [...message.flags],
        internalDate: message.internalDate,
      });
      srcUids.push(message.uid);
      dstUids.push(copy.uid);
    }
    const code =
      this.#server.capabilities.uidplus && srcUids.length
        ? `COPYUID ${target.uidValidity} ${compressUids(srcUids)} ${compressUids(dstUids)}`
        : undefined;
    if (!move) return this.#tagged(tag, 'OK', 'COPY completed', code);
    if (code) this.#untagged(`OK [${code}] Moved`);
    const sel = this.selected!;
    for (const uidToRemove of srcUids) {
      const index = sel.uids.indexOf(uidToRemove);
      if (index >= 0) sel.uids.splice(index, 1);
      const at = sel.folder.messages.findIndex((m) => m.uid === uidToRemove);
      if (at >= 0) sel.folder.messages.splice(at, 1);
      if (index >= 0) this.#untagged(`${index + 1} EXPUNGE`);
    }
    this.#sync(false);
    this.#tagged(tag, 'OK', 'MOVE completed');
  }

  #expungeCommand(tag: string, args: Tok[], uid: boolean): void {
    if (!this.#requireWritable(tag)) return;
    const only =
      uid && args[0]
        ? new Set(this.#resolve(args[0].value, true).map((e) => e.message.uid))
        : undefined;
    this.#expunge(only, true);
    this.#tagged(tag, 'OK', 'EXPUNGE completed');
  }

  #expunge(only: Set<number> | undefined, announce: boolean): void {
    const sel = this.selected!;
    const doomed = new Set(
      sel.folder.messages
        .filter((m) => m.flags.has('\\Deleted') && (!only || only.has(m.uid)))
        .map((m) => m.uid),
    );
    for (let i = sel.folder.messages.length - 1; i >= 0; i--) {
      if (doomed.has(sel.folder.messages[i]!.uid)) sel.folder.messages.splice(i, 1);
    }
    for (let i = 0; i < sel.uids.length;) {
      if (doomed.has(sel.uids[i]!)) {
        sel.uids.splice(i, 1);
        if (announce) this.#untagged(`${i + 1} EXPUNGE`);
      } else i++;
    }
  }

  // FETCH ----------------------------------------------------------------------------------------

  async #fetch(tag: string, args: Tok[], uid: boolean): Promise<void> {
    const [setTok, itemsTok] = args;
    if (!setTok || !itemsTok) return this.#tagged(tag, 'BAD', 'FETCH needs a set and items');
    let items = itemsTok.kind === 'list' ? itemsTok.items.map((t) => t.value) : [itemsTok.value];
    items = items.flatMap((item) => {
      switch (item.toUpperCase()) {
        case 'ALL':
          return ['FLAGS', 'INTERNALDATE', 'RFC822.SIZE', 'ENVELOPE'];
        case 'FAST':
          return ['FLAGS', 'INTERNALDATE', 'RFC822.SIZE'];
        case 'FULL':
          return ['FLAGS', 'INTERNALDATE', 'RFC822.SIZE', 'ENVELOPE', 'BODY'];
        default:
          return [item];
      }
    });
    if (uid && !items.some((i) => i.toUpperCase() === 'UID')) items.unshift('UID');
    for (const { seq, message } of this.#resolve(setTok.value, uid)) {
      const root = parseMime(message.raw);
      const chunks: (string | Buffer)[] = [];
      let seenSet = false;
      let flagsSent = false;
      const push = (key: string, value: string | Buffer) => {
        chunks.push(chunks.length ? ' ' : '', `${key} `, value);
      };
      const body = (
        key: string,
        data: Buffer,
        partial: [number, number | undefined] | undefined,
      ) => {
        const sliced = partial
          ? data.subarray(
              partial[0],
              partial[1] === undefined ? undefined : partial[0] + partial[1],
            )
          : data;
        chunks.push(
          chunks.length ? ' ' : '',
          `${key}${partial ? `<${partial[0]}>` : ''} {${sliced.length}}\r\n`,
          sliced,
        );
      };
      for (const item of items) {
        const upper = item.toUpperCase();
        const section = /^BODY(\.PEEK)?\[(.*)\](?:<(\d+)(?:\.(\d+))?>)?$/is.exec(item);
        if (section) {
          const data = sectionData(root, message.raw, section[2] ?? '');
          const partial: [number, number | undefined] | undefined =
            section[3] !== undefined
              ? [Number(section[3]), section[4] === undefined ? undefined : Number(section[4])]
              : undefined;
          body(`BODY[${section[2] ?? ''}]`, data ?? Buffer.alloc(0), partial);
          if (!section[1] && !this.selected!.readOnly && !message.flags.has('\\Seen')) {
            message.flags.add('\\Seen');
            seenSet = true;
          }
          continue;
        }
        switch (upper) {
          case 'UID':
            push('UID', String(message.uid));
            break;
          case 'FLAGS':
            flagsSent = true;
            push('FLAGS', formatFlags(message.flags));
            break;
          case 'INTERNALDATE':
            push('INTERNALDATE', `"${formatInternalDate(message.internalDate)}"`);
            break;
          case 'RFC822.SIZE':
            push('RFC822.SIZE', String(message.size));
            break;
          case 'ENVELOPE':
            push('ENVELOPE', envelope(root));
            break;
          case 'BODYSTRUCTURE':
            push('BODYSTRUCTURE', bodyStructure(root, true));
            break;
          case 'BODY':
            push('BODY', bodyStructure(root, false));
            break;
          case 'RFC822':
            body('RFC822', message.raw, undefined);
            if (!this.selected!.readOnly && !message.flags.has('\\Seen')) {
              message.flags.add('\\Seen');
              seenSet = true;
            }
            break;
          case 'RFC822.HEADER':
            body('RFC822.HEADER', root.headerBytes, undefined);
            break;
          case 'RFC822.TEXT':
            body('RFC822.TEXT', root.body, undefined);
            break;
          default:
            return this.#tagged(tag, 'BAD', `Unknown FETCH item ${item}`);
        }
      }
      if (seenSet && !flagsSent) push('FLAGS', formatFlags(message.flags));
      this.#write(
        Buffer.concat([
          Buffer.from(`* ${seq} FETCH (`),
          ...chunks.map((c) => (typeof c === 'string' ? Buffer.from(c) : c)),
          Buffer.from(')\r\n'),
        ]),
      );
    }
    this.#tagged(tag, 'OK', 'FETCH completed');
  }
}

/** Folder names are modified UTF-7, so control characters never reach the quoted string. */
function quotePath(path: string): string {
  return `"${encodeMutf7(path).replace(/[\\"]/g, '\\$&')}"`;
}

/** Bytes for a `BODY[<section>]` request, or undefined when the part does not exist. */
function sectionData(root: MimeNode, raw: Buffer, section: string): Buffer | undefined {
  const match =
    /^((?:\d+\.)*\d+)?(?:\.?(HEADER\.FIELDS(?:\.NOT)?|HEADER|TEXT|MIME)(?:\s*\((.*)\))?)?$/is.exec(
      section.trim(),
    );
  if (!match) return undefined;
  const path = match[1] ? match[1].split('.').map(Number) : [];
  const kind = match[2]?.toUpperCase();
  const node = path.length ? resolvePart(root, path) : root;
  if (!node) return undefined;
  if (!kind) return path.length ? node.body : raw;
  if (kind === 'MIME') return node.headerBytes;
  // HEADER and TEXT of a message/rfc822 part refer to the embedded message.
  const target = path.length && node.embedded ? node.embedded : node;
  if (kind === 'TEXT') return target.body;
  if (kind === 'HEADER') return target.headerBytes;
  const names = new Set(
    (match[3] ?? '')
      .split(/\s+/)
      .filter(Boolean)
      .map((n) => n.toLowerCase()),
  );
  const negate = kind.endsWith('.NOT');
  const lines = target.headers
    .filter((h) => names.has(h.name.toLowerCase()) !== negate)
    .map((h) => h.raw);
  return Buffer.concat([Buffer.from(lines.join('').replace(/\r?\n/g, '\r\n')), CRLF]);
}

interface ServerState {
  security: 'tls' | 'starttls';
  store: MemoryMailStore;
  users: Record<string, string>;
  capabilities: ImapCapabilities;
  hooks: ImapHooks;
  secureContext: tls.SecureContext;
  sleep(ms: number): Promise<void>;
  track(socket: net.Socket): void;
}

/** Starts the fake IMAP server on an ephemeral port on 127.0.0.1. */
export async function startFakeImap(options: FakeImapOptions): Promise<FakeImapServer> {
  const sockets = new Set<net.Socket>();
  const timers = new Set<{ timer: NodeJS.Timeout; done: () => void }>();
  const secureContext = tls.createSecureContext({ key: options.key, cert: options.cert });
  const state: ServerState = {
    security: options.security,
    store: options.store,
    users: options.users,
    capabilities: options.capabilities,
    hooks: options.hooks,
    secureContext,
    sleep: (ms) =>
      new Promise<void>((resolve) => {
        const entry = {
          timer: setTimeout(() => {
            timers.delete(entry);
            resolve();
          }, ms),
          done: resolve,
        };
        timers.add(entry);
      }),
    track: (socket) => {
      socket.setNoDelay(true);
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    },
  };
  const onSocket = (socket: net.Socket, secure: boolean) => {
    state.track(socket);
    new Session(state, socket, secure);
  };
  const server: net.Server =
    options.security === 'tls'
      ? tls.createServer({ key: options.key, cert: options.cert }, (socket) =>
          onSocket(socket, true),
        )
      : net.createServer((socket) => onSocket(socket, false));
  server.on('connection', (socket) => state.track(socket));
  server.on('tlsClientError', () => undefined);
  server.on('error', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    async close() {
      for (const { timer, done } of timers) {
        clearTimeout(timer);
        done();
      }
      timers.clear();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
