import { randomBytes } from 'node:crypto';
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
import { fromHttpError, PaperlessError, toPaperlessError } from './errors.ts';
import { isValidId, RESOURCES } from './ids.ts';
import type { Resource } from './ids.ts';

export const DEFAULT_TIMEOUT_MS = 30_000;
export const UPLOAD_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** The REST API version the connector is written against (`Accept: …; version=9`). */
export const API_VERSION = 9;
export const TOKEN_RE = /^[\x21-\x7e]{8,256}$/;

/**
 * Normalises a configured base URL to `https://host[:port][/prefix]` without a trailing slash or
 * a trailing `/api`. Plain `http://`, credentials, query strings and fragments are refused.
 */
export function normalizeBaseUrl(input: string): string {
  const url = assertHttpsUrl(input.trim());
  if (url.search || url.hash) {
    throw new UpstreamError('invalid_url', 'Base URL must not contain a query or fragment');
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/api$/, '');
  return `${url.origin}${path}`;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type QueryValue = string | number | boolean | readonly (string | number)[];

/** Sub-resources and actions the connector may call (`/api/<resource>/[<id>/]<sub>/`). */
export const SUBS = ['notes', 'suggestions', 'post_document', 'bulk_edit'] as const;
export type Sub = (typeof SUBS)[number];

export interface Target {
  resource: Resource;
  id?: number;
  sub?: Sub;
}

export interface MultipartUpload {
  /** Plain form fields; a field name may repeat. */
  fields: readonly (readonly [string, string])[];
  file: { field: string; filename: string; contentType: string; data: Uint8Array };
}

export interface CallOptions {
  /** Query parameters; `undefined` values are skipped, arrays become comma-separated lists. */
  query?: Record<string, QueryValue | undefined>;
  /** JSON request body. */
  json?: unknown;
  /** `multipart/form-data` request body (file upload). */
  multipart?: MultipartUpload;
  signal?: AbortSignal;
  timeoutMs?: number;
  log?: Logger;
}

export interface PaperlessResponse<T> {
  data: T;
  status: number;
  /** Lower-case header names. */
  headers: Record<string, string>;
}

export interface PaperlessClientOptions {
  baseUrl: string;
  apiToken: string;
  tls: UpstreamTls;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  maxResponseBytes?: number;
  /** Delays between consumption task polls after an upload, the last one repeats (default 1, 1, 2 s). */
  taskPollIntervalsMs?: number[];
}

/** Builds the API path of a target; every segment is validated. */
export function buildPath(target: Target): string {
  if (!RESOURCES.includes(target.resource)) {
    throw new TypeError('Invalid path parameter "resource"');
  }
  let path = `/api/${target.resource}/`;
  if (target.id !== undefined) {
    if (!isValidId(target.id)) throw new TypeError('Invalid path parameter "id"');
    path += `${target.id}/`;
  }
  if (target.sub !== undefined) {
    if (!SUBS.includes(target.sub)) throw new TypeError('Invalid path parameter "sub"');
    path += `${target.sub}/`;
  }
  return path;
}

/** Quotes a value for a `Content-Disposition` parameter. */
function quoteParam(value: string): string {
  return `"${value.replace(/[\r\n]/g, ' ').replace(/["\\]/g, '_')}"`;
}

/** Encodes a `multipart/form-data` body. */
export function encodeMultipart(upload: MultipartUpload): { body: Buffer; contentType: string } {
  const boundary = `----zorma${randomBytes(16).toString('hex')}`;
  const parts: Buffer[] = [];
  for (const [name, value] of upload.fields) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name=${quoteParam(name)}\r\n\r\n${value}\r\n`,
        'utf8',
      ),
    );
  }
  const f = upload.file;
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name=${quoteParam(f.field)}; filename=${quoteParam(f.filename)}\r\nContent-Type: ${f.contentType}\r\n\r\n`,
      'utf8',
    ),
    Buffer.from(f.data),
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  );
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

/**
 * HTTP client for one Paperless-ngx instance. Only the resources and actions declared above can
 * be called; ids are validated. The API token lives in a private field and is never part of logs,
 * errors, `JSON.stringify` or `util.inspect` output.
 */
export class PaperlessClient {
  readonly baseUrl: string;
  readonly tls: UpstreamTls;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly taskPollIntervalsMs: readonly number[];
  readonly #authorization: string;
  readonly #secret: string;
  readonly #upstream: UpstreamDispatcher;

  constructor(options: PaperlessClientOptions) {
    if (!TOKEN_RE.test(options.apiToken)) {
      throw new PaperlessError(
        'invalid_argument',
        'API token must be 8-256 printable characters without spaces',
      );
    }
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.taskPollIntervalsMs = options.taskPollIntervalsMs ?? [1000, 1000, 2000];
    this.#secret = options.apiToken;
    this.#authorization = `Token ${options.apiToken}`;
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
    return (await this.callFull<T>(method, target, options)).data;
  }

  /** Like `call`, but also returns status and response headers (`x-version`, `x-api-version`). */
  async callFull<T = unknown>(
    method: HttpMethod,
    target: Target,
    options: CallOptions = {},
  ): Promise<PaperlessResponse<T>> {
    const path = buildPath(target);
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value === undefined) continue;
      search.append(
        key,
        typeof value === 'boolean'
          ? value
            ? 'true'
            : 'false'
          : Array.isArray(value)
            ? value.join(',')
            : String(value),
      );
    }
    const query = search.size > 0 ? `?${search.toString()}` : '';
    const log = options.log ?? noopLogger;
    const started = Date.now();

    let body: string | Uint8Array | undefined;
    let contentType: string | undefined;
    if (options.multipart) {
      const encoded = encodeMultipart(options.multipart);
      body = encoded.body;
      contentType = encoded.contentType;
    } else if (options.json !== undefined) {
      body = JSON.stringify(options.json);
      contentType = 'application/json';
    }

    try {
      const res = await upstreamFetch(this.#upstream, {
        url: `${this.baseUrl}${path}${query}`,
        method,
        headers: {
          authorization: this.#authorization,
          accept: `application/json; version=${API_VERSION}`,
          ...(contentType ? { 'content-type': contentType } : {}),
        },
        body,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? (options.multipart ? UPLOAD_TIMEOUT_MS : this.timeoutMs),
        maxResponseBytes: this.maxResponseBytes,
      });
      log.debug('paperless request', {
        resource: target.resource,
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
      if (res.body && parsed === undefined) {
        throw new PaperlessError('upstream_error', 'Paperless-ngx returned an unexpected response');
      }
      return { data: parsed as T, status: res.status, headers: res.headers };
    } catch (err) {
      const mapped = this.#scrub(toPaperlessError(err));
      if (!(err instanceof PaperlessError)) {
        log.debug('paperless request failed', {
          resource: target.resource,
          method,
          code: mapped.code,
          ms: Date.now() - started,
        });
      }
      throw mapped;
    }
  }

  /** Defensive: never let the token travel in an error message. */
  #scrub(err: PaperlessError): PaperlessError {
    if (!err.message.includes(this.#secret)) return err;
    return new PaperlessError(err.code, err.message.split(this.#secret).join('***'), {
      retryable: err.retryable,
      status: err.status,
      details: err.details,
      certificate: err.certificate,
    });
  }

  toJSON(): Record<string, unknown> {
    return { baseUrl: this.baseUrl, tls: { mode: this.tls.mode } };
  }

  [inspect.custom](): string {
    return `PaperlessClient ${JSON.stringify(this.toJSON())}`;
  }
}
