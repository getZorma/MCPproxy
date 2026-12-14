import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { UpstreamTls } from '@zorma/connector-sdk';
import { createTestCertificates, type TestCertificates } from '@zorma/connector-sdk/testing';

/**
 * In-process fake of a remote MCP server that is an OAuth 2.1 protected resource, together with
 * its authorization server, over HTTPS (test certificates, `custom_ca` trust). For protocol and
 * service tests, and for integration tests that reuse it. It implements what the MCP
 * authorization specification needs and checks what a careful server checks: PKCE S256, exact
 * redirect URI, the resource indicator, client authentication per method, single-use codes,
 * refresh token rotation. Discovery variants and failures are switched through {@link
 * FakeOAuthOptions} and the mutable {@link FakeOAuthServer.behaviour}. Never use outside tests.
 */

export type FakeAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';

export interface FakeClient {
  clientId: string;
  clientSecret?: string;
  authMethod: FakeAuthMethod;
  redirectUris?: string[];
}

export interface FakeOAuthOptions {
  /** Path of the MCP endpoint (default `/mcp`). */
  mcpPath?: string;
  /** Path of the issuer below the origin (default ``: the issuer is the origin). */
  issuerPath?: string;
  /**
   * Where the protected resource metadata is found: announced in the `401` challenge
   * (`challenge`, default), only at the path-inserted well-known URL (`insert`), only at the root
   * well-known URL (`root`), or nowhere (`none`, an older server).
   */
  resourceMetadata?: 'challenge' | 'insert' | 'root' | 'none';
  /**
   * Which authorization server metadata document exists: RFC 8414 (`oauth`, default), OpenID
   * Connect discovery with path insertion (`oidc-insert`) or path appending (`oidc-append`).
   */
  asMetadata?: 'oauth' | 'oidc-insert' | 'oidc-append';
  /** `scope` of the `401` challenge (omitted when undefined). */
  challengeScope?: string;
  /** `scopes_supported` of the protected resource metadata. */
  resourceScopes?: string[];
  /** Fields merged into (or, with `undefined`, removed from) the authorization server metadata. */
  metadataOverrides?: Record<string, unknown>;
  /** Fields merged into the protected resource metadata. */
  resourceOverrides?: Record<string, unknown>;
  /** Pre-registered clients. */
  clients?: FakeClient[];
  /** Offer dynamic client registration (default true). */
  registration?: boolean;
  /** Method dynamic registration grants; default: what the client asked for. */
  registrationAuthMethod?: FakeAuthMethod;
  /** Access token lifetime in seconds; `null` omits `expires_in` (default 3600). */
  expiresIn?: number | null;
  /** Issue refresh tokens (default true). */
  refreshTokens?: boolean;
  /** Rotate the refresh token on every refresh (default true). */
  rotateRefreshTokens?: boolean;
  /** Announce RFC 9207 `iss` and add it to authorization responses (default false). */
  issParameter?: boolean;
  certificates?: TestCertificates;
}

/** Mutable switches for error injection between requests. */
export interface FakeOAuthBehaviour {
  /** Answer the next token request(s) of this grant with an OAuth error or an HTTP status. */
  refreshFailure: { error?: string; status?: number } | null;
  codeFailure: { error?: string; status?: number } | null;
  /** Delay before answering token requests, in milliseconds. */
  tokenDelayMs: number;
  /** `token_type` of issued tokens (default `Bearer`). */
  tokenType: string;
}

export interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  resource: string | null;
  scope: string | null;
  used: boolean;
}

interface Grant {
  clientId: string;
  resource: string | null;
  scope: string | null;
}

export class FakeOAuthServer {
  readonly options: Required<
    Pick<
      FakeOAuthOptions,
      'mcpPath' | 'issuerPath' | 'resourceMetadata' | 'asMetadata' | 'registration'
    >
  > &
    FakeOAuthOptions;
  readonly behaviour: FakeOAuthBehaviour = {
    refreshFailure: null,
    codeFailure: null,
    tokenDelayMs: 0,
    tokenType: 'Bearer',
  };
  readonly requests: RecordedRequest[] = [];
  readonly clients = new Map<string, FakeClient>();
  /** Bodies of dynamic registration requests. */
  readonly registrations: Record<string, unknown>[] = [];
  readonly revoked: string[] = [];
  /** Number of successful refresh grants. */
  refreshCount = 0;
  /** Access tokens the MCP endpoint saw, in order. */
  readonly mcpTokens: string[] = [];

  readonly #certs: TestCertificates;
  readonly #codes = new Map<string, PendingCode>();
  readonly #access = new Map<string, Grant>();
  readonly #refresh = new Map<string, Grant>();
  #server: Server | undefined;
  #origin = '';

  constructor(options: FakeOAuthOptions = {}) {
    this.options = {
      mcpPath: '/mcp',
      issuerPath: '',
      resourceMetadata: 'challenge',
      asMetadata: 'oauth',
      registration: true,
      ...options,
    };
    for (const client of options.clients ?? []) this.clients.set(client.clientId, client);
    this.#certs =
      options.certificates ?? createTestCertificates({ hosts: ['127.0.0.1', 'localhost'] });
  }

  async start(): Promise<this> {
    this.#server = createServer(
      { cert: this.#certs.leaf.certPem, key: this.#certs.leaf.keyPem },
      (req, res) => {
        void this.#handle(req, res);
      },
    );
    await new Promise<void>((resolve) => this.#server!.listen(0, '127.0.0.1', resolve));
    this.#origin = `https://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  get origin(): string {
    return this.#origin;
  }

  /** The MCP endpoint, i.e. the instance's `baseUrl`. */
  get mcpUrl(): string {
    return `${this.#origin}${this.options.mcpPath}`;
  }

  get issuer(): string {
    return `${this.#origin}${this.options.issuerPath}`;
  }

  /** `custom_ca` trust for the test certificate. */
  tls(): UpstreamTls {
    return { mode: 'custom_ca', caPem: this.#certs.ca.certPem };
  }

  get caPem(): string {
    return this.#certs.ca.certPem;
  }

  /** True while `token` is a live access token. */
  isAccessToken(token: string): boolean {
    return this.#access.has(token);
  }

  /** Invalidates all access tokens (the upstream then answers 401), keeping refresh tokens. */
  expireAccessTokens(): void {
    this.#access.clear();
  }

  /** Invalidates every refresh token (a refresh then gets `invalid_grant`). */
  revokeRefreshTokens(): void {
    this.#refresh.clear();
  }

  /** Requests to `path` (exact) so far. */
  count(path: string, method?: string): number {
    return this.requests.filter((r) => r.path === path && (!method || r.method === method)).length;
  }

  get tokenPath(): string {
    return `${this.options.issuerPath}/token`;
  }

  /**
   * Plays the browser and the user at the authorization endpoint: validates the authorization
   * request like a server would and returns the parameters of the redirect back (`code`, `state`
   * and, if announced, `iss`). Throws on a request the server would refuse.
   */
  approve(authorizationUrl: string): {
    code: string;
    state: string;
    iss?: string;
    redirectUri: string;
  } {
    const url = new URL(authorizationUrl);
    const expected = new URL(this.metadata().authorization_endpoint as string);
    if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
      throw new Error('authorization request sent to the wrong endpoint');
    }
    const p = url.searchParams;
    const client = this.clients.get(p.get('client_id') ?? '');
    if (!client) throw new Error('unknown client');
    const redirectUri = p.get('redirect_uri') ?? '';
    if (client.redirectUris && !client.redirectUris.includes(redirectUri)) {
      throw new Error('redirect URI not registered');
    }
    if (p.get('response_type') !== 'code') throw new Error('response_type must be code');
    if (p.get('code_challenge_method') !== 'S256') throw new Error('S256 required');
    const challenge = p.get('code_challenge') ?? '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw new Error('bad code_challenge');
    const state = p.get('state') ?? '';
    if (state.length < 43) throw new Error('state too short');
    const code = randomBytes(16).toString('base64url');
    this.#codes.set(code, {
      clientId: client.clientId,
      redirectUri,
      challenge,
      resource: p.get('resource'),
      scope: p.get('scope'),
      used: false,
    });
    return {
      code,
      state,
      redirectUri,
      ...(this.options.issParameter && { iss: this.issuer }),
    };
  }

  /** The authorization server metadata document as served. */
  metadata(): Record<string, unknown> {
    const issuer = this.issuer;
    const base: Record<string, unknown> = {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      revocation_endpoint: `${issuer}/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
      scopes_supported: ['mcp:read', 'mcp:write'],
      ...(this.options.registration && { registration_endpoint: `${issuer}/register` }),
      ...(this.options.issParameter && { authorization_response_iss_parameter_supported: true }),
    };
    for (const [key, value] of Object.entries(this.options.metadataOverrides ?? {})) {
      if (value === undefined) delete base[key];
      else base[key] = value;
    }
    return base;
  }

  #resourceMetadataPath(): string {
    return this.options.resourceMetadata === 'root'
      ? '/.well-known/oauth-protected-resource'
      : `/.well-known/oauth-protected-resource${this.options.mcpPath}`;
  }

  #resourceMetadata(): Record<string, unknown> {
    return {
      resource: this.mcpUrl,
      authorization_servers: [this.issuer],
      ...(this.options.resourceScopes && { scopes_supported: this.options.resourceScopes }),
      ...this.options.resourceOverrides,
    };
  }

  #asMetadataPath(): string {
    const path = this.options.issuerPath;
    switch (this.options.asMetadata) {
      case 'oauth':
        return `/.well-known/oauth-authorization-server${path}`;
      case 'oidc-insert':
        return `/.well-known/openid-configuration${path}`;
      case 'oidc-append':
        return `${path}/.well-known/openid-configuration`;
    }
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', this.#origin);
    this.requests.push({
      method: req.method ?? '',
      path: url.pathname,
      headers: req.headers,
      body,
    });
    const issuerPath = this.options.issuerPath;
    const json = (status: number, value: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(value));
    };

    if (url.pathname === this.options.mcpPath) {
      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      if (token && this.#access.has(token)) {
        this.mcpTokens.push(token);
        json(200, { jsonrpc: '2.0', id: 1, result: {} });
        return;
      }
      const params = [
        ...(this.options.resourceMetadata === 'challenge'
          ? [`resource_metadata="${this.#origin}${this.#resourceMetadataPath()}"`]
          : []),
        ...(this.options.challengeScope ? [`scope="${this.options.challengeScope}"`] : []),
      ];
      json(
        401,
        { error: 'unauthorized' },
        {
          'www-authenticate': params.length > 0 ? `Bearer ${params.join(', ')}` : 'Bearer',
        },
      );
      return;
    }
    if (
      req.method === 'GET' &&
      this.options.resourceMetadata !== 'none' &&
      url.pathname === this.#resourceMetadataPath()
    ) {
      json(200, this.#resourceMetadata());
      return;
    }
    if (req.method === 'GET' && url.pathname === this.#asMetadataPath()) {
      json(200, this.metadata());
      return;
    }
    if (
      req.method === 'POST' &&
      url.pathname === `${issuerPath}/register` &&
      this.options.registration
    ) {
      this.#register(body, json);
      return;
    }
    if (req.method === 'POST' && url.pathname === `${issuerPath}/token`) {
      if (this.behaviour.tokenDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.behaviour.tokenDelayMs));
      }
      this.#token(req, body, json);
      return;
    }
    if (req.method === 'POST' && url.pathname === `${issuerPath}/revoke`) {
      const form = new URLSearchParams(body);
      const token = form.get('token') ?? '';
      this.revoked.push(token);
      this.#refresh.delete(token);
      this.#access.delete(token);
      res.writeHead(200);
      res.end();
      return;
    }
    json(404, { error: 'not_found' });
  }

  #register(body: string, json: (status: number, value: unknown) => void): void {
    let doc: Record<string, unknown>;
    try {
      doc = JSON.parse(body) as Record<string, unknown>;
    } catch {
      json(400, { error: 'invalid_client_metadata' });
      return;
    }
    this.registrations.push(doc);
    const redirectUris = doc.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
      json(400, { error: 'invalid_redirect_uri' });
      return;
    }
    const method = (this.options.registrationAuthMethod ??
      doc.token_endpoint_auth_method ??
      'client_secret_basic') as FakeAuthMethod;
    const client: FakeClient = {
      clientId: `dyn-${randomBytes(8).toString('hex')}`,
      authMethod: method,
      redirectUris: redirectUris as string[],
      ...(method !== 'none' && { clientSecret: randomBytes(16).toString('hex') }),
    };
    this.clients.set(client.clientId, client);
    json(201, {
      client_id: client.clientId,
      ...(client.clientSecret && { client_secret: client.clientSecret }),
      token_endpoint_auth_method: method,
      redirect_uris: client.redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
    });
  }

  /** Client authentication exactly as the client's registered method requires. */
  #authenticate(req: IncomingMessage, form: URLSearchParams): FakeClient | null {
    const header = req.headers.authorization;
    let id: string | null;
    let secret: string | null = null;
    let method: FakeAuthMethod = 'none';
    if (header?.startsWith('Basic ')) {
      const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      const decode = (v: string) => decodeURIComponent(v.replace(/\+/g, ' '));
      id = decode(decoded.slice(0, colon));
      secret = decode(decoded.slice(colon + 1));
      method = 'client_secret_basic';
    } else if (form.has('client_secret')) {
      id = form.get('client_id');
      secret = form.get('client_secret');
      method = 'client_secret_post';
    } else {
      id = form.get('client_id');
    }
    const client = id ? this.clients.get(id) : undefined;
    if (!client || client.authMethod !== method) return null;
    if (method !== 'none' && client.clientSecret !== secret) return null;
    return client;
  }

  #issue(grant: Grant, refreshToken?: string): Record<string, unknown> {
    const access = `at-${randomBytes(12).toString('hex')}`;
    this.#access.set(access, grant);
    let refresh = refreshToken;
    if (this.options.refreshTokens !== false && !refresh) {
      refresh = `rt-${randomBytes(12).toString('hex')}`;
    }
    if (refresh) this.#refresh.set(refresh, grant);
    return {
      access_token: access,
      token_type: this.behaviour.tokenType,
      ...(this.options.expiresIn !== null && { expires_in: this.options.expiresIn ?? 3600 }),
      ...(refresh && refresh !== refreshToken && { refresh_token: refresh }),
      ...(grant.scope && { scope: grant.scope }),
    };
  }

  #token(req: IncomingMessage, body: string, json: (status: number, value: unknown) => void): void {
    const form = new URLSearchParams(body);
    if (req.headers['content-type'] !== 'application/x-www-form-urlencoded') {
      json(400, { error: 'invalid_request' });
      return;
    }
    const grantType = form.get('grant_type');
    const injected =
      grantType === 'refresh_token' ? this.behaviour.refreshFailure : this.behaviour.codeFailure;
    if (injected) {
      json(injected.status ?? 400, injected.error ? { error: injected.error } : {});
      return;
    }
    const client = this.#authenticate(req, form);
    if (!client) {
      json(401, { error: 'invalid_client' });
      return;
    }
    if (grantType === 'authorization_code') {
      const code = this.#codes.get(form.get('code') ?? '');
      if (!code || code.used || code.clientId !== client.clientId) {
        json(400, { error: 'invalid_grant' });
        return;
      }
      code.used = true;
      const verifier = form.get('code_verifier') ?? '';
      const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
      if (challenge !== code.challenge || form.get('redirect_uri') !== code.redirectUri) {
        json(400, { error: 'invalid_grant' });
        return;
      }
      if (form.get('resource') !== code.resource) {
        json(400, { error: 'invalid_target' });
        return;
      }
      json(
        200,
        this.#issue({ clientId: client.clientId, resource: code.resource, scope: code.scope }),
      );
      return;
    }
    if (grantType === 'refresh_token') {
      const token = form.get('refresh_token') ?? '';
      const grant = this.#refresh.get(token);
      if (!grant || grant.clientId !== client.clientId) {
        json(400, { error: 'invalid_grant' });
        return;
      }
      if (form.get('resource') !== grant.resource) {
        json(400, { error: 'invalid_target' });
        return;
      }
      this.refreshCount++;
      const rotate = this.options.rotateRefreshTokens !== false;
      if (rotate) this.#refresh.delete(token);
      json(200, this.#issue(grant, rotate ? undefined : token));
      return;
    }
    json(400, { error: 'unsupported_grant_type' });
  }
}

/** Starts a {@link FakeOAuthServer}; call `stop()` when done. */
export function startFakeOAuthServer(options: FakeOAuthOptions = {}): Promise<FakeOAuthServer> {
  return new FakeOAuthServer(options).start();
}
