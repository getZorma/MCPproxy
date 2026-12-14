import { inspect } from 'node:util';
import { createUpstreamDispatcher, noopLogger, upstreamFetch } from '@zorma/connector-sdk';
import type { Logger, UpstreamDispatcher, UpstreamTls } from '@zorma/connector-sdk';
import type { MailboxEntry, MailboxRight } from './config.ts';
import { fromGraphError, M365Error, toM365Error } from './errors.ts';
import { normalizeAddress } from './ids.ts';
import { TokenSource } from './token.ts';
import type { ClientCredential } from './token.ts';

export const MICROSOFT_ENDPOINTS = {
  authorityUrl: 'https://login.microsoftonline.com',
  graphUrl: 'https://graph.microsoft.com',
} as const;

export interface GraphEndpoints {
  authorityUrl: string;
  graphUrl: string;
}

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** Longest `Retry-After` the client waits for by itself. */
const MAX_RETRY_WAIT_MS = 10_000;
const MAX_RETRIES = 2;

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';
export type QueryValue = string | number | boolean | undefined;

export interface M365MailClientOptions {
  tenantId: string;
  clientId: string;
  credential: ClientCredential;
  mailboxes: readonly MailboxEntry[];
  allowedRecipientDomains: readonly string[];
  maxRecipients: number;
  tls: UpstreamTls;
  endpoints?: GraphEndpoints;
  timeoutMs?: number;
  maxResponseBytes?: number;
  connectTimeoutMs?: number;
  /** For tests: how long to wait for a `Retry-After` of n seconds. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  json?: unknown;
  signal?: AbortSignal;
  /** Ask Graph for message bodies as plain text (`Prefer: outlook.body-content-type="text"`). */
  textBodies?: boolean;
  maxResponseBytes?: number;
  timeoutMs?: number;
  log?: Logger;
}

export interface GraphResponse<T> {
  data: T;
  status: number;
  headers: Record<string, string>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new M365Error('cancelled', 'The request was cancelled.'));
      },
      { once: true },
    );
  });
}

/** OData query string. Keys are literal (`$filter`), values percent-encoded. */
export function buildQuery(query: Record<string, QueryValue> | undefined): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined) continue;
    parts.push(`${key}=${encodeURIComponent(String(value))}`);
  }
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

/** Retry-After in seconds (delta form only; Graph does not send dates). */
function retryAfterSeconds(headers: Record<string, string>): number | undefined {
  const v = Number(headers['retry-after']);
  return Number.isFinite(v) && v >= 0 ? Math.ceil(v) : undefined;
}

/**
 * Microsoft Graph client for the mailboxes of one instance. Every request goes to
 * `/v1.0/users/{configured address}/…` with path segments encoded one by one; the mailbox address
 * in the URL is always the configured value, never what a caller typed.
 */
export class M365MailClient {
  readonly mailboxes: readonly MailboxEntry[];
  readonly allowedRecipientDomains: readonly string[];
  readonly maxRecipients: number;
  readonly tls: UpstreamTls;
  readonly endpoints: GraphEndpoints;
  readonly tokens: TokenSource;
  /** Kind of credential and, for a certificate, its validity (for the connection test). */
  readonly credentialInfo: {
    kind: ClientCredential['kind'];
    validFrom?: string;
    validTo?: string;
    thumbprint?: string;
  };
  readonly #upstream: UpstreamDispatcher;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #tenantId: string;

  constructor(options: M365MailClientOptions) {
    if (options.mailboxes.length === 0) {
      throw new M365Error('invalid_argument', 'At least one mailbox must be configured');
    }
    this.mailboxes = options.mailboxes;
    this.allowedRecipientDomains = options.allowedRecipientDomains;
    this.maxRecipients = options.maxRecipients;
    this.endpoints = options.endpoints ?? MICROSOFT_ENDPOINTS;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#tenantId = options.tenantId;
    this.#upstream = createUpstreamDispatcher(options.tls, {
      connectTimeoutMs: options.connectTimeoutMs,
    });
    this.tls = this.#upstream.tls;
    const cred = options.credential;
    this.credentialInfo =
      cred.kind === 'certificate'
        ? {
            kind: cred.kind,
            validFrom: new Date(cred.certificate.validFrom).toISOString(),
            validTo: new Date(cred.certificate.validTo).toISOString(),
            thumbprint: cred.certificate.fingerprint256.replace(/:/g, '').toLowerCase(),
          }
        : { kind: cred.kind };
    this.tokens = new TokenSource({
      upstream: this.#upstream,
      authorityUrl: this.endpoints.authorityUrl,
      resource: MICROSOFT_ENDPOINTS.graphUrl,
      tenantId: options.tenantId,
      clientId: options.clientId,
      credential: options.credential,
    });
  }

  async close(): Promise<void> {
    await this.#upstream.close();
  }

  /**
   * The configured mailbox for a tool's `mailbox` argument (case-insensitive). Without an
   * argument, the only configured mailbox; with several configured, the argument is required.
   */
  resolveMailbox(input: string | undefined): MailboxEntry {
    if (input === undefined || input.trim() === '') {
      if (this.mailboxes.length === 1) return this.mailboxes[0]!;
      throw new M365Error(
        'invalid_argument',
        `Several mailboxes are configured; pass "mailbox" (one of: ${this.mailboxes.map((m) => m.address).join(', ')}).`,
      );
    }
    const wanted = normalizeAddress(input);
    const hit = wanted ? this.mailboxes.find((m) => m.address === wanted) : undefined;
    if (!hit) {
      throw new M365Error(
        'mailbox_not_allowed',
        `This server does not give access to "${input.slice(0, 120)}". Available mailboxes: ${this.mailboxes.map((m) => m.address).join(', ')}.`,
      );
    }
    return hit;
  }

  /** Throws `mailbox_right_missing` unless the mailbox has `right`. */
  requireRight(mailbox: MailboxEntry, right: MailboxRight): void {
    if (mailbox.rights.has(right)) return;
    const what = {
      modify: 'changing messages, folders or drafts',
      send: 'sending mail',
      delete: 'permanently deleting messages',
    }[right];
    const has = [...mailbox.rights];
    throw new M365Error(
      'mailbox_right_missing',
      `Mailbox ${mailbox.address} does not allow ${what} on this server (its rights: ${has.length > 0 ? `read, ${has.join(', ')}` : 'read only'}).`,
      { details: { mailbox: mailbox.address, right } },
    );
  }

  /** Graph request below `/v1.0/users/{mailbox}`; `segments` are encoded one by one. */
  async mailboxRequest<T = unknown>(
    method: HttpMethod,
    mailbox: MailboxEntry,
    segments: readonly string[],
    options: RequestOptions = {},
  ): Promise<GraphResponse<T>> {
    const path = ['users', mailbox.address, ...segments].map(encodeURIComponent).join('/');
    return this.#request<T>(method, `/v1.0/${path}`, options, mailbox.address);
  }

  async #request<T>(
    method: HttpMethod,
    path: string,
    options: RequestOptions,
    mailbox: string | undefined,
  ): Promise<GraphResponse<T>> {
    const log = options.log ?? noopLogger;
    const url = `${this.endpoints.graphUrl}${path}${buildQuery(options.query)}`;
    const body = options.json === undefined ? undefined : JSON.stringify(options.json);
    const prefer = ['IdType="ImmutableId"'];
    if (options.textBodies) prefer.push('outlook.body-content-type="text"');
    let rejected: string | undefined;
    for (let attempt = 0; ; attempt++) {
      const token = await this.tokens.accessToken({ signal: options.signal, rejected });
      const started = Date.now();
      let res;
      try {
        res = await upstreamFetch(this.#upstream, {
          url,
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            prefer: prefer.join(', '),
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body,
          signal: options.signal,
          timeoutMs: options.timeoutMs ?? this.#timeoutMs,
          maxResponseBytes: options.maxResponseBytes ?? this.#maxResponseBytes,
        });
      } catch (err) {
        throw toM365Error(err);
      }
      log.debug('graph request', { method, status: res.status, ms: Date.now() - started });
      let parsed: unknown;
      try {
        parsed = res.body ? JSON.parse(res.body) : undefined;
      } catch {
        parsed = undefined;
      }
      if (res.status >= 200 && res.status < 300) {
        if (res.body && parsed === undefined) {
          throw new M365Error('upstream_error', 'Microsoft Graph returned an unexpected response');
        }
        return { data: parsed as T, status: res.status, headers: res.headers };
      }
      if (res.status === 401 && rejected === undefined) {
        rejected = token;
        continue;
      }
      const wait = retryAfterSeconds(res.headers);
      if (
        (res.status === 429 || res.status === 503) &&
        attempt < MAX_RETRIES &&
        (wait ?? 1) * 1000 <= MAX_RETRY_WAIT_MS
      ) {
        await this.#sleep((wait ?? 1) * 1000, options.signal);
        continue;
      }
      throw fromGraphError(res.status, parsed, {
        ...(mailbox ? { mailbox } : {}),
        ...(wait !== undefined ? { retryAfterSeconds: wait } : {}),
      });
    }
  }

  toJSON(): Record<string, unknown> {
    return {
      tenantId: this.#tenantId,
      mailboxes: this.mailboxes.map((m) => m.address),
      tls: { mode: this.tls.mode },
    };
  }

  [inspect.custom](): string {
    return `M365MailClient ${JSON.stringify(this.toJSON())}`;
  }
}
