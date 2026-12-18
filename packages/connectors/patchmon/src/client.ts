import { inspect } from 'node:util';
import {
  assertHttpsUrl,
  createUpstreamDispatcher,
  noopLogger,
  upstreamFetch,
  UpstreamError,
} from '@zorma/connector-sdk';
import type {
  Logger,
  ObservedCertificate,
  UpstreamDispatcher,
  UpstreamTls,
} from '@zorma/connector-sdk';
import { fromHttpError, PatchMonError, toPatchMonError } from './errors.ts';
import { isUuid } from './ids.ts';

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** Prefix of the scoped Integration API (Basic auth with an API key of type "API"). */
export const API_PREFIX = '/api/v1/api';
/** PatchMon issues `patchmon_ae_<32 hex>`; a colon would break Basic auth. */
export const TOKEN_KEY_RE = /^[A-Za-z0-9_.-]{8,128}$/;
export const TOKEN_SECRET_RE = /^[\x21-\x7e]{8,256}$/;

/**
 * Normalises a configured base URL to `https://host[:port][/prefix]` without a trailing slash or
 * a trailing `/api`, `/api/v1` or `/api/v1/api`. Plain `http://`, credentials, query strings and
 * fragments are refused.
 */
export function normalizeBaseUrl(input: string): string {
  const url = assertHttpsUrl(input.trim());
  if (url.search || url.hash) {
    throw new UpstreamError('invalid_url', 'Base URL must not contain a query or fragment');
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/api(\/v1(\/api)?)?$/, '');
  return `${url.origin}${path}`;
}

export type HttpMethod = 'GET' | 'DELETE';

/** Per-host sub-resources the connector may read (`/hosts/<id>/<sub>`). */
export const SUBS = [
  'stats',
  'info',
  'network',
  'system',
  'packages',
  'package_reports',
  'agent_queue',
  'notes',
  'integrations',
] as const;
export type Sub = (typeof SUBS)[number];

/**
 * `{}` is the host list, `{ hostId }` one host (only `DELETE`), `{ hostId, sub }` a sub-resource.
 * `hostId: SCOPE_PROBE_ID` is the one non-UUID the connection test may send (see `probe.ts`).
 */
export interface Target {
  hostId?: string;
  sub?: Sub;
}

/**
 * Not a UUID on purpose: PatchMon checks the API key's scope first and then answers 400
 * "Invalid host ID format" before it looks anything up, so a `DELETE` to this id reveals whether
 * the key holds `host:delete` without touching data.
 */
export const SCOPE_PROBE_ID = 'zorma-scope-check';

export interface CallOptions {
  /** Query parameters; `undefined` values are skipped. */
  query?: Record<string, string | number | boolean | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
  log?: Logger;
}

export interface PatchMonClientOptions {
  baseUrl: string;
  tokenKey: string;
  tokenSecret: string;
  tls: UpstreamTls;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  maxResponseBytes?: number;
}

/** Builds the API path of a target; every segment is validated. */
export function buildPath(target: Target): string {
  let path = `${API_PREFIX}/hosts`;
  if (target.hostId !== undefined) {
    if (!isUuid(target.hostId) && target.hostId !== SCOPE_PROBE_ID) {
      throw new TypeError('Invalid path parameter "hostId"');
    }
    path += `/${target.hostId.toLowerCase()}`;
  }
  if (target.sub !== undefined) {
    if (target.hostId === undefined || !SUBS.includes(target.sub)) {
      throw new TypeError('Invalid path parameter "sub"');
    }
    path += `/${target.sub}`;
  }
  return path;
}

/**
 * HTTP client for the Integration API of one PatchMon server. Only the host list, the host
 * sub-resources above and host deletion can be called; host ids are validated. The API secret
 * lives in a private field and is never part of logs, errors, `JSON.stringify` or `util.inspect`
 * output.
 */
export class PatchMonClient {
  readonly baseUrl: string;
  readonly tokenKey: string;
  readonly tls: UpstreamTls;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly #authorization: string;
  readonly #secret: string;
  readonly #upstream: UpstreamDispatcher;

  constructor(options: PatchMonClientOptions) {
    if (!TOKEN_KEY_RE.test(options.tokenKey)) {
      throw new PatchMonError(
        'invalid_argument',
        'The token key must be 8-128 letters, digits, "_", "." or "-"',
      );
    }
    if (!TOKEN_SECRET_RE.test(options.tokenSecret)) {
      throw new PatchMonError(
        'invalid_argument',
        'The token secret must be 8-256 printable characters without spaces',
      );
    }
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.tokenKey = options.tokenKey;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.#secret = options.tokenSecret;
    this.#authorization = `Basic ${Buffer.from(`${options.tokenKey}:${options.tokenSecret}`, 'utf8').toString('base64')}`;
    this.#upstream = createUpstreamDispatcher(options.tls, {
      connectTimeoutMs: options.connectTimeoutMs,
    });
    this.tls = this.#upstream.tls;
  }

  /** Origin used for certificate inspection. */
  get origin(): string {
    return new URL(this.baseUrl).origin;
  }

  /** Leaf certificate of the most recent successful TLS handshake. */
  observedCertificate(): ObservedCertificate | undefined {
    return this.#upstream.lastPeerCertificate();
  }

  async close(): Promise<void> {
    await this.#upstream.close();
  }

  /** `GET` and return the parsed JSON body. */
  get<T = unknown>(target: Target, options: CallOptions = {}): Promise<T> {
    return this.call<T>('GET', target, options);
  }

  async call<T = unknown>(
    method: HttpMethod,
    target: Target,
    options: CallOptions = {},
  ): Promise<T> {
    if (method === 'DELETE' && (target.hostId === undefined || target.sub !== undefined)) {
      throw new TypeError('Invalid path parameter "hostId"');
    }
    const path = buildPath(target);
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value === undefined) continue;
      search.append(key, typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value));
    }
    const query = search.size > 0 ? `?${search.toString()}` : '';
    const log = options.log ?? noopLogger;
    const started = Date.now();
    const what = target.sub ?? (target.hostId ? 'host' : 'hosts');

    try {
      const res = await upstreamFetch(this.#upstream, {
        url: `${this.baseUrl}${path}${query}`,
        method,
        headers: { authorization: this.#authorization, accept: 'application/json' },
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? this.timeoutMs,
        maxResponseBytes: this.maxResponseBytes,
      });
      log.debug('patchmon request', {
        resource: what,
        method,
        status: res.status,
        ms: Date.now() - started,
      });
      let parsed: unknown;
      try {
        parsed = res.body ? JSON.parse(res.body) : undefined;
      } catch {
        parsed = undefined;
      }
      if (res.status < 200 || res.status >= 300) {
        throw this.#scrub(fromHttpError(res.status, res.statusText, parsed));
      }
      if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
        throw new PatchMonError(
          'upstream_error',
          'PatchMon returned an unexpected response. Check that the base URL points at the PatchMon server (the address of its web interface).',
          { status: res.status },
        );
      }
      return parsed as T;
    } catch (err) {
      const mapped = this.#scrub(toPatchMonError(err));
      if (!(err instanceof PatchMonError)) {
        log.debug('patchmon request failed', {
          resource: what,
          method,
          code: mapped.code,
          ms: Date.now() - started,
        });
      }
      throw mapped;
    }
  }

  /** Defensive: never let the secret travel in an error message. */
  #scrub(err: PatchMonError): PatchMonError {
    if (!err.message.includes(this.#secret)) return err;
    return new PatchMonError(err.code, err.message.split(this.#secret).join('***'), {
      retryable: err.retryable,
      status: err.status,
      details: err.details,
      certificate: err.certificate,
    });
  }

  toJSON(): Record<string, unknown> {
    return { baseUrl: this.baseUrl, tokenKey: this.tokenKey, tls: { mode: this.tls.mode } };
  }

  [inspect.custom](): string {
    return `PatchMonClient ${JSON.stringify(this.toJSON())}`;
  }
}
