import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import { connect as tlsConnect, TLSSocket } from 'node:tls';
import { Agent, buildConnector } from 'undici';
import type { Dispatcher } from 'undici';
import {
  ADDRESS_NOT_ALLOWED_CODE,
  ADDRESS_NOT_ALLOWED_MESSAGE,
  assertPublicLiteral,
  bareHost,
  effectiveTargets,
  isAddressNotAllowed,
  publicOnlyLookup,
  socketIsPublic,
  type HostResolver,
} from './address-guard.ts';
import type { UpstreamTargets, UpstreamTls } from './types.ts';

/**
 * Generic gateway → upstream HTTP plumbing for connectors: an undici dispatcher that implements
 * the per-instance `tls_mode`, and a fetch wrapper with timeouts, abort support, a response size
 * cap and no redirects. Never touches `NODE_TLS_REJECT_UNAUTHORIZED`.
 */

/** Leaf certificate an upstream presented during the TLS handshake. */
export interface ObservedCertificate {
  /** Lowercase hex SHA-256 of the DER certificate (no colons); the value `pinned` mode expects. */
  fingerprintSha256: string;
  subject: string;
  issuer: string;
  validFrom: string;
  validTo: string;
  /** Subject equals issuer (typical for self-signed certificates). */
  selfIssued: boolean;
}

export type UpstreamErrorKind =
  | 'invalid_url'
  | 'tls_config'
  | 'tls'
  | 'pin_mismatch'
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'redirect'
  | 'too_large';

/** Failure talking to an upstream. Messages never contain headers, bodies sent or secrets. */
export class UpstreamError extends Error {
  readonly kind: UpstreamErrorKind;
  /** Underlying error code, e.g. `SELF_SIGNED_CERT_IN_CHAIN`, `ECONNREFUSED`. */
  readonly code: string | undefined;
  /** Certificate the upstream presented, for TLS failures when it could be read. */
  readonly certificate: ObservedCertificate | undefined;

  constructor(
    kind: UpstreamErrorKind,
    message: string,
    options: { code?: string; certificate?: ObservedCertificate; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'UpstreamError';
    this.kind = kind;
    this.code = options.code;
    this.certificate = options.certificate;
  }
}

export function isUpstreamError(value: unknown): value is UpstreamError {
  return value instanceof UpstreamError;
}

export interface UpstreamUrlOptions {
  /**
   * Also accept plain `http://`. Only for connectors whose upstreams commonly run without TLS
   * (see `ConnectorDefinition.allowPlainHttp`); everything sent, credentials included, then
   * travels unencrypted.
   */
  allowHttp?: boolean;
}

/**
 * Parses an upstream URL and refuses everything but `https:` (plain `http:` only with
 * `allowHttp`) and credentials in the URL.
 */
export function assertUpstreamUrl(input: string | URL, options: UpstreamUrlOptions = {}): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new UpstreamError('invalid_url', 'Upstream URL is not a valid absolute URL');
  }
  if (url.protocol !== 'https:' && !(options.allowHttp === true && url.protocol === 'http:')) {
    throw new UpstreamError(
      'invalid_url',
      options.allowHttp === true
        ? `Upstream URL must use https:// or http:// (got ${url.protocol}//)`
        : `Upstream URL must use https:// (got ${url.protocol}//)`,
    );
  }
  if (url.username || url.password) {
    throw new UpstreamError('invalid_url', 'Upstream URL must not contain credentials');
  }
  return url;
}

/** {@link assertUpstreamUrl} without `allowHttp`: `https://` only. */
export function assertHttpsUrl(input: string | URL): URL {
  return assertUpstreamUrl(input);
}

/** Normalises a SHA-256 fingerprint (`AB:CD:…`, spaces, upper case) to 64 lowercase hex digits. */
export function normalizeFingerprint(input: string): string {
  const hex = input
    .trim()
    .replace(/^sha-?256[:/ ]?/i, '')
    .replace(/[:\s]/g, '')
    .toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new UpstreamError('tls_config', 'SHA-256 fingerprint must be 64 hex digits');
  }
  return hex;
}

/** Formats a lowercase hex fingerprint as `AB:CD:…` for display. */
export function formatFingerprint(hex: string): string {
  return (hex.toUpperCase().match(/.{2}/g) ?? []).join(':');
}

/** Validates and normalises an `UpstreamTls` value. Throws `UpstreamError('tls_config')`. */
export function validateUpstreamTls(tls: UpstreamTls): UpstreamTls {
  // The target policy is not a TLS setting, but it travels with them; never drop a restriction.
  const targets: { targets?: UpstreamTargets } =
    tls.targets === 'public' ? { targets: 'public' } : {};
  switch (tls.mode) {
    case 'system':
    case 'insecure':
      return { mode: tls.mode, ...targets };
    case 'custom_ca': {
      const blocks = tls.caPem?.match(
        /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g,
      );
      if (!blocks?.length) {
        throw new UpstreamError('tls_config', 'custom_ca mode needs at least one PEM certificate');
      }
      for (const block of blocks) {
        try {
          new X509Certificate(block);
        } catch {
          throw new UpstreamError('tls_config', 'custom_ca contains an unparseable certificate');
        }
      }
      return { mode: 'custom_ca', caPem: blocks.join('\n'), ...targets };
    }
    case 'pinned': {
      if (!tls.fingerprintSha256) {
        throw new UpstreamError('tls_config', 'pinned mode needs a SHA-256 fingerprint');
      }
      return {
        mode: 'pinned',
        fingerprintSha256: normalizeFingerprint(tls.fingerprintSha256),
        ...targets,
      };
    }
    default:
      throw new UpstreamError('tls_config', 'Unknown TLS mode');
  }
}

function oneLine(dn: string): string {
  return dn.split('\n').filter(Boolean).join(', ');
}

/** Describes an X.509 certificate for display and pinning. */
export function describeCertificate(cert: X509Certificate): ObservedCertificate {
  return {
    fingerprintSha256: cert.fingerprint256.replace(/:/g, '').toLowerCase(),
    subject: oneLine(cert.subject),
    issuer: oneLine(cert.issuer),
    validFrom: cert.validFromDate.toISOString(),
    validTo: cert.validToDate.toISOString(),
    selfIssued: cert.subject === cert.issuer,
  };
}

const TLS_ERROR_CODE =
  /^(CERT_|UNABLE_TO_|DEPTH_ZERO_SELF_SIGNED|SELF_SIGNED_CERT|ERR_TLS_|ERR_SSL_|HOSTNAME_MISMATCH|INVALID_CA|INVALID_PURPOSE|PATH_LENGTH_EXCEEDED)/;

function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** True for certificate verification and TLS handshake error codes. */
export function isTlsErrorCode(code: string | undefined): boolean {
  return code !== undefined && TLS_ERROR_CODE.test(code);
}

/**
 * OpenSSL codes for a peer that did not answer the TLS handshake with TLS at all, typically a
 * plain HTTP server on the port (`ERR_SSL_WRONG_VERSION_NUMBER`). No certificate setting can fix
 * these; the address or port is wrong, or the server does not offer TLS.
 */
const NOT_TLS_ERROR_CODES = new Set([
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_PACKET_LENGTH_TOO_LONG',
  'ERR_SSL_HTTP_REQUEST',
]);

/** True when the peer does not speak TLS on the port (see {@link NOT_TLS_ERROR_CODES}). */
export function isNotTlsErrorCode(code: string | undefined): boolean {
  return code !== undefined && NOT_TLS_ERROR_CODES.has(code);
}

/** The message of a `tls` `UpstreamError` for `code`. */
function tlsFailureMessage(code: string | undefined): string {
  return isNotTlsErrorCode(code)
    ? `Upstream does not speak TLS on this port (${code}); check the address and port, it may be a plain HTTP server`
    : `TLS verification failed (${code})`;
}

export interface InspectOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Target-address policy. The ambient policy of the call chain (`withUpstreamTargets`) applies
   * as well, and the stricter one wins, so a connector calling this from its connection test
   * needs to pass nothing.
   */
  targets?: UpstreamTargets;
  /** Replaces the system resolver of the guarded lookup; for tests. */
  resolveHost?: HostResolver;
}

export interface InspectedPeer {
  certificate: ObservedCertificate;
  /** Why the system trust store would reject the certificate (for example `SELF_SIGNED_CERT_IN_CHAIN`); undefined if it would be accepted. */
  authorizationError: string | undefined;
}

/**
 * Opens a TLS connection without verification, reads the leaf certificate and closes again.
 * Used to show the issuer and fingerprint when verification fails and to offer pinning.
 */
export function inspectPeerCertificate(
  input: string | URL,
  options: InspectOptions = {},
): Promise<InspectedPeer> {
  const url = assertHttpsUrl(input);
  const host = bareHost(url.hostname);
  const port = Number(url.port || 443);
  const guarded = effectiveTargets(options.targets) === 'public';
  return new Promise((resolve, reject) => {
    if (guarded) {
      try {
        assertPublicLiteral(host);
      } catch {
        reject(addressNotAllowed());
        return;
      }
    }
    const socket = tlsConnect({
      host,
      port,
      servername: isIP(host) ? undefined : host,
      rejectUnauthorized: false,
      ALPNProtocols: ['http/1.1'],
      ...(guarded && { lookup: publicOnlyLookup(options.resolveHost) }),
    });
    const fail = (err: unknown) => {
      cleanup();
      socket.destroy();
      reject(
        isUpstreamError(err)
          ? err
          : isAddressNotAllowed(err)
            ? addressNotAllowed()
            : new UpstreamError('network', 'Could not read the upstream certificate', {
                code: errorCode(err),
                cause: err,
              }),
      );
    };
    const timer = setTimeout(
      () => fail(new UpstreamError('timeout', 'Timed out reading the upstream certificate')),
      options.timeoutMs ?? 10_000,
    );
    const onAbort = () => fail(new UpstreamError('aborted', 'Request was aborted'));
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };
    socket.once('error', fail);
    socket.once('secureConnect', () => {
      if (guarded && !socketIsPublic(socket)) {
        fail(addressNotAllowed());
        return;
      }
      cleanup();
      const cert = socket.getPeerX509Certificate();
      const authError = socket.authorizationError;
      socket.end();
      socket.destroy();
      if (!cert) {
        reject(new UpstreamError('tls', 'Upstream presented no certificate'));
        return;
      }
      resolve({
        certificate: describeCertificate(cert),
        authorizationError:
          authError === null || authError === undefined
            ? undefined
            : typeof authError === 'string'
              ? authError
              : (errorCode(authError) ?? authError.message),
      });
    });
  });
}

export interface UpstreamDispatcherOptions {
  /** TCP + TLS connect timeout (default 10 s). */
  connectTimeoutMs?: number;
  /** Idle keep-alive timeout for pooled connections (default 30 s). */
  keepAliveTimeoutMs?: number;
  /** Maximum connections per origin (default 8). */
  connections?: number;
  /** Replaces the system resolver of the guarded lookup (`targets = 'public'`); for tests. */
  resolveHost?: HostResolver;
}

/** An undici dispatcher bound to one upstream TLS policy. */
export interface UpstreamDispatcher {
  readonly tls: UpstreamTls;
  readonly dispatcher: Dispatcher;
  /** Leaf certificate of the most recent successful handshake, if any. */
  lastPeerCertificate(): ObservedCertificate | undefined;
  close(): Promise<void>;
}

/** The uniform failure for a refused or unresolvable target address. */
function addressNotAllowed(): UpstreamError {
  return new UpstreamError('network', ADDRESS_NOT_ALLOWED_MESSAGE, {
    code: ADDRESS_NOT_ALLOWED_CODE,
  });
}

/**
 * Builds an undici dispatcher for one `UpstreamTls` setting:
 * - `system`: default trust store, hostname checked.
 * - `custom_ca`: only the given PEM CA(s) are trusted, hostname checked.
 * - `pinned`: only a leaf certificate with the given SHA-256 fingerprint is accepted; chain,
 *   hostname and expiry are not checked.
 * - `insecure`: TLS without any verification.
 * The settings apply to this dispatcher only; the process-wide default is never changed.
 *
 * With `targets = 'public'` (in `input`, or ambient through `withUpstreamTargets` when the
 * dispatcher is built) every connection of this dispatcher goes through the target-address guard
 * of `address-guard.ts`; the policy is fixed for the dispatcher's lifetime.
 */
export function createUpstreamDispatcher(
  input: UpstreamTls,
  options: UpstreamDispatcherOptions = {},
): UpstreamDispatcher {
  const guarded = effectiveTargets(input.targets) === 'public';
  const tls = validateUpstreamTls(guarded ? { ...input, targets: 'public' } : input);
  const timeout = options.connectTimeoutMs ?? 10_000;
  const base = buildConnector({
    timeout,
    // The socket connects to the addresses this lookup returns and resolves nothing itself.
    ...(guarded ? { lookup: publicOnlyLookup(options.resolveHost) } : {}),
    ...(tls.mode === 'custom_ca' ? { ca: tls.caPem } : {}),
    ...(tls.mode === 'pinned' || tls.mode === 'insecure' ? { rejectUnauthorized: false } : {}),
    // A resumed session must not skip the pin check.
    ...(tls.mode === 'pinned' ? { maxCachedSessions: 0 } : {}),
  });
  let observed: ObservedCertificate | undefined;

  const connect: buildConnector.connector = (opts, callback) => {
    if (guarded) {
      // An IP literal never reaches the lookup, so it is checked here.
      try {
        assertPublicLiteral(opts.hostname);
      } catch {
        callback(addressNotAllowed(), null);
        return;
      }
    }
    base(opts, (err, socket) => {
      if (err || !socket) {
        if (isAddressNotAllowed(err)) {
          callback(addressNotAllowed(), null);
          return;
        }
        const code = errorCode(err);
        if (!isTlsErrorCode(code)) {
          callback(err ?? new Error('connect failed'), null);
          return;
        }
        if (isNotTlsErrorCode(code)) {
          // No handshake happened, so there is no certificate to read.
          callback(new UpstreamError('tls', tlsFailureMessage(code), { code, cause: err }), null);
          return;
        }
        // Verification failed: read the presented certificate so callers can show it.
        const host = bareHost(opts.hostname);
        const target = `https://${host.includes(':') ? `[${host}]` : host}:${opts.port || 443}/`;
        inspectPeerCertificate(target, {
          timeoutMs: timeout,
          ...(guarded && { targets: 'public' as const }),
          ...(options.resolveHost && { resolveHost: options.resolveHost }),
        })
          .then(
            (peer) => peer.certificate,
            () => undefined,
          )
          .then(
            (certificate) => {
              callback(
                new UpstreamError('tls', tlsFailureMessage(code), {
                  code,
                  certificate,
                  cause: err,
                }),
                null,
              );
            },
            () => undefined,
          );
        return;
      }
      if (guarded && !socketIsPublic(socket)) {
        socket.destroy();
        callback(addressNotAllowed(), null);
        return;
      }
      if (!(socket instanceof TLSSocket)) {
        // A plain `http://` connection (only for connectors that allow it). A pinned certificate
        // or a custom CA promises verification that a connection without TLS cannot deliver.
        if (tls.mode === 'pinned' || tls.mode === 'custom_ca') {
          socket.destroy();
          callback(
            new UpstreamError(
              'tls_config',
              `TLS mode "${tls.mode}" needs an https:// upstream URL`,
              { code: 'TLS_MODE_NEEDS_HTTPS' },
            ),
            null,
          );
          return;
        }
      } else {
        const cert = socket.getPeerX509Certificate();
        const described = cert ? describeCertificate(cert) : undefined;
        if (tls.mode === 'pinned' && described?.fingerprintSha256 !== tls.fingerprintSha256) {
          socket.destroy();
          callback(
            new UpstreamError(
              'pin_mismatch',
              'Upstream certificate does not match the pinned SHA-256 fingerprint',
              { code: 'PIN_MISMATCH', certificate: described },
            ),
            null,
          );
          return;
        }
        // A resumed TLS session may not expose the peer certificate; keep the last one seen.
        if (described) observed = described;
      }
      callback(null, socket);
    });
  };

  const agent = new Agent({
    connect,
    connections: options.connections ?? 8,
    keepAliveTimeout: options.keepAliveTimeoutMs ?? 30_000,
  });
  return {
    tls,
    dispatcher: agent,
    lastPeerCertificate: () => observed,
    close: async () => {
      if (!agent.closed && !agent.destroyed) await agent.close();
    },
  };
}

export interface UpstreamRequest {
  url: string | URL;
  /** Accept a plain `http://` URL (see {@link assertUpstreamUrl}). */
  allowHttp?: boolean;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  /** Request body; binary payloads (e.g. multipart uploads) are sent as given. */
  body?: string | Uint8Array;
  signal?: AbortSignal;
  /** Overall deadline for the request including the body (default 30 s). */
  timeoutMs?: number;
  /** Response body cap in bytes (default 8 MiB). */
  maxResponseBytes?: number;
}

export interface UpstreamResponse {
  status: number;
  statusText: string;
  /** Lower-case header names. */
  headers: Record<string, string>;
  body: string;
}

function findCause<T>(err: unknown, pick: (e: unknown) => T | undefined): T | undefined {
  for (let e: unknown = err, depth = 0; e != null && depth < 8; depth++) {
    const hit = pick(e);
    if (hit !== undefined) return hit;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

function classify(err: unknown, timedOut: boolean, aborted: boolean): UpstreamError {
  if (timedOut) return new UpstreamError('timeout', 'Upstream request timed out');
  if (aborted) return new UpstreamError('aborted', 'Request was aborted');
  const known = findCause(err, (e) => (isUpstreamError(e) ? e : undefined));
  if (known) return known;
  if (findCause(err, (e) => (isAddressNotAllowed(e) ? e : undefined))) return addressNotAllowed();
  const code = findCause(err, errorCode);
  if (isTlsErrorCode(code)) {
    return new UpstreamError('tls', tlsFailureMessage(code), { code });
  }
  if (
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    code === 'ETIMEDOUT'
  ) {
    return new UpstreamError('timeout', 'Upstream request timed out', { code });
  }
  return new UpstreamError('network', `Could not reach the upstream${code ? ` (${code})` : ''}`, {
    code,
  });
}

/**
 * Performs one HTTPS request (plain HTTP with `allowHttp`) through an upstream dispatcher (undici `request`, so no fetch
 * "bad port" list applies). Redirects are never followed (a 3xx is an error), the body is capped at `maxResponseBytes`, and `signal` plus `timeoutMs` abort it.
 */
export async function upstreamFetch(
  upstream: UpstreamDispatcher,
  req: UpstreamRequest,
): Promise<UpstreamResponse> {
  const url = assertUpstreamUrl(req.url, { allowHttp: req.allowHttp === true });
  const cap = req.maxResponseBytes ?? 8 * 1024 * 1024;
  const timeoutSignal = AbortSignal.timeout(req.timeoutMs ?? 30_000);
  const signal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;
  const state = () => ({
    timedOut: timeoutSignal.aborted && !req.signal?.aborted,
    aborted: req.signal?.aborted === true,
  });
  if (req.signal?.aborted) throw new UpstreamError('aborted', 'Request was aborted');

  let res: Dispatcher.ResponseData;
  try {
    res = await upstream.dispatcher.request({
      origin: url.origin,
      path: `${url.pathname}${url.search}`,
      method: req.method,
      headers: req.headers,
      body: req.body,
      signal,
    });
  } catch (err) {
    const s = state();
    throw classify(err, s.timedOut, s.aborted);
  }

  const discard = () => {
    res.body.destroy();
  };
  if (res.statusCode >= 300 && res.statusCode < 400) {
    discard();
    throw new UpstreamError(
      'redirect',
      `Upstream answered with a redirect (${res.statusCode}); redirects are not followed`,
    );
  }
  const declared = Number(res.headers['content-length'] ?? NaN);
  if (Number.isFinite(declared) && declared > cap) {
    discard();
    throw new UpstreamError('too_large', `Upstream response exceeds ${cap} bytes`);
  }

  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += buf.byteLength;
      if (size > cap) {
        discard();
        throw new UpstreamError('too_large', `Upstream response exceeds ${cap} bytes`);
      }
      chunks.push(buf);
    }
  } catch (err) {
    if (isUpstreamError(err)) throw err;
    const s = state();
    throw classify(err, s.timedOut, s.aborted);
  }
  return {
    status: res.statusCode,
    statusText: res.statusText,
    headers: flattenHeaders(res.headers),
    body: Buffer.concat(chunks).toString('utf8'),
  };
}

export interface UpstreamStreamRequest {
  url: string | URL;
  /** Accept a plain `http://` URL (see {@link assertUpstreamUrl}). */
  allowHttp?: boolean;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  /** Request body, sent as given. */
  body?: string | Uint8Array;
  /** Aborts the request, and the response body while it is still streaming. */
  signal?: AbortSignal;
  /** Time until the response headers must have arrived (default 30 s). The body has no deadline. */
  headersTimeoutMs?: number;
}

export interface UpstreamStreamResponse {
  status: number;
  statusText: string;
  /** Lower-case header names. */
  headers: Record<string, string>;
  /**
   * The body as it arrives, pulled from the socket only as fast as the consumer reads (`null` for
   * statuses without a body). Read it to the end or cancel it: cancelling releases the upstream
   * connection. A failure while streaming errors the stream with an `UpstreamError`.
   */
  body: ReadableStream<Uint8Array> | null;
}

function flattenHeaders(raw: Dispatcher.ResponseData['headers']): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  }
  return headers;
}

/**
 * The streaming sibling of {@link upstreamFetch}, for responses that may be long-lived (MCP
 * server-sent event streams) or must not be buffered. Same dispatcher, so the TLS mode and the
 * target-address policy apply unchanged; https only unless `allowHttp`; redirects are never followed (a 3xx is an
 * error). Only the wait for the response headers has a deadline: there is no overall deadline, no
 * idle timeout between body chunks (undici's default would end a quiet event stream) and no size
 * cap. The caller bounds the exchange through `signal`.
 */
export async function upstreamStream(
  upstream: UpstreamDispatcher,
  req: UpstreamStreamRequest,
): Promise<UpstreamStreamResponse> {
  const url = assertUpstreamUrl(req.url, { allowHttp: req.allowHttp === true });
  if (req.signal?.aborted) throw new UpstreamError('aborted', 'Request was aborted');
  const headersTimeoutMs = req.headersTimeoutMs ?? 30_000;
  const headerDeadline = new AbortController();
  const timer = setTimeout(
    () => headerDeadline.abort(new DOMException('upstream headers timeout', 'TimeoutError')),
    headersTimeoutMs,
  );
  const signal = req.signal
    ? AbortSignal.any([req.signal, headerDeadline.signal])
    : headerDeadline.signal;

  let res: Dispatcher.ResponseData;
  try {
    res = await upstream.dispatcher.request({
      origin: url.origin,
      path: `${url.pathname}${url.search}`,
      method: req.method,
      headers: req.headers,
      body: req.body,
      signal,
      // The own timer above is authoritative; undici's must not fire first.
      headersTimeout: headersTimeoutMs + 1_000,
      bodyTimeout: 0,
    });
  } catch (err) {
    throw classify(
      err,
      headerDeadline.signal.aborted && !req.signal?.aborted,
      req.signal?.aborted === true,
    );
  } finally {
    clearTimeout(timer);
  }

  const source = res.body;
  if (res.statusCode >= 300 && res.statusCode < 400) {
    source.destroy();
    throw new UpstreamError(
      'redirect',
      `Upstream answered with a redirect (${res.statusCode}); redirects are not followed`,
    );
  }
  const headers = flattenHeaders(res.headers);
  if (res.statusCode === 204 || res.statusCode === 304) {
    source.destroy();
    return { status: res.statusCode, statusText: res.statusText, headers, body: null };
  }

  const chunks = source[Symbol.asyncIterator]();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = (await chunks.next()) as IteratorResult<Uint8Array>;
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (err) {
          controller.error(classify(err, false, req.signal?.aborted === true));
        }
      },
      cancel() {
        source.destroy();
      },
    },
    // Pull only on demand: a slow consumer leaves the data in the socket (TCP backpressure).
    { highWaterMark: 0 },
  );
  return { status: res.statusCode, statusText: res.statusText, headers, body };
}
