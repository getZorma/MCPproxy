import {
  assertUpstreamUrl,
  createUpstreamDispatcher,
  passthroughRequestHeaders,
  UpstreamAuthorizationRequiredError,
  upstreamStream,
} from '@zorma/connector-sdk';
import type {
  HostResolver,
  ObservedCertificate,
  PassthroughClient,
  PassthroughRequest,
  PassthroughResponse,
  UpstreamAccessTokenSource,
  UpstreamDispatcher,
  UpstreamTls,
} from '@zorma/connector-sdk';
import { CREDENTIAL_RE, HEADER_SCHEME_RE, isAllowedHeaderName } from './schema.ts';

/**
 * Connections one client keeps open to its server at most. Every open exchange (an event stream
 * for its whole life, a request until its answer is read) holds one, so the gateway's cap on open
 * exchanges per instance (`passthroughMaxStreamsPerInstance`) must stay below this number.
 */
export const REMOTE_MCP_MAX_CONNECTIONS = 256;

/** How the client authenticates at the remote MCP server. */
export type RemoteMcpAuth =
  | {
      mode: 'token';
      /** Header that carries the token, e.g. `Authorization` or `X-API-Key`. */
      headerName: string;
      /** Written before the token with one space; empty sends the token alone. */
      headerScheme: string;
      token: string;
    }
  | {
      mode: 'oauth';
      /**
       * Gateway-managed access tokens (sent as `Authorization: Bearer`). Absent for a client built
       * before the instance exists (connection test of the form); such a client can only check
       * reachability.
       */
      accessTokens?: UpstreamAccessTokenSource;
    };

export interface RemoteMcpClientOptions {
  /** The MCP endpoint (full URL including the path). */
  endpoint: string;
  tls: UpstreamTls;
  auth: RemoteMcpAuth;
  /**
   * Concurrent connections to the upstream (default {@link REMOTE_MCP_MAX_CONNECTIONS}). Every
   * open event stream holds one for its whole life, so the pool must be larger than the exchanges
   * the gateway lets callers open per instance.
   */
  connections?: number;
  /** Replaces the system resolver of the target-address guard; for tests. */
  resolveHost?: HostResolver;
}

/** Headers a caller can never supply, whatever the gateway's allow-list says. */
const NEVER_FORWARDED = ['authorization', 'proxy-authorization', 'cookie', 'host'];

/** Options of {@link RemoteMcpClient.forward} beyond the passthrough contract. */
export interface ForwardOptions {
  /**
   * Send no credential at all. Only for the reachability check of an OAuth server that has not
   * been authorized yet.
   */
  anonymous?: boolean;
}

/**
 * Client of one remote MCP server (Streamable HTTP). It forwards MCP HTTP requests unchanged and
 * adds the instance's credential: a static token in the configured header, or a gateway-managed
 * OAuth access token, renewed once when the server answers `401`.
 */
export class RemoteMcpClient implements PassthroughClient {
  readonly endpoint: URL;
  readonly tls: UpstreamTls;
  readonly authMode: RemoteMcpAuth['mode'];
  readonly #auth: RemoteMcpAuth;
  readonly #credentialHeader: string;
  readonly #upstream: UpstreamDispatcher;

  constructor(options: RemoteMcpClientOptions) {
    this.endpoint = assertUpstreamUrl(options.endpoint, { allowHttp: true });
    const auth = options.auth;
    // OAuth tokens and the sign-in flow need TLS (OAuth 2.1); the form refuses this already.
    if (auth.mode === 'oauth' && this.endpoint.protocol !== 'https:') {
      throw new Error('OAuth needs an https:// endpoint');
    }
    if (auth.mode === 'token') {
      // Messages name the field only; the values are secrets or would end up in a header line.
      if (!isAllowedHeaderName(auth.headerName)) throw new Error('Invalid credential header name');
      if (!HEADER_SCHEME_RE.test(auth.headerScheme)) throw new Error('Invalid credential scheme');
      if (auth.token === '' || !CREDENTIAL_RE.test(auth.token)) {
        throw new Error('Invalid or missing token');
      }
    }
    this.#auth = auth;
    this.authMode = auth.mode;
    this.#credentialHeader =
      auth.mode === 'token' ? auth.headerName.toLowerCase() : 'authorization';
    this.#upstream = createUpstreamDispatcher(options.tls, {
      connections: options.connections ?? REMOTE_MCP_MAX_CONNECTIONS,
      ...(options.resolveHost && { resolveHost: options.resolveHost }),
    });
    this.tls = this.#upstream.tls;
  }

  /** True when the client can authenticate (a token, or an access-token source). */
  get canAuthenticate(): boolean {
    return this.#auth.mode === 'token' || this.#auth.accessTokens !== undefined;
  }

  /** `https://host:port` (or `http://…`) of the endpoint. */
  get origin(): string {
    return this.endpoint.origin;
  }

  /** True when the endpoint is plain `http://`: requests and the credential travel unencrypted. */
  get plainHttp(): boolean {
    return this.endpoint.protocol === 'http:';
  }

  observedCertificate(): ObservedCertificate | undefined {
    return this.#upstream.lastPeerCertificate();
  }

  async forward(
    request: PassthroughRequest,
    options: ForwardOptions = {},
  ): Promise<PassthroughResponse> {
    // The gateway filtered already; filter again so this client is safe on its own.
    const headers = passthroughRequestHeaders(request.headers);
    for (const name of [...NEVER_FORWARDED, this.#credentialHeader]) delete headers[name];
    // Compressed bodies would have to be decoded or passed on with their encoding; neither is
    // wanted for a pass-through stream.
    headers['accept-encoding'] = 'identity';

    const send = async (credential: string | undefined): Promise<PassthroughResponse> => {
      const res = await upstreamStream(this.#upstream, {
        url: this.endpoint,
        allowHttp: true,
        method: request.method,
        headers:
          credential === undefined ? headers : { ...headers, [this.#credentialHeader]: credential },
        ...(request.body !== undefined && { body: request.body }),
        signal: request.signal,
        ...(request.headersTimeoutMs !== undefined && {
          headersTimeoutMs: request.headersTimeoutMs,
        }),
      });
      return { status: res.status, headers: res.headers, body: res.body };
    };

    if (options.anonymous) return send(undefined);
    const auth = this.#auth;
    if (auth.mode === 'token') {
      return send(auth.headerScheme === '' ? auth.token : `${auth.headerScheme} ${auth.token}`);
    }
    if (!auth.accessTokens) throw new UpstreamAuthorizationRequiredError('not_authorized');
    const token = await auth.accessTokens.accessToken({ signal: request.signal });
    const first = await send(bearer(token));
    if (first.status !== 401) return first;
    // The token may have expired or been revoked early: renew once and retry once. The body is
    // a buffered Uint8Array, so it can be sent again.
    await first.body?.cancel().catch(() => {});
    const renewed = await auth.accessTokens.accessToken({
      signal: request.signal,
      rejected: token,
    });
    return send(bearer(renewed));
  }

  async close(): Promise<void> {
    await this.#upstream.close();
  }
}

function bearer(token: string): string {
  if (token === '' || !CREDENTIAL_RE.test(token)) {
    throw new Error('The access token source returned an unusable token');
  }
  return `Bearer ${token}`;
}
