import {
  checkRemoteMcpInput,
  isAllowedHeaderName,
  REMOTE_MCP_CONNECTOR_TYPE,
  remoteMcpConfigSchema,
  remoteMcpSecretSchema,
} from '@zorma/connector-remote-mcp';
import { describe, expect, it } from 'vitest';
import {
  authSummary,
  describeChange,
  EMPTY_REMOTE_MCP,
  headerExample,
  isPlainHttpUrl,
  normalizeScopes,
  REMOTE_MCP_TYPE,
  remoteMcpErrorsFrom,
  remoteMcpFromConfig,
  toRemoteMcpPayload,
  toRotateInput,
  toUpdateInput,
  validateRemoteMcp,
  type RemoteMcpFormValue,
} from './remote-mcp.ts';

const token = (patch: Partial<RemoteMcpFormValue> = {}): RemoteMcpFormValue => ({
  ...EMPTY_REMOTE_MCP,
  baseUrl: 'https://mcp.example.com/mcp',
  token: 'secret-token',
  ...patch,
});

const oauth = (patch: Partial<RemoteMcpFormValue> = {}): RemoteMcpFormValue => ({
  ...EMPTY_REMOTE_MCP,
  baseUrl: 'https://mcp.example.com/mcp',
  auth: 'oauth',
  ...patch,
});

describe('remote MCP form', () => {
  it('uses the connector type id', () => {
    expect(REMOTE_MCP_TYPE).toBe(REMOTE_MCP_CONNECTOR_TYPE);
  });

  it('starts with the connector defaults', () => {
    expect(remoteMcpConfigSchema.parse({ baseUrl: 'https://mcp.example.com/mcp' })).toMatchObject({
      auth: 'token',
      headerName: EMPTY_REMOTE_MCP.headerName,
      headerScheme: EMPTY_REMOTE_MCP.headerScheme,
    });
  });

  it('reads a stored config and never fills secrets', () => {
    expect(
      remoteMcpFromConfig({
        baseUrl: 'https://x.example/mcp',
        auth: 'oauth',
        oauthClientId: 'abc',
        oauthScopes: 'a b',
      }),
    ).toMatchObject({
      baseUrl: 'https://x.example/mcp',
      auth: 'oauth',
      oauthClientId: 'abc',
      oauthScopes: 'a b',
      token: '',
      oauthClientSecret: '',
    });
    expect(remoteMcpFromConfig({}).auth).toBe('token');
  });
});

describe('payload', () => {
  it('token mode sends the token and the header, and resets the OAuth settings', () => {
    const payload = toRemoteMcpPayload(
      token({ oauthClientId: 'stale', oauthScopes: 'stale', headerScheme: '' }),
    );
    expect(payload.config).toEqual({
      baseUrl: 'https://mcp.example.com/mcp',
      auth: 'token',
      headerName: 'Authorization',
      headerScheme: '',
      oauthClientId: '',
      oauthScopes: '',
    });
    expect(payload.secrets).toEqual({ token: 'secret-token' });
  });

  it('OAuth mode sends the client settings and no token', () => {
    const payload = toRemoteMcpPayload(
      oauth({
        token: 'left over',
        headerName: 'X-Key',
        oauthClientId: ' client ',
        oauthClientSecret: ' s3cret ',
        oauthScopes: '  read   write ',
      }),
    );
    expect(payload.config).toEqual({
      baseUrl: 'https://mcp.example.com/mcp',
      auth: 'oauth',
      headerName: 'Authorization',
      headerScheme: 'Bearer',
      oauthClientId: 'client',
      oauthScopes: 'read write',
    });
    expect(payload.secrets).toEqual({ oauthClientSecret: 's3cret' });
  });

  it('sends no secret for dynamic registration', () => {
    expect(toRemoteMcpPayload(oauth()).secrets).toEqual({});
  });

  it('produces input the connector accepts', () => {
    for (const value of [token(), oauth(), oauth({ oauthClientId: 'c', oauthClientSecret: 's' })]) {
      const { config, secrets } = toRemoteMcpPayload(value);
      const cfg = remoteMcpConfigSchema.parse(config);
      const sec = remoteMcpSecretSchema.parse(secrets);
      expect(checkRemoteMcpInput(cfg, sec)).toBeNull();
    }
  });

  it('rotates the one secret of the mode', () => {
    expect(toRotateInput(token({ token: 'new' }))).toEqual({ token: 'new' });
    expect(toRotateInput(oauth({ oauthClientSecret: 'new' }))).toEqual({
      oauthClientSecret: 'new',
    });
  });

  it('shows the header the gateway will send', () => {
    expect(headerExample(EMPTY_REMOTE_MCP)).toBe('Authorization: Bearer <token>');
    expect(headerExample({ headerName: 'X-Api-Key', headerScheme: '' })).toBe('X-Api-Key: <token>');
    expect(headerExample({ headerName: ' ', headerScheme: 'Token' })).toBe(
      'Authorization: Token <token>',
    );
  });

  it('normalises scopes', () => {
    expect(normalizeScopes('  a   b\tc ')).toBe('a b c');
    expect(normalizeScopes('')).toBe('');
  });
});

describe('validation', () => {
  it('accepts a complete token form and OAuth form', () => {
    expect(validateRemoteMcp(token(), { requireToken: true })).toEqual({});
    expect(validateRemoteMcp(oauth(), { requireToken: true })).toEqual({});
  });

  it.each([
    ['', 'required'],
    ['mcp.example.com/mcp', 'full address'],
    ['ftp://mcp.example.com/mcp', 'https'],
    ['https://user:pw@mcp.example.com/mcp', 'user name'],
    ['https://mcp.example.com/mcp#x', 'fragment'],
  ])('refuses the endpoint %j', (baseUrl, fragment) => {
    const errors = validateRemoteMcp(token({ baseUrl }), { requireToken: true });
    expect(errors.baseUrl).toContain(fragment);
    // The connector refuses the same input.
    expect(remoteMcpConfigSchema.safeParse({ baseUrl }).success).toBe(false);
  });

  it('accepts plain http with a token but not with OAuth, like the connector', () => {
    const baseUrl = 'http://10.0.0.5:8080/mcp';
    expect(isPlainHttpUrl(baseUrl)).toBe(true);
    expect(isPlainHttpUrl('https://mcp.example.com/mcp')).toBe(false);
    expect(validateRemoteMcp(token({ baseUrl }), { requireToken: true })).toEqual({});
    expect(validateRemoteMcp(oauth({ baseUrl }), { requireToken: true }).baseUrl).toContain(
      'OAuth needs an https://',
    );
    const cfg = remoteMcpConfigSchema.parse({ baseUrl, auth: 'oauth' });
    expect(checkRemoteMcpInput(cfg, {})).toHaveProperty(['config.baseUrl']);
  });

  it('requires the token only when asked to', () => {
    expect(validateRemoteMcp(token({ token: '' }), { requireToken: true }).token).toBeDefined();
    expect(validateRemoteMcp(token({ token: '' }), { requireToken: false }).token).toBeUndefined();
    expect(validateRemoteMcp(token({ token: 'a b' }), { requireToken: true }).token).toBeDefined();
  });

  it('checks header name and scheme like the connector', () => {
    for (const headerName of ['Authorization', 'X-Api-Key']) {
      expect(validateRemoteMcp(token({ headerName }), { requireToken: true }).headerName).toBe(
        undefined,
      );
      expect(isAllowedHeaderName(headerName)).toBe(true);
    }
    for (const headerName of ['bad name', '', 'a'.repeat(65)]) {
      expect(
        validateRemoteMcp(token({ headerName }), { requireToken: true }).headerName,
      ).toBeDefined();
      expect(isAllowedHeaderName(headerName)).toBe(false);
    }
    // A reserved name is well-formed: the connector refuses it and the service reports it.
    expect(isAllowedHeaderName('Host')).toBe(false);
    expect(
      validateRemoteMcp(token({ headerName: 'Host' }), { requireToken: true }).headerName,
    ).toBe(undefined);

    for (const headerScheme of ['Bearer', '', 'Token', 'two words', 'a'.repeat(65)]) {
      const mine = validateRemoteMcp(token({ headerScheme }), { requireToken: true }).headerScheme;
      const theirs = remoteMcpConfigSchema.safeParse({
        baseUrl: 'https://mcp.example.com/mcp',
        headerScheme,
      }).success;
      expect(mine === undefined).toBe(theirs);
    }
  });

  it('wants a client ID for a client secret, like the connector', () => {
    const errors = validateRemoteMcp(oauth({ oauthClientSecret: 's' }), { requireToken: true });
    expect(errors.oauthClientId).toBeDefined();
    const { config, secrets } = toRemoteMcpPayload(oauth({ oauthClientSecret: 's' }));
    expect(
      checkRemoteMcpInput(
        remoteMcpConfigSchema.parse(config),
        remoteMcpSecretSchema.parse(secrets),
      ),
    ).toHaveProperty(['config.oauthClientId']);
  });

  it('does not check fields of the other mode', () => {
    expect(
      validateRemoteMcp(oauth({ headerName: 'bad name', token: 'a b' }), { requireToken: true }),
    ).toEqual({});
    expect(
      validateRemoteMcp(token({ oauthScopes: '\u0001', oauthClientId: 'a b' }), {
        requireToken: true,
      }),
    ).toEqual({});
  });
});

describe('service errors', () => {
  it('maps dotted keys to fields and keeps the rest', () => {
    expect(
      remoteMcpErrorsFrom({
        'secrets.token': 'Required for token authentication',
        'config.oauthClientId': 'A client secret needs the client ID it belongs to',
        secrets: 'Re-enter the secret when changing the base URL',
      }),
    ).toEqual({
      fields: {
        token: 'Required for token authentication',
        oauthClientId: 'A client secret needs the client ID it belongs to',
      },
      other: ['Re-enter the secret when changing the base URL'],
    });
    expect(remoteMcpErrorsFrom(undefined)).toEqual({ fields: {}, other: [] });
  });
});

describe('what a change does', () => {
  const stored = oauth({ oauthClientId: 'client', oauthScopes: 'read' });

  it('knows an untouched form', () => {
    expect(describeChange(stored, { ...stored }, 'authorized').unchanged).toBe(true);
  });

  it.each([
    ['the endpoint', { baseUrl: 'https://other.example.com/mcp' }],
    ['the authentication mode', { auth: 'token' as const }],
    ['the client ID', { oauthClientId: 'other' }],
  ])('discards an authorization when %s changes', (_what, patch) => {
    const impact = describeChange(stored, { ...stored, ...patch }, 'authorized');
    expect(impact).toMatchObject({ replacesSecrets: true, discardsAuthorization: true });
  });

  it('also discards one that needs re-authorization, but nothing that is not stored', () => {
    const next = { ...stored, baseUrl: 'https://other.example.com/mcp' };
    expect(describeChange(stored, next, 'reauthorization_required').discardsAuthorization).toBe(
      true,
    );
    expect(describeChange(stored, next, 'not_authorized').discardsAuthorization).toBe(false);
  });

  it('keeps the authorization when only scopes or the token header change', () => {
    const scopes = describeChange(stored, { ...stored, oauthScopes: 'read write' }, 'authorized');
    expect(scopes).toMatchObject({
      unchanged: false,
      replacesSecrets: false,
      discardsAuthorization: false,
      scopesApplyLater: true,
    });
    const header = token();
    expect(describeChange(header, { ...header, headerName: 'X-Key' }, 'none').replacesSecrets).toBe(
      false,
    );
  });

  it('asks for an authorization after switching to OAuth', () => {
    const t = token();
    expect(describeChange(t, { ...t, auth: 'oauth' }, 'none')).toMatchObject({
      replacesSecrets: true,
      needsAuthorization: true,
      discardsAuthorization: false,
    });
    expect(describeChange(stored, { ...stored }, 'authorized').needsAuthorization).toBe(false);
    expect(describeChange(stored, { ...stored }, 'not_authorized').needsAuthorization).toBe(true);
  });

  it('sends the secrets only when the change replaces them', () => {
    const t = token({ token: '' });
    expect(toUpdateInput(t, { ...t, headerName: 'X-Key' })).not.toHaveProperty('secrets');
    expect(
      toUpdateInput(t, { ...t, baseUrl: 'https://other.example.com/mcp', token: 'new' }),
    ).toMatchObject({ secrets: { token: 'new' } });
    // Switching to OAuth replaces the old token with nothing (dynamic registration).
    expect(toUpdateInput(t, { ...t, auth: 'oauth' })).toMatchObject({ secrets: {} });
  });
});

describe('authSummary', () => {
  it('describes both modes', () => {
    expect(authSummary({ auth: 'oauth' })).toBe('OAuth 2');
    expect(authSummary({ auth: 'token', headerName: 'X-Key', headerScheme: '' })).toBe(
      'Access token (X-Key)',
    );
    expect(authSummary({})).toBe('Access token (Authorization: Bearer)');
  });
});
