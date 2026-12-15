import { isUpstreamAuthorizationRequired, isUpstreamError } from '@zorma/connector-sdk';
import type { PassthroughRequest, PassthroughResponse } from '@zorma/connector-sdk';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { RemoteMcpClient } from './client.ts';
import { remoteMcpConnector } from './index.ts';
import {
  createFakeRemoteClient,
  FAKE_MCP_TOKEN,
  FakeAccessTokenSource,
  fakeRemoteInstance,
  startFakeRemoteMcp,
} from './testing.ts';
import type { FakeRemoteMcp } from './testing.ts';

let fake: FakeRemoteMcp;
const clients: RemoteMcpClient[] = [];

beforeAll(async () => {
  fake = await startFakeRemoteMcp();
});
afterAll(async () => {
  await fake.close();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  fake.requests.length = 0;
  fake.tokens.clear();
  fake.tokens.add(FAKE_MCP_TOKEN);
});

function track(client: RemoteMcpClient): RemoteMcpClient {
  clients.push(client);
  return client;
}

const encoder = new TextEncoder();

function post(message: unknown, headers: Record<string, string> = {}): PassthroughRequest {
  return {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...headers,
    },
    body: encoder.encode(JSON.stringify(message)),
    signal: new AbortController().signal,
  };
}

async function text(res: PassthroughResponse): Promise<string> {
  return res.body ? new Response(res.body).text() : '';
}

const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };

describe('token mode', () => {
  it('sends the token in the default header and removes caller credentials', async () => {
    const client = track(createFakeRemoteClient(fake));
    const res = await client.forward(
      post(ping, {
        authorization: 'Bearer zt_gateway_token',
        cookie: 'session=1',
        'proxy-authorization': 'Basic eDp5',
        'x-forwarded-for': '203.0.113.7',
        'mcp-protocol-version': '2025-06-18',
      }),
    );
    expect(res.status).toBe(200);
    expect(JSON.parse(await text(res))).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
    const seen = fake.requests.at(-1)!.headers;
    expect(seen.authorization).toBe(`Bearer ${FAKE_MCP_TOKEN}`);
    expect(seen.cookie).toBeUndefined();
    expect(seen['proxy-authorization']).toBeUndefined();
    expect(seen['x-forwarded-for']).toBeUndefined();
    expect(seen['mcp-protocol-version']).toBe('2025-06-18');
    expect(seen['accept-encoding']).toBe('identity');
  });

  it('uses a custom header with or without a scheme, overriding a caller-supplied one', async () => {
    const custom = await startFakeRemoteMcp({ headerName: 'x-api-key', headerScheme: '' });
    try {
      const client = track(
        createFakeRemoteClient(custom, {
          mode: 'token',
          headerName: 'X-API-Key',
          headerScheme: '',
          token: FAKE_MCP_TOKEN,
        }),
      );
      // The gateway's allow-list never lets x-api-key through; pass it anyway to show the
      // client overwrites rather than appends.
      const res = await client.forward(post(ping, { 'x-api-key': 'caller-value' }));
      expect(res.status).toBe(200);
      await text(res);
      expect(custom.requests.at(-1)!.headers['x-api-key']).toBe(FAKE_MCP_TOKEN);
      expect(custom.requests.at(-1)!.headers.authorization).toBeUndefined();
    } finally {
      await custom.close();
    }
  });

  it('returns upstream error statuses as answers', async () => {
    const client = track(
      createFakeRemoteClient(fake, {
        mode: 'token',
        headerName: 'Authorization',
        headerScheme: 'Bearer',
        token: 'wrong-token',
      }),
    );
    const res = await client.forward(post(ping));
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain('resource_metadata');
    await text(res);
  });

  it('forwards the body byte for byte', async () => {
    const client = track(createFakeRemoteClient(fake));
    const raw = '{ "jsonrpc" : "2.0",   "id": 7, "method": "ping" }';
    const res = await client.forward({ ...post(ping), body: encoder.encode(raw) });
    await text(res);
    expect(fake.requests.at(-1)!.body).toBe(raw);
  });

  it('refuses invalid credentials and header settings when built', () => {
    const base = { endpoint: fake.url, tls: fake.tls() };
    expect(
      () =>
        new RemoteMcpClient({
          ...base,
          auth: { mode: 'token', headerName: 'Authorization', headerScheme: 'Bearer', token: '' },
        }),
    ).toThrow(/token/);
    expect(
      () =>
        new RemoteMcpClient({
          ...base,
          auth: {
            mode: 'token',
            headerName: 'Authorization',
            headerScheme: 'Bearer',
            token: 'a\r\nX-Injected: 1',
          },
        }),
    ).toThrow(/token/);
    expect(
      () =>
        new RemoteMcpClient({
          ...base,
          auth: { mode: 'token', headerName: 'Host', headerScheme: '', token: 'abc' },
        }),
    ).toThrow(/header name/);
    expect(
      () =>
        new RemoteMcpClient({
          endpoint: 'http://127.0.0.1/mcp',
          tls: fake.tls(),
          auth: { mode: 'oauth' },
        }),
    ).toThrow(/https/);
  });

  it('is built by the connector from config and secrets', async () => {
    const { config, secrets, tls } = fakeRemoteInstance(fake);
    const client = track(await remoteMcpConnector.createClient(config, secrets, tls));
    const res = await client.forward(post(ping));
    expect(res.status).toBe(200);
    await text(res);
    await remoteMcpConnector.disposeClient!(client);
  });
});

describe('OAuth mode', () => {
  it('sends the access token and renews it once after a 401', async () => {
    fake.tokens.clear();
    fake.tokens.add('access-2');
    const source = new FakeAccessTokenSource(['access-1', 'access-2']);
    const client = track(createFakeRemoteClient(fake, { mode: 'oauth', accessTokens: source }));
    const res = await client.forward(post(ping));
    expect(res.status).toBe(200);
    await text(res);
    expect(source.calls).toEqual([{ rejected: undefined }, { rejected: 'access-1' }]);
    expect(fake.requests.map((r) => r.headers.authorization)).toEqual([
      'Bearer access-1',
      'Bearer access-2',
    ]);
    // The retried request carried the same body.
    expect(fake.requests[0]!.body).toBe(fake.requests[1]!.body);
  });

  it('retries only once and then returns the 401', async () => {
    fake.tokens.clear();
    const source = new FakeAccessTokenSource(['access-1', 'access-2', 'access-3']);
    const client = track(createFakeRemoteClient(fake, { mode: 'oauth', accessTokens: source }));
    const res = await client.forward(post(ping));
    expect(res.status).toBe(401);
    await text(res);
    expect(fake.requests).toHaveLength(2);
    expect(source.calls).toHaveLength(2);
  });

  it('reports a missing authorization', async () => {
    const client = track(createFakeRemoteClient(fake, { mode: 'oauth' }));
    const err = await client.forward(post(ping)).catch((e: unknown) => e);
    expect(isUpstreamAuthorizationRequired(err)).toBe(true);
    const source = new FakeAccessTokenSource([], 'reauthorization_required');
    const withSource = track(createFakeRemoteClient(fake, { mode: 'oauth', accessTokens: source }));
    const err2 = await withSource.forward(post(ping)).catch((e: unknown) => e);
    expect(isUpstreamAuthorizationRequired(err2)).toBe(true);
    expect((err2 as Error).message).toMatch(/authorize it again/);
    expect(fake.requests).toHaveLength(0);
  });

  it('is built with the runtime token source', async () => {
    fake.tokens.add('rt-token');
    const { config, secrets, tls } = fakeRemoteInstance(fake, { auth: 'oauth' });
    const source = new FakeAccessTokenSource(['rt-token']);
    const client = track(
      await remoteMcpConnector.createClient(config, {}, tls, { accessTokens: source }),
    );
    expect(secrets.token).toBeDefined();
    const res = await client.forward(post(ping));
    expect(res.status).toBe(200);
    await text(res);
    expect(fake.requests.at(-1)!.headers.authorization).toBe('Bearer rt-token');
  });
});

describe('transport', () => {
  it('streams a GET event stream and ends it on abort', async () => {
    const client = track(createFakeRemoteClient(fake));
    const ac = new AbortController();
    const res = await client.forward({
      method: 'GET',
      headers: { accept: 'text/event-stream' },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream');
    const reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(': stream open\n\n');
    fake.push({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('list_changed');
    ac.abort();
    await expect(reader.read()).rejects.toSatisfy(isUpstreamError);
    await expect.poll(() => fake.openStreams).toBe(0);
  });

  it('applies the target-address policy to every connection', async () => {
    const client = track(
      createFakeRemoteClient(fake, undefined, { ...fake.tls(), targets: 'public' }),
    );
    const err = await client.forward(post(ping)).catch((e: unknown) => e);
    expect(isUpstreamError(err) && err.code).toBe('ADDRESS_NOT_ALLOWED');
    expect(fake.requests).toHaveLength(0);
  });

  it('forwards to a plain http endpoint, where certificate checks cannot apply', async () => {
    const plain = await startFakeRemoteMcp({ plainHttp: true });
    try {
      expect(plain.url).toMatch(/^http:\/\//);
      const client = track(createFakeRemoteClient(plain, undefined, { mode: 'system' }));
      expect(client.plainHttp).toBe(true);
      const res = await client.forward(post(ping));
      expect(res.status).toBe(200);
      expect(plain.received({ rpcMethod: 'ping' })[0]?.headers.authorization).toBe(
        plain.credential(),
      );

      for (const mode of ['pinned', 'custom_ca'] as const) {
        const strict = track(createFakeRemoteClient(plain, undefined, fake.tls(mode)));
        const err = await strict.forward(post(ping)).catch((e: unknown) => e);
        expect(isUpstreamError(err) && err.kind, mode).toBe('tls_config');
      }
      expect(plain.received({ rpcMethod: 'ping' })).toHaveLength(1);
    } finally {
      await plain.close();
    }
  });

  it('refuses OAuth on a plain http endpoint', () => {
    expect(
      () =>
        new RemoteMcpClient({
          endpoint: 'http://127.0.0.1:1/mcp',
          tls: { mode: 'system' },
          auth: { mode: 'oauth' },
        }),
    ).toThrow(/OAuth needs an https/);
  });

  it('enforces the TLS mode', async () => {
    const client = track(createFakeRemoteClient(fake, undefined, { mode: 'system' }));
    const err = await client.forward(post(ping)).catch((e: unknown) => e);
    expect(isUpstreamError(err) && err.kind).toBe('tls');
  });
});
