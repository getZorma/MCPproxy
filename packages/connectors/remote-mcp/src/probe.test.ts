import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { createTestCertificates } from '@zorma/connector-sdk/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { RemoteMcpClient } from './client.ts';
import { remoteMcpConnector } from './index.ts';
import {
  createFakeRemoteClient,
  FAKE_MCP_TOKEN,
  FakeAccessTokenSource,
  startFakeRemoteMcp,
} from './testing.ts';
import type { FakeRemoteMcp } from './testing.ts';

let fake: FakeRemoteMcp;
const clients: RemoteMcpClient[] = [];
const signal = () => new AbortController().signal;

beforeAll(async () => {
  fake = await startFakeRemoteMcp();
});
afterAll(async () => {
  await fake.close();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  fake.requests.length = 0;
  fake.responseMode = 'json';
  fake.tokens.clear();
  fake.tokens.add(FAKE_MCP_TOKEN);
});

function client(...args: Parameters<typeof createFakeRemoteClient>): RemoteMcpClient {
  const c = createFakeRemoteClient(...args);
  clients.push(c);
  return c;
}

describe('connection test', () => {
  for (const mode of ['json', 'sse'] as const) {
    it(`completes the handshake and counts the tools (${mode} answers)`, async () => {
      fake.responseMode = mode;
      const result = await remoteMcpConnector.testConnection(client(fake), signal());
      expect(result).toMatchObject({
        ok: true,
        version: '1.2.3',
        facts: {
          auth: 'token',
          server_name: 'fake-remote-mcp',
          server_version: '1.2.3',
          protocol_version: '2025-11-25',
          tools: 3,
        },
      });
      expect(result.steps?.map((s) => [s.name, s.status])).toEqual([
        ['initialize', 'ok'],
        ['tools', 'ok'],
      ]);
      expect(result.message).toContain('fake-remote-mcp 1.2.3');
      expect(result.certificate?.fingerprintSha256).toBe(fake.fingerprintSha256);
      // The session the probe opened was ended, and later requests carried it.
      expect(fake.sessions.size).toBe(0);
      const methods = fake.requests.map((r) => r.method);
      expect(methods.at(-1)).toBe('DELETE');
      const list = fake.received({ rpcMethod: 'tools/list' })[0]!;
      expect(list.headers['mcp-session-id']).toBeDefined();
      expect(list.headers['mcp-protocol-version']).toBe('2025-11-25');
    });
  }

  it('reports a rejected credential as an auth failure', async () => {
    const result = await remoteMcpConnector.testConnection(
      client(fake, {
        mode: 'token',
        headerName: 'Authorization',
        headerScheme: 'Bearer',
        token: 'wrong',
      }),
      signal(),
    );
    expect(result).toMatchObject({ ok: false, kind: 'auth' });
    expect(result.message).toContain('401');
    expect(result.message).not.toContain('wrong');
  });

  it('maps 403 to auth and other statuses to unexpected', async () => {
    fake.inject({ rpcMethod: 'initialize', status: 403, body: 'nope' });
    expect(await remoteMcpConnector.testConnection(client(fake), signal())).toMatchObject({
      ok: false,
      kind: 'auth',
    });
    fake.inject({ rpcMethod: 'initialize', status: 404 });
    const missing = await remoteMcpConnector.testConnection(client(fake), signal());
    expect(missing).toMatchObject({ ok: false, kind: 'unexpected' });
    expect(missing.message).toMatch(/no MCP endpoint/);
    fake.inject({
      rpcMethod: 'initialize',
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: '<html></html>',
    });
    expect(await remoteMcpConnector.testConnection(client(fake), signal())).toMatchObject({
      ok: false,
      kind: 'unexpected',
      message: 'The server did not answer like an MCP server.',
    });
  });

  it('refuses redirects', async () => {
    fake.inject({
      rpcMethod: 'initialize',
      status: 307,
      headers: { location: 'https://elsewhere.example.com/' },
    });
    const result = await remoteMcpConnector.testConnection(client(fake), signal());
    expect(result).toMatchObject({ ok: false, kind: 'unexpected' });
    expect(result.message).toMatch(/redirect/);
  });

  it('passes even when the tool list fails, with a warning', async () => {
    fake.inject({ rpcMethod: 'tools/list', status: 500, body: 'boom' });
    const result = await remoteMcpConnector.testConnection(client(fake), signal());
    expect(result.ok).toBe(true);
    expect(result.facts?.tools).toBeNull();
    expect(result.warnings?.map((w) => w.code)).toContain('tools_unavailable');
  });

  it('reports TLS failures with the presented certificate', async () => {
    const result = await remoteMcpConnector.testConnection(
      client(fake, undefined, { mode: 'system' }),
      signal(),
    );
    expect(result).toMatchObject({
      ok: false,
      kind: 'tls',
      observedFingerprintSha256: fake.fingerprintSha256,
    });
  });

  it('warns about disabled TLS verification', async () => {
    const result = await remoteMcpConnector.testConnection(
      client(fake, undefined, { mode: 'insecure' }),
      signal(),
    );
    expect(result.ok).toBe(true);
    expect(result.warnings?.map((w) => w.code)).toContain('tls_insecure');
  });

  it('warns about plain http instead of TLS', async () => {
    const plain = await startFakeRemoteMcp({ plainHttp: true });
    try {
      const result = await remoteMcpConnector.testConnection(
        client(plain, undefined, { mode: 'insecure' }),
        signal(),
      );
      expect(result.ok).toBe(true);
      const codes = result.warnings?.map((w) => w.code);
      expect(codes).toContain('plain_http');
      expect(codes).not.toContain('tls_insecure');
    } finally {
      await plain.close();
    }
  });

  it('reports an https URL on a plain http port as a network failure, not a certificate one', async () => {
    const plain = await startFakeRemoteMcp({ plainHttp: true });
    try {
      const { RemoteMcpClient } = await import('./client.ts');
      const c = new RemoteMcpClient({
        endpoint: plain.url.replace(/^http:/, 'https:'),
        tls: { mode: 'insecure' },
        auth: { mode: 'token', headerName: 'Authorization', headerScheme: 'Bearer', token: 'x' },
      });
      clients.push(c);
      const result = await remoteMcpConnector.testConnection(c, signal());
      expect(result).toMatchObject({ ok: false, kind: 'network' });
      expect(result.message).toMatch(
        /does not speak TLS on this port \(ERR_SSL_WRONG_VERSION_NUMBER\)/,
      );
      expect(result.message).toMatch(/http:\/\//);
      expect(plain.requests).toHaveLength(0);
    } finally {
      await plain.close();
    }
  });

  it('reports refused target addresses as network failures', async () => {
    const refused = client(fake, undefined, { ...fake.tls(), targets: 'public' });
    const guarded = await remoteMcpConnector.testConnection(refused, signal());
    expect(guarded).toMatchObject({ ok: false, kind: 'network' });
    expect(guarded.message).toMatch(/not allowed or could not be resolved/);
    expect(fake.requests).toHaveLength(0);
  });

  it('times out when the server does not answer', async () => {
    const certs = createTestCertificates();
    const silent = createServer({ cert: certs.leaf.certPem, key: certs.leaf.keyPem }, () => {});
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    try {
      const { RemoteMcpClient } = await import('./client.ts');
      const c = new RemoteMcpClient({
        endpoint: `https://127.0.0.1:${(silent.address() as AddressInfo).port}/mcp`,
        tls: { mode: 'custom_ca', caPem: certs.ca.certPem },
        auth: { mode: 'token', headerName: 'Authorization', headerScheme: 'Bearer', token: 'x' },
      });
      clients.push(c);
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 100);
      const result = await remoteMcpConnector.testConnection(c, ac.signal);
      expect(result).toMatchObject({ ok: false, kind: 'timeout' });
    } finally {
      silent.closeAllConnections();
      await new Promise((resolve) => silent.close(resolve));
    }
  });
});

describe('connection test in OAuth mode', () => {
  it('without a token source: a 401 counts as reachable, authorize later', async () => {
    const result = await remoteMcpConnector.testConnection(
      client(fake, { mode: 'oauth' }),
      signal(),
    );
    expect(result).toMatchObject({
      ok: true,
      facts: { auth: 'oauth', authorization: 'required' },
    });
    expect(result.warnings?.map((w) => w.code)).toContain('authorization_pending');
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.headers.authorization).toBeUndefined();
  });

  it('without a token source: other errors fail', async () => {
    fake.inject({ status: 404 });
    const result = await remoteMcpConnector.testConnection(
      client(fake, { mode: 'oauth' }),
      signal(),
    );
    expect(result).toMatchObject({ ok: false, kind: 'unexpected' });
  });

  it('with a token source: runs the full handshake', async () => {
    fake.tokens.add('oauth-access');
    const source = new FakeAccessTokenSource(['oauth-access']);
    const result = await remoteMcpConnector.testConnection(
      client(fake, { mode: 'oauth', accessTokens: source }),
      signal(),
    );
    expect(result).toMatchObject({ ok: true, facts: { auth: 'oauth', tools: 3 } });
  });

  it('with a token source that needs authorization: auth failure', async () => {
    const source = new FakeAccessTokenSource([], 'not_authorized');
    const result = await remoteMcpConnector.testConnection(
      client(fake, { mode: 'oauth', accessTokens: source }),
      signal(),
    );
    expect(result).toMatchObject({
      ok: false,
      kind: 'auth',
      message: 'The server has not been authorized yet',
    });
  });
});
