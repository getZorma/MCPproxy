import { isUpstreamError } from '@zorma/connector-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import {
  startFakeOAuthServer,
  type FakeOAuthOptions,
  type FakeOAuthServer,
} from '../testing/fake-oauth.ts';
import { buildAuthorizationUrl } from './authorize.ts';
import { configuredClient, registerClient, type OAuthClient } from './client.ts';
import { canonicalResourceUrl, discover, parseBearerChallenge } from './discovery.ts';
import { isOAuthProtocolError, sanitizeOAuthError, type OAuthProtocolError } from './errors.ts';
import { createOAuthHttp, type OAuthHttp } from './http.ts';
import { pkceChallenge, randomToken } from './pkce.ts';
import { exchangeCode, refreshTokens, revokeToken } from './token.ts';

const REDIRECT = 'https://gateway.example.test/oauth/upstream/callback';

describe('upstream OAuth protocol client', () => {
  let fake: FakeOAuthServer | undefined;
  let http: OAuthHttp | undefined;

  afterEach(async () => {
    await http?.close();
    await fake?.stop();
    http = undefined;
    fake = undefined;
  });

  async function setup(options: FakeOAuthOptions = {}) {
    fake = await startFakeOAuthServer(options);
    http = createOAuthHttp({ tls: fake.tls(), resourceOrigin: fake.origin });
    return { fake, http };
  }

  async function protocolError(promise: Promise<unknown>): Promise<OAuthProtocolError> {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(isOAuthProtocolError(error)).toBe(true);
    return error as OAuthProtocolError;
  }

  /** Runs the whole authorization code flow against the fake and returns the token set. */
  async function authorize(f: FakeOAuthServer, h: OAuthHttp, client: OAuthClient) {
    const found = await discover(h, f.mcpUrl);
    const verifier = randomToken();
    const url = buildAuthorizationUrl({
      authorizationEndpoint: found.authorizationServer.authorizationEndpoint,
      clientId: client.clientId,
      redirectUri: REDIRECT,
      state: randomToken(),
      codeChallenge: pkceChallenge(verifier),
      resource: found.resource,
      scope: 'mcp:read',
    });
    const { code } = f.approve(url);
    return exchangeCode(h, {
      tokenEndpoint: found.authorizationServer.tokenEndpoint,
      client,
      code,
      codeVerifier: verifier,
      redirectUri: REDIRECT,
      resource: found.resource,
    });
  }

  describe('parseBearerChallenge', () => {
    it('reads quoted and plain parameters of the Bearer challenge among others', () => {
      expect(
        parseBearerChallenge(
          'Basic realm="x", Bearer resource_metadata="https://a.test/.well-known/oauth-protected-resource", scope="a b", error=invalid_token',
        ),
      ).toEqual({
        resource_metadata: 'https://a.test/.well-known/oauth-protected-resource',
        scope: 'a b',
        error: 'invalid_token',
      });
      expect(parseBearerChallenge('Bearer realm="a\\"b", Basic realm="other"')).toEqual({
        realm: 'a"b',
      });
      expect(parseBearerChallenge('Basic realm="x"')).toBeUndefined();
      expect(parseBearerChallenge('Bearer')).toEqual({});
    });
  });

  describe('discovery', () => {
    it('follows the resource_metadata of the 401 challenge to the authorization server', async () => {
      const { fake: f, http: h } = await setup({
        challengeScope: 'mcp:read',
        resourceScopes: ['x'],
      });
      const found = await discover(h, f.mcpUrl);
      expect(found.resource).toBe(f.mcpUrl);
      expect(found.resourceMetadataUrl).toBe(
        `${f.origin}/.well-known/oauth-protected-resource/mcp`,
      );
      expect(found.defaultScope).toBe('mcp:read');
      expect(found.authorizationServer).toMatchObject({
        issuer: f.issuer,
        authorizationEndpoint: `${f.issuer}/authorize`,
        tokenEndpoint: `${f.issuer}/token`,
        registrationEndpoint: `${f.issuer}/register`,
        revocationEndpoint: `${f.issuer}/revoke`,
        issParameterSupported: false,
      });
    });

    it.each([['insert'], ['root']] as const)(
      'falls back to the %s well-known location of the protected resource metadata',
      async (placement) => {
        const { fake: f, http: h } = await setup({
          resourceMetadata: placement,
          resourceScopes: ['a', 'b'],
        });
        const found = await discover(h, f.mcpUrl);
        expect(found.authorizationServer.issuer).toBe(f.issuer);
        expect(found.defaultScope).toBe('a b');
      },
    );

    it('takes the MCP server origin as issuer without protected resource metadata', async () => {
      const { fake: f, http: h } = await setup({ resourceMetadata: 'none' });
      const found = await discover(h, f.mcpUrl);
      expect(found.authorizationServer.issuer).toBe(f.origin);
      expect(found.resource).toBe(canonicalResourceUrl(f.mcpUrl));
      expect(found.resourceMetadataUrl).toBeUndefined();
    });

    it.each([['oauth'], ['oidc-insert'], ['oidc-append']] as const)(
      'finds the metadata of an issuer with a path through %s',
      async (asMetadata) => {
        const { fake: f, http: h } = await setup({ issuerPath: '/tenant/a', asMetadata });
        const found = await discover(h, f.mcpUrl);
        expect(found.authorizationServer.issuer).toBe(`${f.origin}/tenant/a`);
        expect(found.authorizationServer.tokenEndpoint).toBe(`${f.origin}/tenant/a/token`);
      },
    );

    it('finds OpenID Connect discovery of an issuer without a path', async () => {
      const { fake: f, http: h } = await setup({ asMetadata: 'oidc-insert' });
      expect((await discover(h, f.mcpUrl)).authorizationServer.issuer).toBe(f.issuer);
    });

    it.each([
      ['an issuer that differs from the one asked for', { issuer: 'https://evil.example.test' }],
      ['a plain http token endpoint', { token_endpoint: 'http://127.0.0.1/token' }],
      ['a javascript: authorization endpoint', { authorization_endpoint: 'javascript:alert(1)' }],
      ['no S256 support', { code_challenge_methods_supported: ['plain'] }],
      ['no announced PKCE support at all', { code_challenge_methods_supported: undefined }],
      ['no authorization code flow', { response_types_supported: ['token'] }],
    ])('refuses metadata with %s', async (_label, overrides) => {
      const { fake: f, http: h } = await setup({ metadataOverrides: overrides });
      const error = await protocolError(discover(h, f.mcpUrl));
      expect(error.kind).toBe('metadata');
    });

    it('refuses protected resource metadata for a different resource', async () => {
      const { fake: f, http: h } = await setup({
        resourceOverrides: { resource: 'https://other.example.test/mcp' },
      });
      expect((await protocolError(discover(h, f.mcpUrl))).kind).toBe('metadata');
    });

    it('drops optional endpoints that are not https', async () => {
      const { fake: f, http: h } = await setup({
        metadataOverrides: { revocation_endpoint: 'http://127.0.0.1/revoke' },
      });
      expect((await discover(h, f.mcpUrl)).authorizationServer.revocationEndpoint).toBeUndefined();
    });

    it('reports a server without any OAuth metadata', async () => {
      const { fake: f, http: h } = await setup({ resourceMetadata: 'none', issuerPath: '/tenant' });
      expect((await protocolError(discover(h, f.mcpUrl))).kind).toBe('discovery');
    });

    it('refuses a private target under the public-only policy (no request leaves)', async () => {
      fake = await startFakeOAuthServer();
      http = createOAuthHttp({
        tls: { ...fake.tls(), targets: 'public' },
        resourceOrigin: fake.origin,
      });
      const error = await discover(http, fake.mcpUrl).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(isUpstreamError(error) && error.code).toBe('ADDRESS_NOT_ALLOWED');
      expect(fake.requests).toHaveLength(0);
    });

    it('refuses a metadata URL at a private address under the public-only policy', async () => {
      // Every URL from an upstream document goes through this client; a private literal is
      // refused before any connection is opened.
      http = createOAuthHttp({
        tls: { mode: 'system', targets: 'public' },
        resourceOrigin: 'https://mcp.example.test',
      });
      const error = await http
        .request({ url: 'https://10.0.0.5/.well-known/oauth-authorization-server', method: 'GET' })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(isUpstreamError(error) && error.code).toBe('ADDRESS_NOT_ALLOWED');
    });
  });

  describe('client registration', () => {
    it('registers a public client with exactly one redirect URI', async () => {
      const { fake: f, http: h } = await setup();
      const as = (await discover(h, f.mcpUrl)).authorizationServer;
      const client = await registerClient(h, as, { redirectUri: REDIRECT, clientName: 'Gateway' });
      expect(client).toEqual({ clientId: expect.stringMatching(/^dyn-/), authMethod: 'none' });
      expect(f.registrations[0]).toEqual({
        client_name: 'Gateway',
        redirect_uris: [REDIRECT],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      });
    });

    it('asks for a secret only when the server takes no public clients', async () => {
      const { fake: f, http: h } = await setup({
        metadataOverrides: { token_endpoint_auth_methods_supported: ['client_secret_post'] },
      });
      const as = (await discover(h, f.mcpUrl)).authorizationServer;
      const client = await registerClient(h, as, { redirectUri: REDIRECT, clientName: 'Gateway' });
      expect(client.authMethod).toBe('client_secret_post');
      expect(client.clientSecret).toMatch(/^[0-9a-f]{32}$/);
    });

    it('tells the user to enter a client id when the server offers no registration', async () => {
      const { fake: f, http: h } = await setup({ registration: false });
      const as = (await discover(h, f.mcpUrl)).authorizationServer;
      const error = await protocolError(
        registerClient(h, as, { redirectUri: REDIRECT, clientName: 'Gateway' }),
      );
      expect(error.kind).toBe('no_client');
    });

    it('chooses Basic for a configured confidential client unless only post is offered', async () => {
      const { fake: f, http: h } = await setup();
      const as = (await discover(h, f.mcpUrl)).authorizationServer;
      expect(configuredClient(as, 'id', undefined).authMethod).toBe('none');
      expect(configuredClient(as, 'id', 's').authMethod).toBe('client_secret_basic');
      expect(
        configuredClient(
          { ...as, tokenEndpointAuthMethodsSupported: ['client_secret_post'] },
          'id',
          's',
        ).authMethod,
      ).toBe('client_secret_post');
    });
  });

  describe('authorization request', () => {
    it('carries PKCE S256, state, resource and scope, and replaces pre-set parameters', () => {
      const url = new URL(
        buildAuthorizationUrl({
          authorizationEndpoint:
            'https://as.example.test/authorize?tenant=a&redirect_uri=https://evil.test',
          clientId: 'client',
          redirectUri: REDIRECT,
          state: 'st',
          codeChallenge: pkceChallenge('verifier'),
          resource: 'https://mcp.example.test/mcp',
          scope: 'a b',
        }),
      );
      expect(Object.fromEntries(url.searchParams)).toEqual({
        tenant: 'a',
        redirect_uri: REDIRECT,
        response_type: 'code',
        client_id: 'client',
        state: 'st',
        code_challenge: pkceChallenge('verifier'),
        code_challenge_method: 'S256',
        resource: 'https://mcp.example.test/mcp',
        scope: 'a b',
      });
    });

    it.each([['http://as.example.test/authorize'], ['javascript:alert(1)'], ['data:text/html,x']])(
      'refuses %s as authorization endpoint',
      (endpoint) => {
        expect(() =>
          buildAuthorizationUrl({
            authorizationEndpoint: endpoint,
            clientId: 'c',
            redirectUri: REDIRECT,
            state: 's',
            codeChallenge: 'c',
            resource: 'https://mcp.example.test',
          }),
        ).toThrow(/https/);
      },
    );

    it('uses 32 random bytes for state and verifier and the RFC 7636 challenge', () => {
      expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(randomToken()).not.toBe(randomToken());
      // RFC 7636, appendix B.
      expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
        'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      );
    });
  });

  describe('token requests', () => {
    it.each([['none'], ['client_secret_basic'], ['client_secret_post']] as const)(
      'exchanges a code with client authentication %s',
      async (authMethod) => {
        const secret = authMethod === 'none' ? undefined : 'p@ss word:+&';
        const { fake: f, http: h } = await setup({
          clients: [{ clientId: 'c:1 x', authMethod, ...(secret && { clientSecret: secret }) }],
        });
        const tokens = await authorize(f, h, {
          clientId: 'c:1 x',
          authMethod,
          ...(secret && { clientSecret: secret }),
        });
        expect(tokens).toMatchObject({ tokenType: 'bearer', expiresIn: 3600, scope: 'mcp:read' });
        expect(f.isAccessToken(tokens.accessToken)).toBe(true);
        expect(tokens.refreshToken).toMatch(/^rt-/);
      },
    );

    it('fails with invalid_grant when the verifier does not match the challenge', async () => {
      const { fake: f, http: h } = await setup({
        clients: [{ clientId: 'c', authMethod: 'none' }],
      });
      const found = await discover(h, f.mcpUrl);
      const url = buildAuthorizationUrl({
        authorizationEndpoint: found.authorizationServer.authorizationEndpoint,
        clientId: 'c',
        redirectUri: REDIRECT,
        state: randomToken(),
        codeChallenge: pkceChallenge(randomToken()),
        resource: found.resource,
      });
      const { code } = f.approve(url);
      const error = await protocolError(
        exchangeCode(h, {
          tokenEndpoint: found.authorizationServer.tokenEndpoint,
          client: { clientId: 'c', authMethod: 'none' },
          code,
          codeVerifier: randomToken(),
          redirectUri: REDIRECT,
          resource: found.resource,
        }),
      );
      expect(error).toMatchObject({ kind: 'oauth_error', oauthError: 'invalid_grant' });
    });

    it('refreshes with the resource indicator, and maps refusals and outages', async () => {
      const { fake: f, http: h } = await setup({
        clients: [{ clientId: 'c', authMethod: 'none' }],
      });
      const client: OAuthClient = { clientId: 'c', authMethod: 'none' };
      const first = await authorize(f, h, client);
      const request = {
        tokenEndpoint: `${f.issuer}/token`,
        client,
        refreshToken: first.refreshToken!,
        resource: f.mcpUrl,
      };
      const renewed = await refreshTokens(h, request);
      expect(renewed.refreshToken).not.toBe(first.refreshToken);
      expect(f.refreshCount).toBe(1);

      // The rotated-out token is dead.
      expect(await protocolError(refreshTokens(h, request))).toMatchObject({
        kind: 'oauth_error',
        oauthError: 'invalid_grant',
      });

      f.behaviour.refreshFailure = { status: 503 };
      expect((await protocolError(refreshTokens(h, request))).kind).toBe('transient');
      f.behaviour.refreshFailure = { error: 'temporarily_unavailable' };
      expect((await protocolError(refreshTokens(h, request))).kind).toBe('transient');
      f.behaviour.refreshFailure = { error: 'something <script>' };
      const unknown = await protocolError(refreshTokens(h, request));
      expect(unknown.oauthError).toBe('unknown_error');
      expect(unknown.message).not.toContain('script');
    });

    it('refuses a token that is not a bearer token', async () => {
      const { fake: f, http: h } = await setup({
        clients: [{ clientId: 'c', authMethod: 'none' }],
      });
      f.behaviour.tokenType = 'DPoP';
      const error = await protocolError(authorize(f, h, { clientId: 'c', authMethod: 'none' }));
      expect(error.kind).toBe('invalid_response');
    });

    it('accepts a missing expires_in as unknown expiry', async () => {
      const { fake: f, http: h } = await setup({
        clients: [{ clientId: 'c', authMethod: 'none' }],
        expiresIn: null,
      });
      const tokens = await authorize(f, h, { clientId: 'c', authMethod: 'none' });
      expect(tokens.expiresIn).toBeUndefined();
    });

    it('revokes a token (RFC 7009)', async () => {
      const { fake: f, http: h } = await setup({
        clients: [{ clientId: 'c', authMethod: 'none' }],
      });
      const tokens = await authorize(f, h, { clientId: 'c', authMethod: 'none' });
      expect(
        await revokeToken(h, {
          revocationEndpoint: `${f.issuer}/revoke`,
          client: { clientId: 'c', authMethod: 'none' },
          token: tokens.refreshToken!,
          tokenTypeHint: 'refresh_token',
        }),
      ).toBe(true);
      expect(f.revoked).toEqual([tokens.refreshToken]);
    });
  });

  it('sanitizes OAuth error codes to a known set', () => {
    expect(sanitizeOAuthError('invalid_grant')).toBe('invalid_grant');
    expect(sanitizeOAuthError('<b>')).toBe('unknown_error');
    expect(sanitizeOAuthError(42)).toBe('unknown_error');
  });
});
