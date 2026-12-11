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
import { API, endpointParams } from './api.ts';
import type { EndpointId, GuestType } from './api.ts';
import { fromHttpError, PveError, toPveError } from './errors.ts';
import { buildPath, TOKEN_ID_RE } from './ids.ts';

export const DEFAULT_PORT = 8006;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/**
 * Normalises a configured base URL to `https://host:port[/prefix]/api2/json`. Without an explicit
 * port, 8006 is used (also for `https://host` — write `:443` to use a reverse proxy on 443).
 * Plain `http://`, credentials, query strings and fragments are refused.
 */
export function normalizeBaseUrl(input: string): string {
  const raw = input.trim();
  const url = assertHttpsUrl(raw);
  if (url.search || url.hash) {
    throw new UpstreamError('invalid_url', 'Base URL must not contain a query or fragment');
  }
  const explicit = /^https:\/\/(?:\[[^\]]+\]|[^/:?#]+):(\d+)/i.exec(raw);
  const port = explicit ? Number(explicit[1]) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new UpstreamError('invalid_url', 'Base URL has an invalid port');
  }
  let path = url.pathname.replace(/\/+$/, '');
  if (!path.endsWith('/api2/json')) path += '/api2/json';
  return `https://${url.hostname}:${port}${path}`;
}

export type ParamValue = string | number | boolean;

export interface CallOptions {
  /** Values for the path placeholders (`node`, `vmid`, `storage`, `snapname`, `upid`). */
  path?: Record<string, unknown>;
  /** Query (GET/DELETE) or form body (POST/PUT) parameters; `undefined` values are skipped. */
  params?: Record<string, ParamValue | undefined>;
  /** Guest type for `{type}` endpoints. */
  type?: GuestType;
  signal?: AbortSignal;
  timeoutMs?: number;
  log?: Logger;
}

/** Full PVE JSON envelope (`data` plus attributes such as `total`). */
export interface PveEnvelope<T> {
  data: T;
  total?: number;
  [key: string]: unknown;
}

export interface ProxmoxClientOptions {
  baseUrl: string;
  tokenId: string;
  tokenSecret: string;
  tls: UpstreamTls;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  maxResponseBytes?: number;
  /** Delays between task status polls, the last one repeats (default 0.5, 1, 1.5, 2 s). */
  taskPollIntervalsMs?: number[];
}

/**
 * HTTP client for one Proxmox VE instance. Only endpoints and parameters declared in `API` can be
 * called; path values are validated. The token secret lives in a private field and is never part
 * of logs, errors, `JSON.stringify` or `util.inspect` output.
 */
export class ProxmoxClient {
  readonly baseUrl: string;
  readonly tokenId: string;
  readonly tls: UpstreamTls;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly taskPollIntervalsMs: readonly number[];
  readonly #authorization: string;
  readonly #secret: string;
  readonly #upstream: UpstreamDispatcher;

  constructor(options: ProxmoxClientOptions) {
    if (!TOKEN_ID_RE.test(options.tokenId)) {
      throw new PveError('invalid_argument', 'API token id must look like user@realm!tokenname');
    }
    if (!/^[\x21-\x7e]+$/.test(options.tokenSecret)) {
      throw new PveError('invalid_argument', 'API token secret contains invalid characters');
    }
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.tokenId = options.tokenId;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.taskPollIntervalsMs = options.taskPollIntervalsMs ?? [500, 1000, 1500, 2000];
    this.#secret = options.tokenSecret;
    this.#authorization = `PVEAPIToken=${options.tokenId}=${options.tokenSecret}`;
    this.#upstream = createUpstreamDispatcher(options.tls, {
      connectTimeoutMs: options.connectTimeoutMs,
    });
    this.tls = this.#upstream.tls;
  }

  /** Origin used for certificate inspection. */
  get origin(): string {
    return new URL(this.baseUrl).origin;
  }

  /** PVE user (`user@realm`) the token belongs to. */
  get tokenUser(): string {
    return this.tokenId.slice(0, this.tokenId.lastIndexOf('!'));
  }

  /** Leaf certificate of the most recent successful TLS handshake. */
  observedCertificate(): ObservedCertificate | undefined {
    return this.#upstream.lastPeerCertificate();
  }

  async close(): Promise<void> {
    await this.#upstream.close();
  }

  /** Calls an endpoint and returns its `data`. */
  async call<T = unknown>(id: EndpointId, options: CallOptions = {}): Promise<T> {
    return (await this.callEnvelope<T>(id, options)).data;
  }

  /** Calls an endpoint and returns the whole JSON envelope. */
  async callEnvelope<T = unknown>(
    id: EndpointId,
    options: CallOptions = {},
  ): Promise<PveEnvelope<T>> {
    const ep = API[id];
    const types = 'types' in ep ? ep.types : undefined;
    if (types && (!options.type || !types.includes(options.type))) {
      throw new PveError(
        'invalid_argument',
        options.type
          ? `This operation is not available for ${options.type === 'lxc' ? 'LXC containers' : 'QEMU VMs'}.`
          : 'Guest type required',
      );
    }
    const allowed = endpointParams(ep, options.type);
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(options.params ?? {})) {
      if (value === undefined) continue;
      if (!allowed.includes(key)) throw new Error(`Parameter "${key}" is not declared for ${id}`);
      search.append(key, typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
    }
    const path = buildPath(ep.path, { ...options.path, type: options.type });
    const hasBody = ep.method === 'POST' || ep.method === 'PUT';
    const query = !hasBody && search.size > 0 ? `?${search.toString()}` : '';
    const log = options.log ?? noopLogger;
    const started = Date.now();

    try {
      const res = await upstreamFetch(this.#upstream, {
        url: `${this.baseUrl}${path}${query}`,
        method: ep.method,
        headers: {
          authorization: this.#authorization,
          accept: 'application/json',
          ...(hasBody ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        },
        body: hasBody ? search.toString() : undefined,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? this.timeoutMs,
        maxResponseBytes: this.maxResponseBytes,
      });
      log.debug('pve request', {
        endpoint: id,
        method: ep.method,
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
      if (!parsed || typeof parsed !== 'object' || !('data' in parsed)) {
        throw new PveError('upstream_error', 'Proxmox VE returned an unexpected response');
      }
      return parsed as PveEnvelope<T>;
    } catch (err) {
      const mapped = this.#scrub(toPveError(err));
      if (!(err instanceof PveError)) {
        log.debug('pve request failed', {
          endpoint: id,
          method: ep.method,
          code: mapped.code,
          ms: Date.now() - started,
        });
      }
      throw mapped;
    }
  }

  /** Defensive: never let the secret travel in an error message. */
  #scrub(err: PveError): PveError {
    if (!err.message.includes(this.#secret)) return err;
    return new PveError(err.code, err.message.split(this.#secret).join('***'), {
      retryable: err.retryable,
      status: err.status,
      details: err.details,
      certificate: err.certificate,
    });
  }

  toJSON(): Record<string, unknown> {
    return { baseUrl: this.baseUrl, tokenId: this.tokenId, tls: { mode: this.tls.mode } };
  }

  [inspect.custom](): string {
    return `ProxmoxClient ${JSON.stringify(this.toJSON())}`;
  }
}
