import { inspect } from 'node:util';
import { noopLogger } from '@zorma/connector-sdk';
import type { Logger, ObservedCertificate, UpstreamTls } from '@zorma/connector-sdk';
import type {
  FetchMessageObject,
  FetchQueryObject,
  ImapFlow,
  ListResponse,
  MessageAddressObject,
  MessageStructureObject,
  SearchObject,
} from 'imapflow';
import { classifySmtpError, scrubError } from './classify.ts';
import type { Secrets } from './classify.ts';
import {
  ADDRESS_RE,
  emailConfigSchema,
  emailSecretSchema,
  parseAllowedRecipients,
} from './config.ts';
import type { AllowedRecipient, EmailConfig } from './config.ts';
import { EmailError, isEmailError } from './errors.ts';
import type { EmailProtocol } from './errors.ts';
import { ImapSession } from './imap.ts';
import type { ImapOperation } from './imap.ts';
import {
  CONNECT_TIMEOUT_MS,
  GREETING_TIMEOUT_MS,
  IMAP_IDLE_CLOSE_MS,
  MAX_FOLDER_PATH_CHARS,
  MAX_MESSAGE_BYTES,
  MAX_OUTGOING_MESSAGE_BYTES,
  MAX_RECIPIENTS,
  MAX_SEARCH_RESULTS,
  MAX_SEARCH_TEXT_CHARS,
  OPERATION_TIMEOUT_MS,
  SEND_TIMEOUT_MS,
} from './limits.ts';
import { sendSmtp, verifySmtp } from './smtp.ts';
import type { SmtpCallOptions, SmtpEnvelope, SmtpSendResult, SmtpVerifyResult } from './smtp.ts';
import { CertificateRecorder, createTlsPolicy } from './tls.ts';
import type { TlsPolicy } from './tls.ts';

export type { SmtpEnvelope, SmtpSendResult, SmtpVerifyResult } from './smtp.ts';

export interface EmailClientOptions {
  /** Instance config; parsed again with `emailConfigSchema`. */
  config: EmailConfig;
  password: string;
  tls: UpstreamTls;
  connectTimeoutMs?: number;
  greetingTimeoutMs?: number;
  /** Deadline of one IMAP operation (including connecting) and of `verifySmtp`. */
  operationTimeoutMs?: number;
  /** Deadline of one `sendRaw`. */
  sendTimeoutMs?: number;
  idleCloseMs?: number;
  /** How long the folder list is cached for `specialFolder` (default 5 s, 0 = off). */
  folderCacheMs?: number;
}

/** Options every client method accepts. */
export interface CallOptions {
  signal?: AbortSignal;
  /** Receives one debug entry per operation (name, protocol, duration, outcome code). */
  log?: Logger;
}

export type SpecialUse = 'sent' | 'drafts' | 'trash' | 'junk' | 'archive';
export type FolderSpecialUse = SpecialUse | 'inbox' | 'all' | 'flagged';

export interface Address {
  name?: string;
  address: string;
}

export interface FolderInfo {
  path: string;
  name: string;
  delimiter: string;
  parent_path: string | null;
  /** From the server's SPECIAL-USE attribute, or guessed from well-known names. */
  special_use: FolderSpecialUse | null;
  flags: string[];
  subscribed: boolean;
  /** Cannot be selected (a pure container or a non-existent parent). */
  no_select: boolean;
  has_children: boolean;
  messages?: number;
  unseen?: number;
}

export interface FolderStatus {
  path: string;
  messages: number;
  unseen: number;
  uid_next: number;
  uid_validity: string;
}

/**
 * Search criteria. Strings are matched as substrings by the server (case-insensitive for ASCII
 * on most servers) and go to imapflow as values; imapflow quotes them or sends literals.
 * `since`/`before` compare the internal (received) date, `sent_since`/`sent_before` the Date
 * header; only the day counts. All criteria are combined with AND; `or` needs ≥ 2 entries.
 */
export interface SearchQuery {
  seen?: boolean;
  flagged?: boolean;
  answered?: boolean;
  deleted?: boolean;
  draft?: boolean;
  from?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  body?: string;
  text?: string;
  since?: Date | string;
  before?: Date | string;
  sent_since?: Date | string;
  sent_before?: Date | string;
  larger?: number;
  smaller?: number;
  /** Header name → substring (empty string: header present). */
  header?: Record<string, string>;
  keyword?: string;
  unkeyword?: string;
  uids?: number[];
  or?: SearchQuery[];
  not?: SearchQuery;
}

/**
 * One message as listed. Values are raw, exactly as the server reports them (attacker-controlled
 * text included): the content layer sanitises them before they reach a tool result.
 */
export interface MessageSummary {
  uid: number;
  flags: string[];
  size: number;
  /** ISO time the server received the message. */
  internal_date: string | null;
  /** ISO time from the Date header. */
  date: string | null;
  subject: string;
  from: Address[];
  sender: Address[];
  reply_to: Address[];
  to: Address[];
  cc: Address[];
  bcc: Address[];
  message_id: string | null;
  in_reply_to: string | null;
  references: string[];
  has_attachments: boolean;
}

export interface ImapInfo {
  /** CAPABILITY list (upper case) after login. */
  capabilities: string[];
  move: boolean;
  uidplus: boolean;
  special_use: boolean;
  /** Server name and version from the ID extension, when sent. */
  server_name?: string;
  server_version?: string;
}

export interface SetFlagsResult {
  /** UIDs that exist and were updated. */
  updated: number[];
  /** Requested UIDs that do not exist in the folder. */
  missing: number[];
}

export interface TransferResult {
  /** Source UID → UID in the destination, when the server reports COPYUID. */
  uid_map?: Record<number, number>;
  missing: number[];
}

export type FlagChange = { add?: string[]; remove?: string[] };

const SYSTEM_FLAGS = new Map(
  ['\\Seen', '\\Answered', '\\Flagged', '\\Draft', '\\Deleted', '\\Recent'].map((f) => [
    f.toLowerCase(),
    f,
  ]),
);
const KEYWORD_RE = /^\$?[A-Za-z0-9_.-]{1,64}$/;
const HEADER_NAME_RE = /^[!-9;-~]{1,64}$/;
const UID_MAX = 0xffff_ffff;

const SPECIAL_NAMES: Record<SpecialUse, string[]> = {
  sent: ['sent', 'sent items', 'sent messages', 'sent mail'],
  drafts: ['drafts', 'draft'],
  trash: ['trash', 'deleted items', 'deleted messages', 'bin'],
  junk: ['junk', 'spam', 'junk e-mail', 'junk email'],
  archive: ['archive', 'archives'],
};
const SPECIAL_PREFIXES = ['', 'inbox.', 'inbox/', '[gmail]/', '[google mail]/'];
const SPECIAL_FLAG: Record<SpecialUse, string> = {
  sent: '\\Sent',
  drafts: '\\Drafts',
  trash: '\\Trash',
  junk: '\\Junk',
  archive: '\\Archive',
};

function invalid(message: string, details?: Record<string, unknown>): EmailError {
  return new EmailError('invalid_argument', message, details ? { details } : {});
}

/** Rejects empty, overlong and control-character folder paths before any command. */
export function validateFolderPath(path: unknown, what = 'Folder'): string {
  if (typeof path !== 'string' || path.length === 0)
    throw invalid(`${what} path must not be empty.`);
  if (path.length > MAX_FOLDER_PATH_CHARS) {
    throw invalid(`${what} path is longer than ${MAX_FOLDER_PATH_CHARS} characters.`);
  }
  if (/[\p{Cc}\u2028\u2029]/u.test(path)) {
    throw invalid(`${what} path must not contain control characters.`);
  }
  return path;
}

/** Positive 32-bit integers, deduplicated and sorted. */
export function normalizeUids(uids: unknown): number[] {
  if (!Array.isArray(uids) || uids.length === 0) throw invalid('At least one UID is required.');
  const out = new Set<number>();
  for (const uid of uids) {
    if (typeof uid !== 'number' || !Number.isInteger(uid) || uid < 1 || uid > UID_MAX) {
      throw invalid('UIDs must be positive integers.', { uid: String(uid).slice(0, 20) });
    }
    out.add(uid);
  }
  return [...out].sort((a, b) => a - b);
}

/** `1:3,7,9:10` for sorted UIDs. */
export function uidSet(uids: number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < uids.length;) {
    let j = i;
    while (j + 1 < uids.length && uids[j + 1] === uids[j]! + 1) j++;
    parts.push(i === j ? String(uids[i]) : `${uids[i]}:${uids[j]}`);
    i = j + 1;
  }
  return parts.join(',');
}

/**
 * Flag names for STORE/APPEND: system flags (case-insensitive, returned canonical) and keywords
 * matching `^\$?[A-Za-z0-9_.-]{1,64}$`. `\Deleted` and `\Recent` are refused: deletion goes
 * through `deleteMessages` only, `\Recent` is server-managed.
 */
export function normalizeFlags(flags: unknown): string[] {
  if (flags === undefined) return [];
  if (!Array.isArray(flags)) throw invalid('Flags must be a list of strings.');
  const out = new Set<string>();
  for (const flag of flags) {
    if (typeof flag !== 'string') throw invalid('Flags must be strings.');
    if (flag.startsWith('\\')) {
      const canonical = SYSTEM_FLAGS.get(flag.toLowerCase());
      if (!canonical) throw invalid(`Unknown system flag ${JSON.stringify(flag.slice(0, 70))}.`);
      if (canonical === '\\Deleted' || canonical === '\\Recent') {
        throw invalid(`The flag ${canonical} cannot be set or cleared here.`);
      }
      out.add(canonical);
    } else {
      if (!KEYWORD_RE.test(flag))
        throw invalid(`Invalid flag name ${JSON.stringify(flag.slice(0, 70))}.`);
      out.add(flag);
    }
  }
  return [...out];
}

function searchText(value: unknown, field: string): string {
  if (typeof value !== 'string') throw invalid(`Search field ${field} must be a string.`);
  if (value.length > MAX_SEARCH_TEXT_CHARS) {
    throw invalid(`Search field ${field} is longer than ${MAX_SEARCH_TEXT_CHARS} characters.`);
  }
  if (/[\p{Cc}]/u.test(value))
    throw invalid(`Search field ${field} must not contain control characters.`);
  return value;
}

function searchDate(value: unknown, field: string): Date {
  const d = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : undefined;
  if (!d || Number.isNaN(d.getTime())) throw invalid(`Search field ${field} must be a date.`);
  return d;
}

function searchSize(value: unknown, field: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    throw invalid(`Search field ${field} must be a non-negative integer.`);
  }
  return value;
}

/** Translates the connector's `SearchQuery` to imapflow's search object (values only). */
export function toImapSearch(query: SearchQuery, depth = 0): SearchObject {
  if (depth > 4) throw invalid('Search query is nested too deeply.');
  if (!query || typeof query !== 'object') throw invalid('Search query must be an object.');
  const out: SearchObject = {};
  for (const key of ['seen', 'flagged', 'answered', 'deleted', 'draft'] as const) {
    const v = query[key];
    if (v === undefined) continue;
    if (typeof v !== 'boolean') throw invalid(`Search field ${key} must be true or false.`);
    out[key] = v;
  }
  for (const key of ['from', 'to', 'cc', 'bcc', 'subject', 'body', 'text'] as const) {
    if (query[key] !== undefined) out[key] = searchText(query[key], key);
  }
  if (query.since !== undefined) out.since = searchDate(query.since, 'since');
  if (query.before !== undefined) out.before = searchDate(query.before, 'before');
  if (query.sent_since !== undefined) out.sentSince = searchDate(query.sent_since, 'sent_since');
  if (query.sent_before !== undefined)
    out.sentBefore = searchDate(query.sent_before, 'sent_before');
  if (query.larger !== undefined) out.larger = searchSize(query.larger, 'larger');
  if (query.smaller !== undefined) out.smaller = searchSize(query.smaller, 'smaller');
  if (query.keyword !== undefined) out.keyword = normalizeKeyword(query.keyword);
  if (query.unkeyword !== undefined) out.unKeyword = normalizeKeyword(query.unkeyword);
  if (query.header !== undefined) {
    if (!query.header || typeof query.header !== 'object')
      throw invalid('Search field header must be an object.');
    const entries = Object.entries(query.header);
    if (entries.length > 10) throw invalid('At most 10 header criteria are allowed.');
    const header: Record<string, string | boolean> = {};
    for (const [name, value] of entries) {
      if (!HEADER_NAME_RE.test(name))
        throw invalid(`Invalid header name ${JSON.stringify(name.slice(0, 70))}.`);
      const text = searchText(value, `header.${name}`);
      header[name] = text === '' ? true : text;
    }
    out.header = header;
  }
  if (query.uids !== undefined) out.uid = uidSet(normalizeUids(query.uids));
  if (query.or !== undefined) {
    if (!Array.isArray(query.or) || query.or.length < 2 || query.or.length > 10) {
      throw invalid('Search field or needs 2 to 10 alternatives.');
    }
    out.or = query.or.map((q) => toImapSearch(q, depth + 1));
  }
  if (query.not !== undefined) out.not = toImapSearch(query.not, depth + 1);
  if (Object.keys(out).length === 0) out.all = true;
  return out;
}

function normalizeKeyword(value: unknown): string {
  if (typeof value !== 'string' || !KEYWORD_RE.test(value)) throw invalid('Invalid keyword.');
  return value;
}

function addresses(list: MessageAddressObject[] | undefined): Address[] {
  const out: Address[] = [];
  for (const a of list ?? []) {
    if (!a.address) continue;
    out.push(a.name ? { name: a.name, address: a.address } : { address: a.address });
  }
  return out;
}

function isoDate(value: Date | string | undefined): string | null {
  if (value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Message-IDs in a `References:` header block (unfolded). */
export function parseReferences(headers: Buffer | undefined): string[] {
  if (!headers) return [];
  const text = headers.toString('latin1').replace(/\r?\n[ \t]+/g, ' ');
  const line = /^references:(.*)$/im.exec(text)?.[1] ?? '';
  return [...line.matchAll(/<[^<>\s]{1,995}>/g)].map((m) => m[0]).slice(0, 100);
}

/**
 * Whether the BODYSTRUCTURE contains an attachment: a part with disposition `attachment`, or a
 * leaf that is neither text nor multipart and not an inline part referenced by Content-ID.
 */
export function hasAttachments(node: MessageStructureObject | undefined, depth = 0): boolean {
  if (!node || depth > 20) return false;
  const type = (node.type ?? '').toLowerCase();
  const disposition = node.disposition?.toLowerCase();
  if (disposition === 'attachment') return true;
  if (node.childNodes?.length) return node.childNodes.some((c) => hasAttachments(c, depth + 1));
  if (type.startsWith('multipart/') || type.startsWith('text/')) return false;
  if (node.id && disposition !== 'attachment') return false;
  return true;
}

const SUMMARY_QUERY: FetchQueryObject = {
  uid: true,
  flags: true,
  size: true,
  internalDate: true,
  envelope: true,
  bodyStructure: true,
  headers: ['references'],
};

function toSummary(m: FetchMessageObject): MessageSummary {
  const env = m.envelope ?? {};
  return {
    uid: m.uid,
    flags: [...(m.flags ?? [])],
    size: m.size ?? 0,
    internal_date: isoDate(m.internalDate),
    date: isoDate(env.date),
    subject: env.subject ?? '',
    from: addresses(env.from),
    sender: addresses(env.sender),
    reply_to: addresses(env.replyTo),
    to: addresses(env.to),
    cc: addresses(env.cc),
    bcc: addresses(env.bcc),
    message_id: env.messageId ?? null,
    in_reply_to: env.inReplyTo ?? null,
    references: parseReferences(m.headers),
    has_attachments: hasAttachments(m.bodyStructure),
  };
}

const SPECIAL_USE_MAP: Record<string, FolderSpecialUse> = {
  '\\sent': 'sent',
  '\\drafts': 'drafts',
  '\\trash': 'trash',
  '\\junk': 'junk',
  '\\archive': 'archive',
  '\\all': 'all',
  '\\flagged': 'flagged',
  '\\inbox': 'inbox',
};

function toFolderInfo(l: ListResponse, all: ListResponse[]): FolderInfo {
  const flags = [...l.flags];
  const lower = flags.map((f) => f.toLowerCase());
  const info: FolderInfo = {
    path: l.path,
    name: l.name,
    delimiter: l.delimiter,
    parent_path: l.parentPath || null,
    special_use: l.specialUse ? (SPECIAL_USE_MAP[l.specialUse.toLowerCase()] ?? null) : null,
    flags,
    subscribed: l.subscribed,
    no_select: lower.includes('\\noselect') || lower.includes('\\nonexistent'),
    has_children:
      lower.includes('\\haschildren') ||
      (!lower.includes('\\hasnochildren') && all.some((o) => o.parentPath === l.path)),
  };
  if (l.status) {
    if (l.status.messages !== undefined) info.messages = l.status.messages;
    if (l.status.unseen !== undefined) info.unseen = l.status.unseen;
  }
  return info;
}

/**
 * Facade over one mailbox (IMAP) and its submission server (SMTP): the only thing tools talk to.
 * Every method validates its arguments before any command, maps every failure to an
 * `EmailError`, and accepts `{ signal, log }`. The password lives in a private field and is never
 * part of errors, logs, `JSON.stringify` or `util.inspect` output.
 */
export class EmailClient {
  readonly config: Readonly<EmailConfig>;
  readonly tls: UpstreamTls;
  /** Parsed `allowedRecipients`; undefined = no restriction. */
  readonly allowedRecipients: readonly AllowedRecipient[] | undefined;
  readonly #secrets: Secrets;
  readonly #policy: TlsPolicy;
  readonly #certs = new CertificateRecorder();
  readonly #imap: ImapSession;
  readonly #timeouts: { connect: number; greeting: number; operation: number; send: number };
  readonly #folderCacheMs: number;
  #folderCache: { at: number; folders: ListResponse[] } | undefined;

  constructor(options: EmailClientOptions) {
    const parsed = emailConfigSchema.safeParse(options.config);
    if (!parsed.success) {
      const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || 'config'))];
      throw invalid(`Invalid e-mail configuration: ${fields.join(', ')}.`, { fields });
    }
    const secret = emailSecretSchema.safeParse({ password: options.password });
    if (!secret.success) throw invalid('The password is missing or contains line breaks.');
    let allowed: AllowedRecipient[] | undefined;
    try {
      allowed = parseAllowedRecipients(parsed.data.allowedRecipients);
    } catch (err) {
      throw invalid(err instanceof Error ? err.message : 'Invalid allowed recipients.');
    }
    this.config = Object.freeze({ ...parsed.data });
    this.allowedRecipients = allowed ? Object.freeze(allowed) : undefined;
    this.#secrets = { username: parsed.data.username, password: secret.data.password };
    this.#policy = createTlsPolicy(options.tls);
    this.tls = this.#policy.tls;
    this.#timeouts = {
      connect: options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
      greeting: options.greetingTimeoutMs ?? GREETING_TIMEOUT_MS,
      operation: options.operationTimeoutMs ?? OPERATION_TIMEOUT_MS,
      send: options.sendTimeoutMs ?? SEND_TIMEOUT_MS,
    };
    this.#folderCacheMs = options.folderCacheMs ?? 5_000;
    this.#imap = new ImapSession({
      host: this.config.imapHost,
      port: this.config.imapPort,
      security: this.config.imapSecurity,
      secrets: this.#secrets,
      policy: this.#policy,
      onCertificate: (c) => this.#certs.record('imap', c),
      connectTimeoutMs: this.#timeouts.connect,
      greetingTimeoutMs: this.#timeouts.greeting,
      operationTimeoutMs: this.#timeouts.operation,
      idleCloseMs: options.idleCloseMs ?? IMAP_IDLE_CLOSE_MS,
    });
  }

  /** True when an SMTP server is configured (send, reply and forward can run). */
  get sendingConfigured(): boolean {
    return this.config.smtpHost !== undefined;
  }

  /** Leaf certificate of the last successful handshake with that server. */
  observedCertificate(protocol: EmailProtocol): ObservedCertificate | undefined {
    return this.#certs.get(protocol);
  }

  /** IMAP connections opened so far (diagnostics and tests). */
  get imapConnectionsOpened(): number {
    return this.#imap.connectionsOpened;
  }

  /** Logs out (waiting for running operations) and closes. Later calls fail with `failed_precondition`. */
  async close(): Promise<void> {
    await this.#imap.close();
  }

  // --- IMAP ---------------------------------------------------------------------------------

  #run<T>(
    name: string,
    fn: (op: ImapOperation) => Promise<T>,
    options: CallOptions,
    folder?: string,
  ): Promise<T> {
    return this.#imap
      .run(name, fn, { signal: options.signal, log: options.log, folder })
      .catch((err: unknown) => {
        throw scrubError(
          isEmailError(err)
            ? err
            : new EmailError('internal', 'Unexpected error in the e-mail connector.'),
          this.#secrets,
        );
      });
  }

  /** Selects `path` (read-only unless `write`) for the duration of `fn`; returns UIDVALIDITY too. */
  async #inFolder<T>(
    op: ImapOperation,
    path: string,
    write: boolean,
    fn: (client: ImapFlow, uidValidity: string) => Promise<T>,
  ): Promise<T> {
    const lock = await op.client.getMailboxLock(path, { readOnly: !write });
    try {
      const mailbox = op.client.mailbox;
      if (!mailbox)
        throw new EmailError('unavailable', 'The IMAP folder could not be opened.', {
          protocol: 'imap',
          retryable: true,
        });
      if (write && mailbox.readOnly) {
        throw new EmailError('permission_denied', 'The IMAP server opened the folder read-only.', {
          protocol: 'imap',
        });
      }
      return await fn(op.client, String(mailbox.uidValidity));
    } finally {
      lock.release();
    }
  }

  async #existing(op: ImapOperation, client: ImapFlow, uids: number[]): Promise<number[]> {
    const found = await client.search({ uid: uidSet(uids) }, { uid: true });
    if (!Array.isArray(found)) throw op.failure('The IMAP server could not look up the messages.');
    const set = new Set(found);
    return uids.filter((u) => set.has(u));
  }

  /**
   * Without UIDPLUS, imapflow expunges with a plain EXPUNGE (for `messageDelete` and for the
   * COPY + delete fallback of `messageMove`), which also removes every other message flagged
   * `\Deleted`. Refuse when such messages exist. Another client could flag one between this check
   * and the EXPUNGE; that window cannot be closed without UIDPLUS.
   */
  async #guardPlainExpunge(op: ImapOperation, client: ImapFlow, uids: number[]): Promise<void> {
    if (client.capabilities.has('UIDPLUS')) return;
    const flagged = await client.search({ deleted: true }, { uid: true });
    if (!Array.isArray(flagged))
      throw op.failure('The IMAP server could not search for deleted messages.');
    const mine = new Set(uids);
    const others = flagged.filter((u) => !mine.has(u));
    if (others.length > 0) {
      throw new EmailError(
        'failed_precondition',
        `The folder contains ${others.length} other message(s) already marked as deleted, and the server lacks UIDPLUS: removing the requested messages would remove those too. Clean up the folder in a mail program first.`,
        { protocol: 'imap', details: { other_deleted: others.length } },
      );
    }
  }

  async #listFolders(op: ImapOperation, withCounts: boolean): Promise<ListResponse[]> {
    if (
      !withCounts &&
      this.#folderCache &&
      Date.now() - this.#folderCache.at < this.#folderCacheMs
    ) {
      return this.#folderCache.folders;
    }
    const folders = await op.client.list(
      withCounts ? { statusQuery: { messages: true, unseen: true } } : {},
    );
    if (this.#folderCacheMs > 0 && !withCounts) this.#folderCache = { at: Date.now(), folders };
    return folders;
  }

  /** CAPABILITY list and server identity (connects when needed). */
  async imapInfo(options: CallOptions = {}): Promise<ImapInfo> {
    return this.#run(
      'imap_info',
      async () => {
        const caps = this.#imap.capabilities;
        const info = this.#imap.serverInfo;
        return {
          capabilities: [...caps],
          move: caps.includes('MOVE'),
          uidplus: caps.includes('UIDPLUS'),
          special_use: caps.includes('SPECIAL-USE'),
          ...(info?.name ? { server_name: info.name } : {}),
          ...(info?.version ? { server_version: info.version } : {}),
        };
      },
      options,
    );
  }

  /**
   * All folders; with `withCounts` also message and unseen counts (one STATUS per folder).
   * `fresh` skips the short-lived folder cache, for callers that decide on the current list.
   */
  async listFolders(
    options: CallOptions & { withCounts?: boolean; fresh?: boolean } = {},
  ): Promise<FolderInfo[]> {
    return this.#run(
      'list_folders',
      async (op) => {
        if (options.fresh) this.#folderCache = undefined;
        const folders = await this.#listFolders(op, options.withCounts === true);
        return folders.map((f) => toFolderInfo(f, folders));
      },
      options,
    );
  }

  async folderStatus(path: string, options: CallOptions = {}): Promise<FolderStatus> {
    const folder = validateFolderPath(path);
    return this.#run(
      'folder_status',
      async (op) => {
        const status = await op.client.status(folder, {
          messages: true,
          unseen: true,
          uidNext: true,
          uidValidity: true,
        });
        if (!status) throw op.failure('The IMAP server could not report the folder status.');
        return {
          path: status.path,
          messages: status.messages ?? 0,
          unseen: status.unseen ?? 0,
          uid_next: status.uidNext ?? 0,
          uid_validity: String(status.uidValidity ?? ''),
        };
      },
      options,
      folder,
    );
  }

  /**
   * Path of a special folder: the configured `sentFolder`/`draftsFolder` (must exist, else
   * `failed_precondition`), then the server's SPECIAL-USE attribute, then well-known names
   * (also below `INBOX.`/`INBOX/` and `[Gmail]/`), case-insensitive. Undefined when none found.
   */
  async specialFolder(use: SpecialUse, options: CallOptions = {}): Promise<string | undefined> {
    if (!(use in SPECIAL_FLAG)) return Promise.reject(invalid('Unknown special folder.'));
    return this.#run(
      'special_folder',
      async (op) => {
        const folders = (await this.#listFolders(op, false)).filter(
          (f) => !f.flags.has('\\Noselect') && !f.flags.has('\\NonExistent'),
        );
        const override =
          use === 'sent'
            ? this.config.sentFolder
            : use === 'drafts'
              ? this.config.draftsFolder
              : undefined;
        if (override !== undefined) {
          const hit =
            folders.find((f) => f.path === override) ??
            folders.find((f) => f.path.toLowerCase() === override.toLowerCase());
          if (!hit) {
            throw new EmailError(
              'failed_precondition',
              `The configured ${use === 'sent' ? 'Sent' : 'Drafts'} folder "${override}" does not exist on the IMAP server.`,
              { protocol: 'imap', details: { folder: override } },
            );
          }
          return hit.path;
        }
        const flag = SPECIAL_FLAG[use].toLowerCase();
        const byFlag = folders.find((f) => [...f.flags].some((x) => x.toLowerCase() === flag));
        if (byFlag) return byFlag.path;
        for (const prefix of SPECIAL_PREFIXES) {
          for (const name of SPECIAL_NAMES[use]) {
            const hit = folders.find((f) => f.path.toLowerCase() === prefix + name);
            if (hit) return hit.path;
          }
        }
        return undefined;
      },
      options,
    );
  }

  /** UIDs matching `query`, ascending. Refuses (`too_large`) more than `MAX_SEARCH_RESULTS`. */
  async search(
    path: string,
    query: SearchQuery,
    options: CallOptions = {},
  ): Promise<{ uids: number[]; uid_validity: string }> {
    const folder = validateFolderPath(path);
    const criteria = toImapSearch(query);
    return this.#run(
      'search',
      (op) =>
        this.#inFolder(op, folder, false, async (client, uidValidity) => {
          const found = await client.search(criteria, { uid: true });
          if (!Array.isArray(found)) throw op.failure('The IMAP server refused the search.');
          if (found.length > MAX_SEARCH_RESULTS) {
            throw new EmailError(
              'too_large',
              `The search matches more than ${MAX_SEARCH_RESULTS} messages. Narrow it down with more criteria.`,
              { protocol: 'imap', details: { matches: found.length, limit: MAX_SEARCH_RESULTS } },
            );
          }
          return { uids: [...new Set(found)].sort((a, b) => a - b), uid_validity: uidValidity };
        }),
      options,
      folder,
    );
  }

  /** Envelope, flags, size, dates, references and attachment presence; unknown UIDs are skipped. */
  async fetchSummaries(
    path: string,
    uids: number[],
    options: CallOptions = {},
  ): Promise<{ uid_validity: string; messages: MessageSummary[] }> {
    const folder = validateFolderPath(path);
    const list = normalizeUids(uids);
    return this.#run(
      'fetch_summaries',
      (op) =>
        this.#inFolder(op, folder, false, async (client, uidValidity) => {
          const messages = await client.fetchAll(uidSet(list), SUMMARY_QUERY, { uid: true });
          const wanted = new Set(list);
          return {
            uid_validity: uidValidity,
            messages: messages
              .filter((m) => wanted.has(m.uid))
              .map(toSummary)
              .sort((a, b) => a.uid - b.uid),
          };
        }),
      options,
      folder,
    );
  }

  /**
   * Summary plus the full RFC 822 source. Checks RFC822.SIZE first: above `maxBytes` (default
   * `MAX_MESSAGE_BYTES`) it throws `too_large` without downloading. Unknown UID → `not_found`.
   */
  async fetchSource(
    path: string,
    uid: number,
    options: CallOptions & { maxBytes?: number } = {},
  ): Promise<{ uid_validity: string; summary: MessageSummary; source: Buffer }> {
    const folder = validateFolderPath(path);
    const [id] = normalizeUids([uid]);
    const maxBytes = Math.min(options.maxBytes ?? MAX_MESSAGE_BYTES, MAX_MESSAGE_BYTES);
    return this.#run(
      'fetch_source',
      (op) =>
        this.#inFolder(op, folder, false, async (client, uidValidity) => {
          const meta = await client.fetchOne(String(id), SUMMARY_QUERY, { uid: true });
          if (!meta || meta.uid !== id) {
            throw new EmailError('not_found', `Message ${id} does not exist in ${folder}.`, {
              protocol: 'imap',
              details: { folder, uid: id },
            });
          }
          const size = meta.size ?? 0;
          if (size > maxBytes) {
            throw new EmailError(
              'too_large',
              `Message ${id} is ${size} bytes, more than the limit of ${maxBytes} bytes.`,
              {
                protocol: 'imap',
                details: { size, limit: maxBytes },
              },
            );
          }
          const body = await client.fetchOne(
            String(id),
            { uid: true, source: true },
            { uid: true },
          );
          if (!body || !body.source) {
            throw new EmailError('not_found', `Message ${id} does not exist in ${folder}.`, {
              protocol: 'imap',
              details: { folder, uid: id },
            });
          }
          if (body.source.length > maxBytes) {
            throw new EmailError(
              'too_large',
              `Message ${id} is larger than the limit of ${maxBytes} bytes.`,
              {
                protocol: 'imap',
                details: { size: body.source.length, limit: maxBytes },
              },
            );
          }
          return { uid_validity: uidValidity, summary: toSummary(meta), source: body.source };
        }),
      options,
      folder,
    );
  }

  /** Adds/removes flags. `\Deleted`, `\Recent` and malformed names are refused. */
  async setFlags(
    path: string,
    uids: number[],
    change: FlagChange,
    options: CallOptions = {},
  ): Promise<SetFlagsResult> {
    const folder = validateFolderPath(path);
    const list = normalizeUids(uids);
    const add = normalizeFlags(change?.add);
    const remove = normalizeFlags(change?.remove);
    if (add.length === 0 && remove.length === 0)
      throw invalid('Nothing to change: give flags to add or remove.');
    const overlap = add.filter((f) => remove.includes(f));
    if (overlap.length)
      throw invalid(`A flag cannot be added and removed at once: ${overlap.join(', ')}.`);
    return this.#run(
      'set_flags',
      (op) =>
        this.#inFolder(op, folder, true, async (client) => {
          const existing = await this.#existing(op, client, list);
          const missing = list.filter((u) => !existing.includes(u));
          if (existing.length === 0) return { updated: [], missing };
          const set = uidSet(existing);
          if (
            add.length &&
            !(await client.messageFlagsAdd(set, add, { uid: true, silent: true }))
          ) {
            throw op.failure('The IMAP server refused to set the flags.');
          }
          if (
            remove.length &&
            !(await client.messageFlagsRemove(set, remove, { uid: true, silent: true }))
          ) {
            throw op.failure('The IMAP server refused to clear the flags.');
          }
          return { updated: existing, missing };
        }),
      options,
      folder,
    );
  }

  async #transfer(
    kind: 'move' | 'copy',
    path: string,
    uids: number[],
    destination: string,
    options: CallOptions,
  ): Promise<TransferResult & { count: number }> {
    const folder = validateFolderPath(path);
    const target = validateFolderPath(destination, 'Destination folder');
    const list = normalizeUids(uids);
    if (folder === target) throw invalid('Source and destination folder are the same.');
    return this.#run(
      kind === 'move' ? 'move_messages' : 'copy_messages',
      (op) =>
        this.#inFolder(op, folder, kind === 'move', async (client) => {
          const existing = await this.#existing(op, client, list);
          const missing = list.filter((u) => !existing.includes(u));
          if (existing.length === 0) {
            throw new EmailError('not_found', `None of the messages exist in ${folder}.`, {
              protocol: 'imap',
              details: { folder, missing },
            });
          }
          if (kind === 'move' && !client.capabilities.has('MOVE')) {
            await this.#guardPlainExpunge(op, client, existing);
          }
          const set = uidSet(existing);
          const result =
            kind === 'move'
              ? await client.messageMove(set, target, { uid: true })
              : await client.messageCopy(set, target, { uid: true });
          if (!result) throw op.failure(`The IMAP server refused to ${kind} the messages.`);
          const uidMap = result.uidMap?.size ? Object.fromEntries(result.uidMap) : undefined;
          return { count: existing.length, missing, ...(uidMap ? { uid_map: uidMap } : {}) };
        }),
      options,
      folder,
    );
  }

  /**
   * Moves messages (MOVE, or COPY + delete without it; then the `\Deleted` guard of
   * `deleteMessages` applies). Throws `not_found` when none of the UIDs exist.
   */
  async moveMessages(
    path: string,
    uids: number[],
    destination: string,
    options: CallOptions = {},
  ): Promise<TransferResult & { moved: number }> {
    const { count, ...rest } = await this.#transfer('move', path, uids, destination, options);
    return { moved: count, ...rest };
  }

  async copyMessages(
    path: string,
    uids: number[],
    destination: string,
    options: CallOptions = {},
  ): Promise<TransferResult & { copied: number }> {
    const { count, ...rest } = await this.#transfer('copy', path, uids, destination, options);
    return { copied: count, ...rest };
  }

  /**
   * Permanently removes messages: `\Deleted` + UID EXPUNGE. Without UIDPLUS it refuses
   * (`failed_precondition`) when other messages in the folder are already flagged `\Deleted`.
   * With `uidValidity`, refuses (`conflict`) when the folder selected for the deletion has another
   * UIDVALIDITY: the folder was recreated and the UIDs now name other messages.
   */
  async deleteMessages(
    path: string,
    uids: number[],
    options: CallOptions & { uidValidity?: string } = {},
  ): Promise<{ deleted: number; missing: number[] }> {
    const folder = validateFolderPath(path);
    const list = normalizeUids(uids);
    return this.#run(
      'delete_messages',
      (op) =>
        this.#inFolder(op, folder, true, async (client, uidValidity) => {
          if (options.uidValidity !== undefined && options.uidValidity !== uidValidity) {
            throw new EmailError(
              'conflict',
              `The folder "${folder}" was recreated since the messages were listed; nothing was deleted.`,
              {
                protocol: 'imap',
                details: { folder, expected: options.uidValidity, actual: uidValidity },
              },
            );
          }
          const existing = await this.#existing(op, client, list);
          const missing = list.filter((u) => !existing.includes(u));
          if (existing.length === 0) return { deleted: 0, missing };
          await this.#guardPlainExpunge(op, client, existing);
          if (!(await client.messageDelete(uidSet(existing), { uid: true }))) {
            throw op.failure('The IMAP server refused to delete the messages.');
          }
          return { deleted: existing.length, missing };
        }),
      options,
      folder,
    );
  }

  /** Stores a message; returns the new UID when the server reports APPENDUID (UIDPLUS). */
  async appendMessage(
    path: string,
    raw: Buffer,
    append: { flags?: string[]; date?: Date } = {},
    options: CallOptions = {},
  ): Promise<{ uid?: number; uid_validity?: string }> {
    const folder = validateFolderPath(path);
    if (!Buffer.isBuffer(raw) || raw.length === 0)
      throw invalid('The message must be a non-empty buffer.');
    if (raw.length > MAX_OUTGOING_MESSAGE_BYTES) {
      throw new EmailError(
        'too_large',
        `The message is larger than ${MAX_OUTGOING_MESSAGE_BYTES} bytes.`,
        {
          details: { size: raw.length, limit: MAX_OUTGOING_MESSAGE_BYTES },
        },
      );
    }
    const flags = normalizeFlags(append.flags);
    if (
      append.date !== undefined &&
      (!(append.date instanceof Date) || Number.isNaN(append.date.getTime()))
    ) {
      throw invalid('The date must be a valid Date.');
    }
    return this.#run(
      'append_message',
      async (op) => {
        const result = await op.client.append(folder, raw, flags, append.date);
        if (!result) throw op.failure('The IMAP server refused to store the message.');
        return result.uid !== undefined && result.uidValidity !== undefined
          ? { uid: result.uid, uid_validity: String(result.uidValidity) }
          : {};
      },
      options,
      folder,
    );
  }

  /** Creates a folder; an existing one is a `conflict`. */
  async createFolder(
    path: string,
    options: CallOptions = {},
  ): Promise<{ path: string; created: boolean }> {
    const folder = validateFolderPath(path);
    return this.#run(
      'create_folder',
      async (op) => {
        this.#folderCache = undefined;
        const result = await op.client.mailboxCreate(folder);
        if (!result.created) {
          throw new EmailError('conflict', `The folder ${folder} already exists.`, {
            protocol: 'imap',
            details: { folder: result.path },
          });
        }
        return { path: result.path, created: true };
      },
      options,
      folder,
    );
  }

  /** Deletes a folder with its messages. INBOX is refused. */
  async deleteFolder(path: string, options: CallOptions = {}): Promise<void> {
    const folder = validateFolderPath(path);
    if (folder.toUpperCase() === 'INBOX') {
      return Promise.reject(new EmailError('failed_precondition', 'INBOX cannot be deleted.'));
    }
    return this.#run(
      'delete_folder',
      async (op) => {
        this.#folderCache = undefined;
        if (op.client.mailbox && op.client.mailbox.path === folder) await op.client.mailboxClose();
        await op.client.mailboxDelete(folder);
      },
      options,
      folder,
    );
  }

  // --- SMTP ---------------------------------------------------------------------------------

  #smtpOptions(timeoutMs: number, signal: AbortSignal | undefined): SmtpCallOptions {
    if (!this.config.smtpHost) {
      throw new EmailError(
        'failed_precondition',
        'Sending is not configured for this mailbox (no SMTP server).',
        {
          protocol: 'smtp',
        },
      );
    }
    return {
      endpoint: {
        host: this.config.smtpHost,
        port: this.config.smtpPort,
        security: this.config.smtpSecurity,
      },
      secrets: this.#secrets,
      policy: this.#policy,
      onCertificate: (c) => this.#certs.record('smtp', c),
      timeoutMs,
      connectTimeoutMs: this.#timeouts.connect,
      greetingTimeoutMs: this.#timeouts.greeting,
      ...(signal ? { signal } : {}),
    };
  }

  async #smtp<T>(name: string, options: CallOptions, fn: () => Promise<T>): Promise<T> {
    const log = options.log ?? noopLogger;
    const started = Date.now();
    try {
      const value = await fn();
      log.debug('smtp operation', {
        operation: name,
        protocol: 'smtp',
        outcome: 'ok',
        ms: Date.now() - started,
      });
      return value;
    } catch (err) {
      const mapped = scrubError(classifySmtpError(err, { secrets: this.#secrets }), this.#secrets);
      log.debug('smtp operation', {
        operation: name,
        protocol: 'smtp',
        outcome: mapped.code,
        ms: Date.now() - started,
      });
      throw mapped;
    }
  }

  /** Connect, TLS, EHLO, AUTH, QUIT. Never issues MAIL FROM. */
  async verifySmtp(options: CallOptions = {}): Promise<SmtpVerifyResult> {
    return this.#smtp('verify_smtp', options, () =>
      verifySmtp(this.#smtpOptions(this.#timeouts.operation, options.signal)),
    );
  }

  /**
   * Submits a prebuilt message with an explicit envelope. `from` must be the configured
   * `fromAddress` (bare address); every recipient one bare address. The bytes are sent as given.
   * All recipients or none: any refused RCPT aborts before the data (`recipient_rejected`).
   */
  async sendRaw(
    envelope: SmtpEnvelope,
    raw: Buffer,
    options: CallOptions = {},
  ): Promise<SmtpSendResult> {
    return this.#smtp('send_raw', options, async () => {
      const smtp = this.#smtpOptions(this.#timeouts.send, options.signal);
      if (
        !envelope ||
        typeof envelope.from !== 'string' ||
        envelope.from.toLowerCase() !== this.config.fromAddress.toLowerCase()
      ) {
        throw invalid('The envelope sender must be the configured from address.');
      }
      if (!Array.isArray(envelope.to) || envelope.to.length === 0)
        throw invalid('At least one recipient is required.');
      if (envelope.to.length > MAX_RECIPIENTS)
        throw invalid(`At most ${MAX_RECIPIENTS} recipients are allowed.`);
      const seen = new Set<string>();
      const to: string[] = [];
      for (const rcpt of envelope.to) {
        if (typeof rcpt !== 'string' || rcpt.length > 254 || !ADDRESS_RE.test(rcpt)) {
          throw invalid('Every envelope recipient must be one plain address.');
        }
        const key = rcpt.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          to.push(rcpt);
        }
      }
      if (!Buffer.isBuffer(raw) || raw.length === 0)
        throw invalid('The message must be a non-empty buffer.');
      if (raw.length > MAX_OUTGOING_MESSAGE_BYTES) {
        throw new EmailError(
          'too_large',
          `The message is larger than ${MAX_OUTGOING_MESSAGE_BYTES} bytes.`,
          {
            protocol: 'smtp',
            details: { size: raw.length, limit: MAX_OUTGOING_MESSAGE_BYTES },
          },
        );
      }
      return sendSmtp(smtp, { from: this.config.fromAddress, to }, raw);
    });
  }

  toJSON(): Record<string, unknown> {
    const c = this.config;
    return {
      imapHost: c.imapHost,
      imapPort: c.imapPort,
      imapSecurity: c.imapSecurity,
      smtpHost: c.smtpHost ?? null,
      smtpPort: c.smtpPort,
      smtpSecurity: c.smtpSecurity,
      username: c.username,
      fromAddress: c.fromAddress,
      tls: { mode: this.tls.mode },
    };
  }

  [inspect.custom](): string {
    return `EmailClient ${JSON.stringify(this.toJSON())}`;
  }
}
