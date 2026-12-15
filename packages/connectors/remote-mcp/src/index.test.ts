import { describe, expect, it } from 'vitest';
import {
  checkRemoteMcpInput,
  isAllowedHeaderName,
  REMOTE_MCP_CONNECTOR_TYPE,
  remoteMcpConfigSchema,
  remoteMcpConnector,
  remoteMcpSecretSchema,
} from './index.ts';

describe('remote MCP connector definition', () => {
  it('is a passthrough connector without tools', () => {
    expect(remoteMcpConnector.type).toBe(REMOTE_MCP_CONNECTOR_TYPE);
    expect(REMOTE_MCP_CONNECTOR_TYPE).toBe('remote-mcp');
    expect(remoteMcpConnector.displayName).toBe('Remote MCP server');
    expect(remoteMcpConnector.passthrough).toBe(true);
    expect(remoteMcpConnector.tools).toEqual([]);
  });

  it('fills in the defaults', () => {
    expect(remoteMcpConfigSchema.parse({ baseUrl: 'https://mcp.example.com/mcp' })).toEqual({
      baseUrl: 'https://mcp.example.com/mcp',
      auth: 'token',
      headerName: 'Authorization',
      headerScheme: 'Bearer',
      oauthClientId: '',
      oauthScopes: '',
    });
    expect(remoteMcpSecretSchema.parse({})).toEqual({});
  });

  it('accepts only https and http endpoints without fragment or credentials', () => {
    const ok = (baseUrl: string) => remoteMcpConfigSchema.safeParse({ baseUrl }).success;
    expect(ok('https://mcp.example.com/mcp')).toBe(true);
    expect(ok('https://mcp.example.com:8443/v1/mcp?tenant=a')).toBe(true);
    expect(ok('http://mcp.example.com/mcp')).toBe(true);
    expect(ok('http://10.0.0.5:8080/mcp')).toBe(true);
    expect(ok('ftp://mcp.example.com/mcp')).toBe(false);
    expect(ok('ws://mcp.example.com/mcp')).toBe(false);
    expect(ok('http://user:pass@mcp.example.com/mcp')).toBe(false);
    expect(ok('https://mcp.example.com/mcp#frag')).toBe(false);
    expect(ok('https://user:pass@mcp.example.com/mcp')).toBe(false);
    expect(ok('not a url')).toBe(false);
  });

  it('validates the credential header settings', () => {
    const parse = (cfg: Record<string, unknown>) =>
      remoteMcpConfigSchema.safeParse({ baseUrl: 'https://mcp.example.com/mcp', ...cfg }).success;
    expect(parse({ headerName: 'X-API-Key', headerScheme: '' })).toBe(true);
    expect(parse({ headerScheme: 'Token' })).toBe(true);
    for (const name of [
      'Host',
      'content-length',
      'Connection',
      'Transfer-Encoding',
      'Cookie',
      'Mcp-Session-Id',
      'Proxy-Authorization',
      'X-Forwarded-For',
      'Content-Type',
      'Bad Header',
      'X-Key\r\nInjected: 1',
      '',
    ]) {
      expect(isAllowedHeaderName(name), name).toBe(false);
      expect(parse({ headerName: name }), name).toBe(false);
    }
    expect(parse({ headerScheme: 'Bearer x' })).toBe(false);
    expect(parse({ headerScheme: 'Bearer\r\n' })).toBe(false);
    expect(parse({ auth: 'basic' })).toBe(false);
    expect(parse({ oauthScopes: 'read write' })).toBe(true);
    expect(parse({ oauthScopes: 'read  write' })).toBe(false);
    expect(parse({ oauthClientId: 'id with space' })).toBe(false);
  });

  it('refuses tokens with spaces or line breaks', () => {
    expect(remoteMcpSecretSchema.safeParse({ token: 'abc.DEF-123_~' }).success).toBe(true);
    expect(remoteMcpSecretSchema.safeParse({ token: 'abc\r\nX: y' }).success).toBe(false);
    expect(remoteMcpSecretSchema.safeParse({ token: 'a b' }).success).toBe(false);
  });

  it('checks the fields that depend on each other', () => {
    const cfg = remoteMcpConfigSchema.parse({ baseUrl: 'https://mcp.example.com/mcp' });
    expect(remoteMcpConnector.checkInput).toBe(checkRemoteMcpInput);
    expect(checkRemoteMcpInput(cfg, {})).toEqual({
      'secrets.token': ['Required for token authentication'],
    });
    expect(checkRemoteMcpInput(cfg, { token: '' })).toEqual({
      'secrets.token': ['Required for token authentication'],
    });
    expect(checkRemoteMcpInput(cfg, { token: 'abc' })).toBeNull();
    const oauth = { ...cfg, auth: 'oauth' as const };
    expect(checkRemoteMcpInput(oauth, {})).toBeNull();
    expect(checkRemoteMcpInput(oauth, { oauthClientSecret: 's3cr3t' })).toEqual({
      'config.oauthClientId': ['A client secret needs the client ID it belongs to'],
    });
    expect(
      checkRemoteMcpInput({ ...oauth, oauthClientId: 'client' }, { oauthClientSecret: 's3cr3t' }),
    ).toBeNull();
  });

  it('allows plain http for token authentication only', () => {
    expect(remoteMcpConnector.allowPlainHttp).toBe(true);
    const cfg = remoteMcpConfigSchema.parse({ baseUrl: 'http://10.0.0.5:8080/mcp' });
    expect(checkRemoteMcpInput(cfg, { token: 'abc' })).toBeNull();
    expect(checkRemoteMcpInput({ ...cfg, auth: 'oauth' }, {})).toEqual({
      'config.baseUrl': ['OAuth needs an https:// URL'],
    });
  });
});
