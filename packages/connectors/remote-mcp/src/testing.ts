/**
 * Test helpers for the remote MCP connector: an in-process fake remote MCP server, instance
 * values pointing at it, and a scriptable access-token source for OAuth mode. Import from
 * `@zorma/connector-remote-mcp/testing` in tests only.
 */
import {
  UpstreamAuthorizationRequiredError,
  type UpstreamAccessTokenSource,
  type UpstreamAuthorizationState,
  type UpstreamTls,
} from '@zorma/connector-sdk';
import { RemoteMcpClient } from './client.ts';
import type { RemoteMcpAuth } from './client.ts';
import type { RemoteMcpConfig, RemoteMcpSecrets } from './schema.ts';
import { FAKE_MCP_TOKEN } from './testing/fake-remote-mcp.ts';
import type { FakeRemoteMcp } from './testing/fake-remote-mcp.ts';

export * from './testing/fake-remote-mcp.ts';

/**
 * Instance config + secrets + TLS settings that point at a fake server in token mode with the
 * default header (for `createClient` and gateway instances). `overrides` replace config fields.
 */
export function fakeRemoteInstance(
  fake: FakeRemoteMcp,
  overrides: Partial<RemoteMcpConfig> = {},
  mode: UpstreamTls['mode'] = 'custom_ca',
): { config: RemoteMcpConfig; secrets: RemoteMcpSecrets; tls: UpstreamTls } {
  return {
    config: {
      baseUrl: fake.url,
      auth: 'token',
      headerName: 'Authorization',
      headerScheme: 'Bearer',
      oauthClientId: '',
      oauthScopes: '',
      ...overrides,
    },
    secrets: { token: FAKE_MCP_TOKEN },
    tls: fake.tls(mode),
  };
}

/** A `RemoteMcpClient` for a fake server (token mode with `FAKE_MCP_TOKEN` unless `auth` is given). */
export function createFakeRemoteClient(
  fake: FakeRemoteMcp,
  auth: RemoteMcpAuth = {
    mode: 'token',
    headerName: 'Authorization',
    headerScheme: 'Bearer',
    token: FAKE_MCP_TOKEN,
  },
  tls: UpstreamTls = fake.tls('custom_ca'),
): RemoteMcpClient {
  return new RemoteMcpClient({ endpoint: fake.url, tls, auth });
}

/**
 * Scriptable {@link UpstreamAccessTokenSource}: hands out `tokens` in order (a renewal moves to
 * the next one), or throws `UpstreamAuthorizationRequiredError` while `requireAuthorization` is
 * set or when it runs out of tokens. Records every call.
 */
export class FakeAccessTokenSource implements UpstreamAccessTokenSource {
  readonly calls: { rejected: string | undefined }[] = [];
  requireAuthorization: UpstreamAuthorizationState | undefined;
  #tokens: string[];
  #index = 0;

  constructor(tokens: string[], requireAuthorization?: UpstreamAuthorizationState) {
    this.#tokens = tokens;
    this.requireAuthorization = requireAuthorization;
  }

  get current(): string | undefined {
    return this.#tokens[this.#index];
  }

  async accessToken(options: { signal?: AbortSignal; rejected?: string } = {}): Promise<string> {
    this.calls.push({ rejected: options.rejected });
    if (this.requireAuthorization) {
      throw new UpstreamAuthorizationRequiredError(this.requireAuthorization);
    }
    if (options.rejected !== undefined && options.rejected === this.current) this.#index++;
    const token = this.current;
    if (token === undefined)
      throw new UpstreamAuthorizationRequiredError('reauthorization_required');
    return token;
  }
}
