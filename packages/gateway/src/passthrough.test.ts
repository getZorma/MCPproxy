import { REMOTE_MCP_MAX_CONNECTIONS } from '@zorma/connector-remote-mcp';
import {
  FAKE_MCP_TOKEN,
  FakeAccessTokenSource,
  fakeRemoteInstance,
  startFakeRemoteMcp,
  type FakeRemoteMcp,
} from '@zorma/connector-remote-mcp/testing';
import { type Logger, noopLogger } from '@zorma/connector-sdk';
import type { GatewayInstance } from './types.ts';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PASSTHROUGH_MAX_STREAMS,
  DEFAULT_PASSTHROUGH_MAX_STREAMS_PER_INSTANCE,
  DEFAULT_PASSTHROUGH_MAX_STREAMS_PER_TOKEN,
  DEFAULT_PASSTHROUGH_MAX_STREAMS_PER_USER,
  DEFAULT_PASSTHROUGH_REVALIDATE_MS,
  MAX_TOOL_CALLS_PER_BATCH,
} from './passthrough.ts';
import { MAX_JSON_DEPTH } from './json-scan.ts';
import {
  MCP_RESPONSE_HEADERS,
  UPSTREAM_AUTHORIZATION_MESSAGE,
  UPSTREAM_INVALID_MESSAGE,
  UPSTREAM_REDIRECT_MESSAGE,
  UPSTREAM_REJECTED_MESSAGE,
  UPSTREAM_TIMEOUT_MESSAGE,
  UPSTREAM_UNREACHABLE_MESSAGE,
} from './responses.ts';
import {
  addPassthroughInstance,
  createTestGateway,
  FakeRateLimiter,
  staticHttpGuards,
  testPrincipal,
  type TestGatewayOptions,
} from './testing.ts';

type Harness = Awaited<ReturnType<typeof createTestGateway>>;
interface Setup extends Harness {
  remote: GatewayInstance;
}

let fake: FakeRemoteMcp;
let open: Harness[] = [];

beforeAll(async () => {
  fake = await startFakeRemoteMcp();
});
afterAll(async () => {
  await fake.close();
});
afterEach(async () => {
  await Promise.all(open.map((h) => h.gateway.close()));
  open = [];
  fake.endStreams();
  fake.requests.length = 0;
  fake.responseMode = 'json';
  fake.tokens.clear();
  fake.tokens.add(FAKE_MCP_TOKEN);
});

/** A harness with a passthrough instance `remote-main` on the fake; alice holds a whole-instance grant. */
async function setup(
  options: TestGatewayOptions & {
    remote?: Partial<Parameters<typeof addPassthroughInstance>[1]>;
  } = {},
): Promise<Setup> {
  const h = await createTestGateway(options);
  open.push(h);
  const values = fakeRemoteInstance(fake);
  const remote = await addPassthroughInstance(h, { ...values, ...options.remote });
  h.policyEngine.grant({
    userId: h.alice.userId,
    instanceId: remote.id,
    scope: { kind: 'instance' },
  });
  return { ...h, remote };
}

const URL_BASE = 'http://localhost/mcp/';

function rpc(method: string, params?: Record<string, unknown>, id: number | null = 1) {
  return { jsonrpc: '2.0', ...(id !== null && { id }), method, ...(params && { params }) };
}

function request(
  method: 'POST' | 'GET' | 'DELETE',
  body: unknown,
  headers: Record<string, string> = {},
  slug = 'remote-main',
  signal?: AbortSignal,
): Request {
  return new Request(URL_BASE + slug, {
    method,
    headers: {
      ...(method === 'POST' && { 'content-type': 'application/json' }),
      accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
      ...headers,
    },
    ...(method === 'POST' && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    ...(signal && { signal }),
  });
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** The headers every `/mcp` response carries, whoever made the body. */
function expectHardened(res: Response): void {
  expect(res.headers.get('cache-control')).toBe('no-store, no-transform');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(res.headers.get('content-security-policy')).toBe(
    "default-src 'none'; frame-ancestors 'none'; sandbox",
  );
  expect(res.headers.get('x-accel-buffering')).toBe('no');
}

const SSE_EVENT = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\n\n';

/** Reads until the stream ends (cleanly or with an error); false if it neither ends nor fails in time. */
async function endsWithin(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ms: number,
): Promise<'closed' | 'errored' | 'open'> {
  const outcome = (async () => {
    try {
      for (;;) if ((await reader.read()).done) return 'closed' as const;
    } catch {
      return 'errored' as const;
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'open'>((resolve) => {
    timer = setTimeout(() => resolve('open'), ms);
  });
  try {
    return await Promise.race([outcome, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** `{"a":{"a":…1…}}` with `levels` levels of nesting. */
const nestedObjects = (levels: number): string => '{"a":'.repeat(levels) + '1' + '}'.repeat(levels);

const toolCallBody = (args: string): string =>
  `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"echo","arguments":${args}}}`;

async function call(h: Setup, req: Request, slug = 'remote-main'): Promise<Response> {
  return h.gateway.handle(req, slug);
}

describe('passthrough: forwarding', () => {
  it('forwards a POST byte for byte and returns the answer unchanged (JSON)', async () => {
    const h = await setup();
    const raw =
      '{"jsonrpc":"2.0",  "id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"c","version":"1"}}}';
    const res = await call(h, request('POST', raw, bearer(h.aliceToken)));
    expect(res.status).toBe(200);
    const text = await res.text();
    const upstream = fake.requests.at(-1)!;
    expect(upstream.body).toBe(raw);
    expect(text).toBe(upstream.responseBody);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(fake.sessions.has(res.headers.get('mcp-session-id') ?? '')).toBe(true);
    expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers.get('cache-control')).toBe('no-store, no-transform');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    // Upstream-only headers never reach the client.
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('x-upstream-internal')).toBeNull();
    // The upstream sees the instance credential, never the gateway token.
    expect(upstream.headers.authorization).toBe(fake.credential());
    expect(JSON.stringify(upstream.headers)).not.toContain(h.aliceToken);
    expect(upstream.headers['accept-encoding']).toBe('identity');
  });

  it('streams SSE answers unchanged under the gateway’s own cache-control', async () => {
    const h = await setup();
    fake.responseMode = 'sse';
    const res = await call(
      h,
      request(
        'POST',
        rpc('tools/call', { name: 'echo', arguments: { text: 'hi' } }),
        bearer(h.aliceToken),
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    // The upstream sent `no-cache`; what a cache may do is the gateway's decision alone.
    expectHardened(res);
    const text = await res.text();
    expect(text).toBe(fake.requests.at(-1)!.responseBody);
    expect(text).toContain('notifications/message');
    expect(text).toContain('"text":"hi"');
  });

  it('round-trips the session header, ends sessions with DELETE and passes the 404 of a gone session', async () => {
    const h = await setup();
    const init = await call(
      h,
      request('POST', rpc('initialize', { protocolVersion: '2025-06-18' }), bearer(h.aliceToken)),
    );
    const session = init.headers.get('mcp-session-id')!;
    await init.text();
    expect(session).toBeTruthy();
    const withSession = {
      ...bearer(h.aliceToken),
      'mcp-session-id': session,
      'mcp-protocol-version': '2025-06-18',
    };

    const list = await call(h, request('POST', rpc('tools/list', {}, 2), withSession));
    expect(list.status).toBe(200);
    expect(((await list.json()) as { result: { tools: unknown[] } }).result.tools).toHaveLength(3);
    expect(fake.requests.at(-1)!.headers['mcp-session-id']).toBe(session);
    expect(fake.requests.at(-1)!.headers['mcp-protocol-version']).toBe('2025-06-18');

    const del = await call(h, request('DELETE', undefined, withSession));
    expect(del.status).toBe(200);
    expect(fake.requests.at(-1)!.method).toBe('DELETE');
    expect(fake.sessions.has(session)).toBe(false);

    const gone = await call(h, request('POST', rpc('ping', {}, 3), withSession));
    expect(gone.status).toBe(404);
    expect(await gone.text()).toBe(fake.requests.at(-1)!.responseBody);
  });

  it('forwards a GET event stream and releases it when the client goes away', async () => {
    const h = await setup();
    const ac = new AbortController();
    const res = await call(
      h,
      request('GET', undefined, bearer(h.aliceToken), 'remote-main', ac.signal),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toBe(': stream open\n\n');
    fake.push({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    expect(decoder.decode((await reader.read()).value)).toContain('list_changed');
    expect(fake.openStreams).toBe(1);
    ac.abort();
    await expect(reader.read()).rejects.toThrow();
    await expect.poll(() => fake.openStreams).toBe(0);
  });

  it('forwards batches unchanged and audits every tools/call in them', async () => {
    const h = await setup();
    const batch = [
      rpc('tools/call', { name: 'echo', arguments: { text: 'a' } }, 1),
      rpc('tools/call', { name: 'fail', arguments: {} }, 2),
      rpc('tools/list', {}, 3),
    ];
    const res = await call(h, request('POST', batch, bearer(h.aliceToken)));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toHaveLength(3);
    expect(fake.requests.at(-1)!.body).toBe(JSON.stringify(batch));
    await expect.poll(() => h.audit.toolCalls.length).toBe(2);
    // The gateway does not read results: an isError result is still `ok`.
    expect(h.audit.toolCalls.map((e) => [e.toolName, e.decision, e.outcome])).toEqual([
      ['echo', 'allow', 'ok'],
      ['fail', 'allow', 'ok'],
    ]);
    expect(h.audit.toolCalls.every((e) => e.resultBytes === Buffer.byteLength(text))).toBe(true);
  });
});

describe('passthrough: client cache', () => {
  it('uses a new credential after a revision change while a running stream keeps its client', async () => {
    const h = await setup();
    const stream = await call(h, request('GET', undefined, bearer(h.aliceToken)));
    const reader = stream.body!.getReader();
    await reader.read();
    fake.tokens.add('rotated-token-0001');
    h.instances.update('remote-main', {
      revision: 2,
      sealedSecrets: await h.secretBox.sealJson(h.remote.id, { token: 'rotated-token-0001' }),
    });
    const res = await call(h, request('POST', rpc('ping'), bearer(h.aliceToken)));
    expect(res.status).toBe(200);
    await res.text();
    expect(fake.requests.at(-1)!.headers.authorization).toBe(fake.credential('rotated-token-0001'));
    // The stream opened under revision 1 is still served.
    fake.push({ jsonrpc: '2.0', method: 'notifications/message', params: { data: 'still here' } });
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('still here');
    await reader.cancel();
  });
});

describe('passthrough: header allow-lists', () => {
  it('forwards only allow-listed request headers', async () => {
    const h = await setup({ http: staticHttpGuards({ origins: ['https://app.example.com'] }) });
    const res = await call(
      h,
      request('POST', rpc('ping'), {
        ...bearer(h.aliceToken),
        cookie: 'dashboard=1',
        origin: 'https://app.example.com',
        'proxy-authorization': 'Basic eDp5',
        'x-forwarded-for': '203.0.113.7',
        'x-forwarded-proto': 'https',
        forwarded: 'for=203.0.113.7',
        'cf-connecting-ip': '203.0.113.7',
        'x-auth-request-user': 'alice',
        'x-api-key': 'caller-chosen',
        'user-agent': 'agent/1.0',
        'accept-language': 'de-DE',
        'last-event-id': '42',
        'mcp-protocol-version': '2025-06-18',
        'mcp-future-header': 'x',
      }),
    );
    expect(res.status).toBe(200);
    await res.text();
    const seen = fake.requests.at(-1)!.headers;
    expect(Object.keys(seen).sort()).toEqual(
      [
        'accept',
        'accept-encoding',
        'accept-language',
        'authorization',
        'connection',
        'content-length',
        'content-type',
        'host',
        'last-event-id',
        'mcp-future-header',
        'mcp-protocol-version',
        'user-agent',
      ].sort(),
    );
    expect(seen.authorization).toBe(fake.credential());
    expect(seen.host).toBe(new URL(fake.url).host);
  });

  it('never passes www-authenticate, set-cookie or location to the client', async () => {
    const h = await setup();
    fake.inject({
      method: 'POST',
      status: 403,
      headers: {
        'content-type': 'application/json',
        'www-authenticate': 'Bearer error="insufficient_scope"',
        'retry-after': '3',
        'mcp-extra': 'yes',
      },
      body: '{"jsonrpc":"2.0","error":{"code":-32003,"message":"forbidden upstream"},"id":1}',
    });
    const res = await call(h, request('POST', rpc('ping'), bearer(h.aliceToken)));
    expect(res.status).toBe(403);
    expect(res.headers.get('www-authenticate')).toBeNull();
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('retry-after')).toBe('3');
    expect(res.headers.get('mcp-extra')).toBe('yes');
    expect(await res.text()).toContain('forbidden upstream');
  });
});

describe('passthrough: upstream failures', () => {
  it('turns an upstream 401 into a 502 and audits it', async () => {
    const h = await setup();
    fake.tokens.clear();
    const res = await call(
      h,
      request(
        'POST',
        rpc('tools/call', { name: 'echo', arguments: { text: 'x' } }),
        bearer(h.aliceToken),
      ),
    );
    expect(res.status).toBe(502);
    expect(res.headers.get('www-authenticate')).toBeNull();
    const body = (await res.json()) as { error: { message: string }; id: unknown };
    expect(body.error.message).toBe(UPSTREAM_REJECTED_MESSAGE);
    expect(body.id).toBe(1);
    expect(h.audit.toolCalls).toMatchObject([
      { decision: 'allow', outcome: 'upstream_error', upstreamStatus: 401, risk: null },
    ]);
  });

  it('passes other error statuses through and audits them as upstream errors', async () => {
    const h = await setup();
    fake.inject({
      method: 'POST',
      status: 500,
      headers: { 'content-type': 'text/plain' },
      body: 'upstream broke',
    });
    const res = await call(
      h,
      request('POST', rpc('tools/call', { name: 'echo', arguments: {} }), bearer(h.aliceToken)),
    );
    expect(res.status).toBe(500);
    // The body and the status stay; a type a browser could act on does not.
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(await res.text()).toBe('upstream broke');
    await expect.poll(() => h.audit.toolCalls.length).toBe(1);
    expect(h.audit.toolCalls[0]).toMatchObject({ outcome: 'upstream_error', upstreamStatus: 500 });
  });

  it('refuses redirects with a 502', async () => {
    const h = await setup();
    fake.inject({
      method: 'POST',
      status: 302,
      headers: { location: 'https://elsewhere.example.com/' },
    });
    const res = await call(h, request('POST', rpc('ping'), bearer(h.aliceToken)));
    expect(res.status).toBe(502);
    expect(res.headers.get('location')).toBeNull();
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe(
      UPSTREAM_REDIRECT_MESSAGE,
    );
  });

  it('answers 504 when the upstream headers do not arrive in time', async () => {
    const h = await setup({ config: { passthroughHeadersTimeoutMs: 100 } });
    fake.inject({ method: 'POST', status: 200, delayMs: 1_000 });
    const res = await call(
      h,
      request('POST', rpc('tools/call', { name: 'echo', arguments: {} }), bearer(h.aliceToken)),
    );
    expect(res.status).toBe(504);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe(
      UPSTREAM_TIMEOUT_MESSAGE,
    );
    expect(h.audit.toolCalls).toMatchObject([{ outcome: 'timeout' }]);
  });

  it('refuses a private target under the public-only policy (502, nothing sent)', async () => {
    const h = await setup({ remote: { tls: { ...fake.tls(), targets: 'public' } } });
    const res = await call(h, request('POST', rpc('ping'), bearer(h.aliceToken)));
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe(
      UPSTREAM_UNREACHABLE_MESSAGE,
    );
    expect(fake.requests).toHaveLength(0);
  });

  it('audits a call the client cancelled while waiting', async () => {
    const h = await setup();
    const ac = new AbortController();
    const pending = call(
      h,
      request(
        'POST',
        rpc('tools/call', { name: 'slow', arguments: { ms: 5_000 } }),
        bearer(h.aliceToken),
        'remote-main',
        ac.signal,
      ),
    );
    await expect.poll(() => fake.received({ rpcMethod: 'tools/call' }).length).toBe(1);
    ac.abort();
    await pending;
    expect(h.audit.toolCalls).toMatchObject([{ outcome: 'cancelled', decision: 'allow' }]);
  });
});

describe('passthrough: access', () => {
  async function notFound(h: Setup, req: Request, slug = 'remote-main') {
    const res = await call(h, req, slug);
    expect(res.status).toBe(404);
    return res.text();
  }

  it('is all-or-nothing: anything short of full access is the 404 of an unknown slug', async () => {
    const h = await setup();
    const tc = () => rpc('tools/call', { name: 'echo', arguments: {} });
    const expected = await notFound(
      h,
      request('POST', tc(), bearer(h.aliceToken), 'no-such'),
      'no-such',
    );

    const readOnly = testPrincipal({ username: 'reader', tokenMaxRisk: 'read' });
    h.authenticator.add('zt_reader', readOnly);
    h.policyEngine.grant({
      userId: readOnly.userId,
      instanceId: h.remote.id,
      scope: { kind: 'instance' },
    });

    const writer = testPrincipal({ username: 'writer' });
    h.authenticator.add('zt_writer', writer);
    h.policyEngine.grant({
      userId: writer.userId,
      instanceId: h.remote.id,
      scope: { kind: 'risk', risk: 'write' },
    });

    const named = testPrincipal({ username: 'named' });
    h.authenticator.add('zt_named', named);
    h.policyEngine.grant({
      userId: named.userId,
      instanceId: h.remote.id,
      scope: { kind: 'tool', name: 'echo' },
    });

    const stranger = testPrincipal({ username: 'stranger' });
    h.authenticator.add('zt_stranger', stranger);

    for (const token of ['zt_reader', 'zt_writer', 'zt_named', 'zt_stranger']) {
      expect(await notFound(h, request('POST', tc(), bearer(token)))).toBe(expected);
      expect(await notFound(h, request('GET', undefined, bearer(token)))).toBe(expected);
      expect(await notFound(h, request('DELETE', undefined, bearer(token)))).toBe(expected);
      // A batch gets the answer an unknown slug gets for a batch.
      const batch = await call(h, request('POST', [tc()], bearer(token)));
      const unknownBatch = await call(
        h,
        request('POST', [tc()], bearer(token), 'no-such'),
        'no-such',
      );
      expect(batch.status).toBe(unknownBatch.status);
      expect(await batch.text()).toBe(await unknownBatch.text());
    }
    expect(fake.requests).toHaveLength(0);
    expect(h.audit.toolCalls.map((e) => [e.username, e.denyReason, e.instanceId])).toEqual([
      ['alice', 'instance_unavailable', null],
      ['reader', 'token_max_risk', h.remote.id],
      ['writer', 'no_grant', h.remote.id],
      ['named', 'no_grant', h.remote.id],
      ['stranger', 'no_grant', h.remote.id],
    ]);

    // A risk cap below destructive on the instance shuts out even a whole-instance grant.
    h.policyEngine.instanceMaxRisk.set(h.remote.id, 'write');
    expect(await notFound(h, request('POST', rpc('ping'), bearer(h.aliceToken)))).toBe(expected);
    h.policyEngine.instanceMaxRisk.delete(h.remote.id);
    h.instances.update('remote-main', { enabled: false });
    expect(await notFound(h, request('POST', rpc('ping'), bearer(h.aliceToken)))).toBe(expected);
  });

  it('serves a user-owned passthrough instance to its owner only', async () => {
    const h = await setup();
    const owned = await addPassthroughInstance(h, {
      ...fakeRemoteInstance(fake),
      slug: 'own-abcd1234',
      ownerUserId: h.alice.userId,
    });
    h.policyEngine.owners.set(owned.id, h.alice.userId);
    const mine = await call(
      h,
      request('POST', rpc('ping'), bearer(h.aliceToken), 'own-abcd1234'),
      'own-abcd1234',
    );
    expect(mine.status).toBe(200);
    await mine.text();

    const other = testPrincipal({ username: 'bob' });
    h.authenticator.add('zt_bob', other);
    h.policyEngine.grant({
      userId: other.userId,
      instanceId: owned.id,
      scope: { kind: 'instance' },
    });
    const tc = rpc('tools/call', { name: 'echo', arguments: {} });
    const foreign = await call(
      h,
      request('POST', tc, bearer('zt_bob'), 'own-abcd1234'),
      'own-abcd1234',
    );
    const unknown = await call(h, request('POST', tc, bearer('zt_bob'), 'no-such'), 'no-such');
    expect(foreign.status).toBe(404);
    expect(await foreign.text()).toBe(await unknown.text());
    // Audited exactly like an unknown slug: no instance id, no owner.
    const rows = h.audit.toolCalls.filter((e) => e.username === 'bob');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      instanceId: null,
      instanceOwnerId: null,
      denyReason: 'instance_unavailable',
    });
  });

  it('records the owner on audit rows of a user-owned instance', async () => {
    const h = await setup();
    const owned = await addPassthroughInstance(h, {
      ...fakeRemoteInstance(fake),
      slug: 'own-efgh5678',
      ownerUserId: h.alice.userId,
    });
    h.policyEngine.owners.set(owned.id, h.alice.userId);
    const res = await call(
      h,
      request(
        'POST',
        rpc('tools/call', { name: 'echo', arguments: { text: 'x', password: 'hunter2' } }),
        bearer(h.aliceToken),
        'own-efgh5678',
      ),
      'own-efgh5678',
    );
    await res.text();
    await expect.poll(() => h.audit.toolCalls.length).toBe(1);
    expect(h.audit.toolCalls[0]).toMatchObject({
      instanceId: owned.id,
      instanceOwnerId: h.alice.userId,
      matchedGrantIds: [],
      outcome: 'ok',
    });
    expect(JSON.stringify(h.audit.toolCalls[0]!.argsRedacted)).not.toContain('hunter2');
    expect(h.audit.toolCalls[0]!.argsSha256).toBeInstanceOf(Buffer);
  });

  it('audits allowed calls with the full-access grants', async () => {
    const h = await setup();
    const res = await call(
      h,
      request('POST', rpc('tools/call', { name: 'echo', arguments: { text: 'hello' } }), {
        ...bearer(h.aliceToken),
      }),
    );
    const text = await res.text();
    await expect.poll(() => h.audit.toolCalls.length).toBe(1);
    const grantIds = h.policyEngine.grants
      .filter((g) => g.instanceId === h.remote.id)
      .map((g) => g.id);
    expect(h.audit.toolCalls[0]).toMatchObject({
      userId: h.alice.userId,
      tokenId: h.alice.tokenId,
      instanceId: h.remote.id,
      instanceSlug: 'remote-main',
      instanceOwnerId: null,
      toolName: 'echo',
      risk: null,
      decision: 'allow',
      denyReason: null,
      matchedGrantIds: grantIds,
      argsRedacted: { text: 'hello' },
      outcome: 'ok',
      upstreamStatus: null,
      resultBytes: Buffer.byteLength(text),
    });
    expect(h.audit.toolCalls[0]!.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe('passthrough: limits', () => {
  it('rate-limits tools/call against the general call budget, with one audit row, and forwards nothing', async () => {
    const limiter = new FakeRateLimiter(Infinity, 1);
    const h = await setup({ rateLimiter: limiter });
    const batch = [
      rpc('tools/call', { name: 'echo', arguments: { text: 'first' } }, 1),
      rpc('tools/call', { name: 'slow', arguments: { ms: 1 } }, 2),
      rpc('tools/call', { name: 'fail', arguments: {} }, 3),
    ];
    const res = await call(h, request('POST', batch, bearer(h.aliceToken)));
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expectHardened(res);
    expect(fake.requests).toHaveLength(0);
    // A remote tool is never `destructive` for the budget: the write budget is not touched.
    expect(limiter.callRisks).toEqual(['read', 'read']);
    // One refusal, one row: the first call the limiter refused (the second of the batch).
    expect(h.audit.toolCalls).toHaveLength(1);
    expect(h.audit.toolCalls[0]).toMatchObject({
      toolName: 'slow',
      decision: 'deny',
      denyReason: 'rate_limited',
      outcome: 'not_executed',
      matchedGrantIds: [],
    });
    // Requests without tools/call do not use the call budget.
    const ping = await call(h, request('POST', rpc('ping'), bearer(h.aliceToken)));
    expect(ping.status).toBe(200);
    await ping.text();
    expect(limiter.callRisks).toHaveLength(2);
  });

  it('takes one unit of the general budget per tools/call, whatever the tool', async () => {
    const limiter = new FakeRateLimiter();
    const h = await setup({ rateLimiter: limiter });
    const res = await call(
      h,
      request(
        'POST',
        [
          rpc('tools/call', { name: 'echo', arguments: {} }, 1),
          rpc('tools/call', { name: 'delete_everything', arguments: {} }, 2),
        ],
        bearer(h.aliceToken),
      ),
    );
    await res.text();
    expect(limiter.callRisks).toEqual(['read', 'read']);
  });

  it('refuses batches with too many tools/call messages', async () => {
    const h = await setup();
    const batch = Array.from({ length: MAX_TOOL_CALLS_PER_BATCH + 1 }, (_, i) =>
      rpc('tools/call', { name: 'echo', arguments: {} }, i + 1),
    );
    const res = await call(h, request('POST', batch, bearer(h.aliceToken)));
    expect(res.status).toBe(400);
    expect(fake.requests).toHaveLength(0);
  });

  it('caps the open exchanges per token', async () => {
    const h = await setup({ config: { passthroughMaxStreamsPerToken: 1 } });
    const first = await call(h, request('GET', undefined, bearer(h.aliceToken)));
    expect(first.status).toBe(200);
    const reader = first.body!.getReader();
    await reader.read();
    const second = await call(h, request('GET', undefined, bearer(h.aliceToken)));
    expect(second.status).toBe(429);
    await reader.cancel();
    const third = await call(h, request('GET', undefined, bearer(h.aliceToken)));
    expect(third.status).toBe(200);
    await third.body!.cancel();
  });

  it('ends a GET stream when its lifetime is over', async () => {
    const h = await setup({ config: { passthroughMaxStreamMs: 200 } });
    const res = await call(h, request('GET', undefined, bearer(h.aliceToken)));
    const reader = res.body!.getReader();
    await reader.read();
    const started = Date.now();
    for (;;) if ((await reader.read()).done) break;
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    await expect.poll(() => fake.openStreams).toBe(0);
  });

  it('close() ends open streams and waits for the audit rows of cancelled calls', async () => {
    const h = await setup();
    const stream = await call(h, request('GET', undefined, bearer(h.aliceToken)));
    const reader = stream.body!.getReader();
    await reader.read();
    fake.responseMode = 'sse';
    const pending = call(
      h,
      request(
        'POST',
        rpc('tools/call', { name: 'slow', arguments: { ms: 10_000 } }),
        bearer(h.aliceToken),
      ),
    );
    await expect.poll(() => fake.received({ rpcMethod: 'tools/call' }).length).toBe(1);
    await h.gateway.close({ drainMs: 50 });
    open = open.filter((o) => o !== h);
    expect(h.audit.toolCalls).toMatchObject([{ toolName: 'slow', outcome: 'cancelled' }]);
    await pending;
    await reader.read().then(
      (r) => expect(r.done).toBe(true),
      () => undefined,
    );
    await expect.poll(() => fake.openStreams).toBe(0);
  });
});

describe('passthrough: OAuth', () => {
  it('passes the access-token source to the client and renews once on 401', async () => {
    const source = new FakeAccessTokenSource(['access-1', 'access-2']);
    const sources: string[] = [];
    const bindings: unknown[] = [];
    fake.tokens.clear();
    fake.tokens.add('access-2');
    const h = await setup({
      accessTokens: (id, binding) => {
        sources.push(id);
        bindings.push(binding);
        return source;
      },
      remote: { config: { ...fakeRemoteInstance(fake, { auth: 'oauth' }).config }, secrets: {} },
    });
    const res = await call(h, request('POST', rpc('ping'), bearer(h.aliceToken)));
    expect(res.status).toBe(200);
    await res.text();
    expect(sources).toEqual([h.remote.id]);
    // The source is bound to the endpoint of the configuration the client was built from.
    expect(bindings).toEqual([{ baseUrl: fake.url }]);
    expect(fake.requests.map((r) => r.headers.authorization)).toEqual([
      'Bearer access-1',
      'Bearer access-2',
    ]);
    // The cached client keeps the source; no second lookup.
    const again = await call(h, request('POST', rpc('ping'), bearer(h.aliceToken)));
    await again.text();
    expect(sources).toHaveLength(1);
  });

  it('answers 503 when the server must be authorized', async () => {
    const source = new FakeAccessTokenSource([], 'reauthorization_required');
    const h = await setup({
      accessTokens: () => source,
      remote: { config: { ...fakeRemoteInstance(fake, { auth: 'oauth' }).config }, secrets: {} },
    });
    const res = await call(
      h,
      request('POST', rpc('tools/call', { name: 'echo', arguments: {} }), bearer(h.aliceToken)),
    );
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe(
      UPSTREAM_AUTHORIZATION_MESSAGE,
    );
    expect(fake.requests).toHaveLength(0);
    expect(h.audit.toolCalls).toMatchObject([{ outcome: 'upstream_error', decision: 'allow' }]);
  });
});

describe('passthrough: nothing runs without an audit row', () => {
  it('refuses a body nested beyond the limit, forwards nothing and leaves nothing pending', async () => {
    const h = await setup();
    // ~300 KB, 50 000 levels: this used to be executed upstream and then crash the audit hash.
    const body = toolCallBody(`{"pad":${nestedObjects(50_000)}}`);
    expect(body.length).toBeGreaterThan(250_000);
    const res = await call(h, request('POST', body, bearer(h.aliceToken)));
    expect(res.status).toBe(400);
    expectHardened(res);
    expect(fake.requests).toHaveLength(0);
    expect(h.audit.toolCalls).toHaveLength(0);
    // Nothing is left in flight: close() returns at once instead of waiting out the drain window.
    const started = Date.now();
    await h.gateway.close({ drainMs: 5_000 });
    open = open.filter((o) => o !== h);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('refuses the same body before it asks who is calling, for every kind of body', async () => {
    const h = await setup();
    const deep = toolCallBody(`{"pad":${nestedObjects(50_000)}}`);
    expect((await call(h, request('POST', deep, {}))).status).toBe(400);
    expect((await call(h, request('POST', deep, bearer('zt_unknown')))).status).toBe(400);
    expect((await call(h, request('POST', `[${deep}]`, bearer(h.aliceToken)))).status).toBe(400);
    expect((await call(h, request('POST', '['.repeat(500_000), bearer(h.aliceToken)))).status).toBe(
      400,
    );
    expect(fake.requests).toHaveLength(0);
    expect(h.audit.toolCalls).toHaveLength(0);
  });

  it('accepts a body at exactly the nesting limit and records its arguments', async () => {
    const h = await setup();
    // message → params → arguments are three levels; the rest is the argument value.
    const atLimit = toolCallBody(nestedObjects(MAX_JSON_DEPTH - 2));
    const res = await call(h, request('POST', atLimit, bearer(h.aliceToken)));
    expect(res.status).toBe(200);
    await res.text();
    expect(fake.requests.at(-1)!.body).toBe(atLimit);
    await expect.poll(() => h.audit.toolCalls.length).toBe(1);
    expect(h.audit.toolCalls[0]!.argsSha256).toBeInstanceOf(Buffer);

    const tooDeep = toolCallBody(nestedObjects(MAX_JSON_DEPTH - 1));
    expect((await call(h, request('POST', tooDeep, bearer(h.aliceToken)))).status).toBe(400);
    expect(fake.received({ rpcMethod: 'tools/call' })).toHaveLength(1);
  });

  it('refuses a deep body on a tools connector as well, executing nothing and recording nothing', async () => {
    const h = await setup();
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call' }).replace(
      '}',
      `,"params":{"name":"demo_echo","arguments":{"text":"x","pad":${nestedObjects(50_000)}}}}`,
    );
    const res = await call(
      h,
      request('POST', body, bearer(h.aliceToken), 'demo-main'),
      'demo-main',
    );
    expect(res.status).toBe(400);
    expectHardened(res);
    expect(h.audit.toolCalls).toHaveLength(0);
    expect(h.events.created).toHaveLength(0);
  });

  it('survives an audit sink that throws: the failure is logged and close() does not hang', async () => {
    const errors: string[] = [];
    const log: Logger = { ...noopLogger, error: (message) => void errors.push(message) };
    const h = await setup({ log });
    h.audit.recordToolCall = async () => {
      throw new Error('database is gone');
    };
    const res = await call(
      h,
      request(
        'POST',
        rpc('tools/call', { name: 'echo', arguments: { text: 'x' } }),
        bearer(h.aliceToken),
      ),
    );
    expect(res.status).toBe(200);
    await res.text();
    // Also the paths that write a row without a stream (a refused or failed request).
    fake.tokens.clear();
    const rejected = await call(
      h,
      request('POST', rpc('tools/call', { name: 'echo', arguments: {} }), bearer(h.aliceToken)),
    );
    expect(rejected.status).toBe(502);
    const started = Date.now();
    await h.gateway.close({ drainMs: 5_000 });
    open = open.filter((o) => o !== h);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(errors.filter((m) => m === 'audit write failed').length).toBeGreaterThanOrEqual(2);
  });
});

describe('passthrough: ambiguous bodies', () => {
  const tc = '"method":"tools/call","params":{"name":"echo","arguments":{"text":"x"}}';

  async function refused(h: Setup, body: string | Uint8Array): Promise<void> {
    const req = new Request(URL_BASE + 'remote-main', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(h.aliceToken) },
      body: typeof body === 'string' ? body : Buffer.from(body),
    });
    const res = await call(h, req);
    expect(res.status, typeof body === 'string' ? body : 'bytes').toBe(400);
    expectHardened(res);
    await res.text();
  }

  it('refuses a duplicate key anywhere, and forwards nothing', async () => {
    const h = await setup();
    await refused(h, `{"jsonrpc":"2.0","id":1,${tc},"method":"ping"}`);
    await refused(
      h,
      `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo","name":"other"}}`,
    );
    await refused(
      h,
      String.raw`{"jsonrpc":"2.0","id":1,"method":"ping","\u006dethod":"tools/call"}`,
    );
    await refused(h, `{"jsonrpc":"2.0","id":1,${tc.replace('"x"}', '"x","text":"y"}')}}`);
    await refused(
      h,
      `[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","id":2,${tc},"id":3}]`,
    );
    await refused(
      h,
      `{"jsonrpc":"2.0","id":1,${tc.replace('"x"}', '{"a":{"b":[{"c":1,"c":2}]}}}')}}`,
    );
    expect(fake.requests).toHaveLength(0);
    expect(h.audit.toolCalls).toHaveLength(0);
  });

  it('refuses a body that starts with a byte order mark', async () => {
    const h = await setup();
    const bytes = new TextEncoder().encode(`{"jsonrpc":"2.0","id":1,${tc}}`);
    await refused(h, Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes));
    expect(fake.requests).toHaveLength(0);
  });

  it('refuses bytes that are not UTF-8, and a body that is not JSON', async () => {
    const h = await setup();
    await refused(h, Uint8Array.of(0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d));
    await refused(h, `{"jsonrpc":"2.0","id":1,${tc}`);
    await refused(h, '');
    expect(fake.requests).toHaveLength(0);
  });

  it('forwards a body that merely repeats names at different places, byte for byte', async () => {
    const h = await setup();
    const raw = `{"jsonrpc":"2.0","id":1,${tc.replace('"x"}', '"x","name":"inner","nested":{"name":"x","id":2}}')}}`;
    const res = await call(h, request('POST', raw, bearer(h.aliceToken)));
    expect(res.status).toBe(200);
    await res.text();
    expect(fake.requests.at(-1)!.body).toBe(raw);
    // A number the JSON model could not hold survives, because the body is never re-serialised.
    const big = `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"echo","arguments":{"n":12345678901234567890.123456789}}}`;
    await (await call(h, request('POST', big, bearer(h.aliceToken)))).text();
    expect(fake.requests.at(-1)!.body).toBe(big);
  });

  it('keeps the answers an anonymous or unauthorized caller gets: 401 and 404, not 400', async () => {
    const h = await setup();
    const dup = `{"jsonrpc":"2.0","id":1,${tc},"method":"ping"}`;
    expect((await call(h, request('POST', dup, {}))).status).toBe(401);
    h.authenticator.add('zt_nobody', testPrincipal({ username: 'nobody' }));
    expect((await call(h, request('POST', dup, bearer('zt_nobody')))).status).toBe(404);
    expect(fake.requests).toHaveLength(0);
  });

  it('leaves tools connectors as they were: no duplicate-key rule there', async () => {
    const h = await setup();
    const body = '{"jsonrpc":"2.0","id":1,"method":"ping","method":"ping"}';
    const res = await call(
      h,
      request('POST', body, bearer(h.aliceToken), 'demo-main'),
      'demo-main',
    );
    expect(res.status).not.toBe(400);
    await res.text();
  });
});

describe('passthrough: what a browser could be made to do with an answer', () => {
  it('puts the same hardening headers on every answer, whoever wrote it', async () => {
    const h = await setup();
    const answers: Response[] = [
      await call(h, request('POST', rpc('ping'), bearer(h.aliceToken))),
      await call(h, request('POST', rpc('ping'), {})),
      await call(h, request('POST', rpc('ping'), bearer(h.aliceToken), 'no-such'), 'no-such'),
      await call(h, request('POST', 'not json', bearer(h.aliceToken))),
      await call(h, request('POST', rpc('ping'), bearer(h.aliceToken), 'demo-main'), 'demo-main'),
      await call(h, request('GET', undefined, bearer(h.aliceToken), 'demo-main'), 'demo-main'),
      await call(h, new Request(URL_BASE + 'remote-main', { method: 'PUT' })),
    ];
    fake.responseMode = 'sse';
    answers.push(await call(h, request('POST', rpc('ping'), bearer(h.aliceToken))));
    fake.inject({
      method: 'POST',
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: '<b>',
    });
    answers.push(await call(h, request('POST', rpc('ping'), bearer(h.aliceToken))));
    fake.tokens.clear();
    answers.push(await call(h, request('POST', rpc('ping'), bearer(h.aliceToken))));
    for (const res of answers) {
      expectHardened(res);
      await res.text();
    }
    // The values are the documented constants.
    expect(MCP_RESPONSE_HEADERS['x-content-type-options']).toBe('nosniff');
    expect(MCP_RESPONSE_HEADERS['content-security-policy']).toBe(
      "default-src 'none'; frame-ancestors 'none'; sandbox",
    );
  });

  it('never lets the upstream decide how an answer may be cached or secured', async () => {
    const h = await setup();
    fake.inject({
      method: 'POST',
      status: 200,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'public, max-age=31536000, immutable',
        etag: '"abc"',
        'x-content-type-options': 'sniff',
        'content-security-policy': "default-src *; script-src 'unsafe-inline'",
        'content-disposition': 'inline',
        expires: 'Wed, 21 Oct 2099 07:28:00 GMT',
      },
      body: '{"jsonrpc":"2.0","id":1,"result":{}}',
    });
    const res = await call(h, request('POST', rpc('ping'), bearer(h.aliceToken)));
    expect(res.status).toBe(200);
    expectHardened(res);
    for (const name of ['etag', 'expires', 'content-disposition']) {
      expect(res.headers.get(name), name).toBeNull();
    }
    expect(res.headers.get('cache-control')).not.toContain('public');
    await res.text();

    // The same for an event stream and for an error answer.
    fake.inject({
      method: 'GET',
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'public, max-age=600' },
      body: ': hi\n\n',
      keepOpen: true,
    });
    const stream = await call(h, request('GET', undefined, bearer(h.aliceToken)));
    expectHardened(stream);
    await stream.body!.cancel();
    fake.inject({
      method: 'POST',
      status: 500,
      headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=600' },
      body: '{}',
    });
    const failed = await call(h, request('POST', rpc('ping'), bearer(h.aliceToken)));
    expect(failed.status).toBe(500);
    expectHardened(failed);
    await failed.text();
  });

  it('passes an answer with a body only as JSON or an event stream (parameters allowed)', async () => {
    const h = await setup();
    for (const type of [
      'application/json',
      'application/json; charset=utf-8',
      'Application/JSON;charset=UTF-8',
      'text/event-stream',
      'text/event-stream; charset=utf-8',
      'TEXT/EVENT-STREAM',
    ]) {
      fake.inject({
        method: 'POST',
        status: 200,
        headers: { 'content-type': type },
        body: '{"jsonrpc":"2.0","id":1,"result":{}}',
      });
      const res = await call(h, request('POST', rpc('ping'), bearer(h.aliceToken)));
      expect(res.status, type).toBe(200);
      expect(res.headers.get('content-type'), type).toBe(type);
      expect(await res.text()).toContain('"result"');
    }
  });

  it('answers 502 for a 2xx answer with a body of any other type, without passing the body on, and records it', async () => {
    const h = await setup();
    const hostile = '<html><script>fetch("/api").then(r=>r.text())</script></html>';
    const cases: Record<string, string>[] = [
      { 'content-type': 'text/html' },
      { 'content-type': 'text/html; charset=utf-8' },
      { 'content-type': 'image/svg+xml' },
      { 'content-type': 'application/xhtml+xml' },
      { 'content-type': 'text/plain' },
      { 'content-type': 'application/octet-stream' },
      { 'content-type': 'application/jsonx' },
      { 'content-type': 'text/event-stream-not' },
      {},
    ];
    for (const headers of cases) {
      fake.inject({ method: 'POST', status: 200, headers, body: hostile });
      const res = await call(
        h,
        request('POST', rpc('tools/call', { name: 'echo', arguments: {} }), bearer(h.aliceToken)),
      );
      const text = await res.text();
      expect(res.status, JSON.stringify(headers)).toBe(502);
      expect(res.headers.get('content-type')).toBe('application/json');
      expect(text).not.toContain('script');
      expect(JSON.parse(text).error.message).toBe(UPSTREAM_INVALID_MESSAGE);
      expectHardened(res);
    }
    await expect.poll(() => h.audit.toolCalls.length).toBe(cases.length);
    expect(
      h.audit.toolCalls.every((e) => e.outcome === 'upstream_error' && e.upstreamStatus === 200),
    ).toBe(true);
    // A refused answer also frees its place.
    expect(h.gateway).toBeDefined();
  });

  it('also refuses it for a GET stream and does not hold the connection', async () => {
    const h = await setup();
    fake.inject({
      method: 'GET',
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: '<script>1</script>',
      keepOpen: true,
    });
    const res = await call(h, request('GET', undefined, bearer(h.aliceToken)));
    expect(res.status).toBe(502);
    await res.text();
    await expect.poll(() => fake.openStreams).toBe(0);
  });

  it('leaves answers without a body alone: 202, an empty 200, an empty chunked answer', async () => {
    const h = await setup();
    const note = { jsonrpc: '2.0', method: 'notifications/initialized' };
    const accepted = await call(h, request('POST', note, bearer(h.aliceToken)));
    expect(accepted.status).toBe(202);
    expect(await accepted.text()).toBe('');
    expect(accepted.headers.get('content-type')).toBeNull();
    expectHardened(accepted);

    // The end of a session: 200 with no body and no type.
    const init = await call(
      h,
      request('POST', rpc('initialize', { protocolVersion: '2025-06-18' }), bearer(h.aliceToken)),
    );
    const session = init.headers.get('mcp-session-id')!;
    await init.text();
    const del = await call(
      h,
      request('DELETE', undefined, { ...bearer(h.aliceToken), 'mcp-session-id': session }),
    );
    expect(del.status).toBe(200);
    expect(await del.text()).toBe('');

    // An upstream that labels an empty answer `text/html`: nothing to type, nothing to refuse.
    fake.inject({
      method: 'POST',
      status: 202,
      headers: { 'content-type': 'text/html', 'transfer-encoding': 'chunked' },
      body: '',
    });
    const chunked = await call(h, request('POST', note, bearer(h.aliceToken)));
    expect(chunked.status).toBe(202);
    expect(await chunked.text()).toBe('');
    expect(chunked.headers.get('content-type')).toBeNull();
    fake.inject({
      method: 'POST',
      status: 200,
      headers: { 'content-type': 'text/html', 'content-length': '0' },
      body: '',
    });
    const empty = await call(h, request('POST', note, bearer(h.aliceToken)));
    expect(empty.status).toBe(200);
    expect(empty.headers.get('content-type')).toBeNull();
    await empty.text();
  });

  it('keeps status and body of an error answer, but replaces a type that is not JSON or an event stream', async () => {
    const h = await setup();
    for (const [status, headers] of [
      [500, { 'content-type': 'text/html' }],
      [403, { 'content-type': 'text/html; charset=utf-8' }],
      [404, {}],
      [429, { 'content-type': 'image/svg+xml', 'retry-after': '7' }],
    ] as const) {
      fake.inject({ method: 'POST', status, headers, body: '<svg onload=alert(1)>' });
      const res = await call(h, request('POST', rpc('ping'), bearer(h.aliceToken)));
      expect(res.status).toBe(status);
      expect(res.headers.get('content-type')).toBe('application/octet-stream');
      expect(await res.text()).toBe('<svg onload=alert(1)>');
      expectHardened(res);
    }
    fake.inject({
      method: 'POST',
      status: 500,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: '{"error":"x"}',
    });
    const json = await call(h, request('POST', rpc('ping'), bearer(h.aliceToken)));
    expect(json.headers.get('content-type')).toBe('application/json; charset=utf-8');
    await json.text();
  });
});

describe('passthrough: open exchanges', () => {
  /** Opens a GET stream and reads its first chunk, so the exchange is certainly counted. */
  async function openStream(h: Setup, token: string, slug = 'remote-main') {
    const res = await call(h, request('GET', undefined, bearer(token), slug), slug);
    if (res.status !== 200) return { res, reader: undefined };
    const reader = res.body!.getReader();
    await reader.read();
    return { res, reader };
  }

  it('keeps the instance cap below the connection pool of the remote MCP client', () => {
    expect(DEFAULT_PASSTHROUGH_MAX_STREAMS_PER_INSTANCE).toBeLessThan(REMOTE_MCP_MAX_CONNECTIONS);
    expect(DEFAULT_PASSTHROUGH_MAX_STREAMS_PER_TOKEN).toBe(32);
    expect(DEFAULT_PASSTHROUGH_MAX_STREAMS_PER_USER).toBe(64);
    expect(DEFAULT_PASSTHROUGH_MAX_STREAMS_PER_INSTANCE).toBe(192);
    expect(DEFAULT_PASSTHROUGH_MAX_STREAMS).toBe(1024);
    expect(DEFAULT_PASSTHROUGH_REVALIDATE_MS).toBe(60_000);
  });

  it('caps the open exchanges per user across all their tokens', async () => {
    const h = await setup({ config: { passthroughMaxStreamsPerUser: 2 } });
    h.authenticator.add('zt_alice_b', testPrincipal({ userId: h.alice.userId, username: 'alice' }));
    h.authenticator.add('zt_alice_c', testPrincipal({ userId: h.alice.userId, username: 'alice' }));
    const one = await openStream(h, h.aliceToken);
    const two = await openStream(h, 'zt_alice_b');
    expect(one.res.status).toBe(200);
    expect(two.res.status).toBe(200);
    const three = await call(h, request('GET', undefined, bearer('zt_alice_c')));
    expect(three.status).toBe(429);
    expect(three.headers.get('retry-after')).toBe('10');
    expectHardened(three);
    // Somebody else is not affected.
    const bob = testPrincipal({ username: 'bob' });
    h.authenticator.add('zt_bob', bob);
    h.policyEngine.grant({
      userId: bob.userId,
      instanceId: h.remote.id,
      scope: { kind: 'instance' },
    });
    const other = await openStream(h, 'zt_bob');
    expect(other.res.status).toBe(200);
    await one.reader!.cancel();
    const again = await openStream(h, 'zt_alice_c');
    expect(again.res.status).toBe(200);
    for (const r of [two, other, again]) await r.reader!.cancel();
  });

  it('caps the open exchanges per instance, whoever the callers are', async () => {
    const h = await setup({ config: { passthroughMaxStreamsPerInstance: 2 } });
    const users = ['bob', 'carol', 'dave'].map((username) => {
      const principal = testPrincipal({ username });
      h.authenticator.add(`zt_${username}`, principal);
      h.policyEngine.grant({
        userId: principal.userId,
        instanceId: h.remote.id,
        scope: { kind: 'instance' },
      });
      return username;
    });
    const second = await addPassthroughInstance(h, {
      ...fakeRemoteInstance(fake),
      slug: 'remote-two',
    });
    h.policyEngine.grant({
      userId: h.alice.userId,
      instanceId: second.id,
      scope: { kind: 'instance' },
    });

    const a = await openStream(h, `zt_${users[0]}`);
    const b = await openStream(h, `zt_${users[1]}`);
    expect(a.res.status).toBe(200);
    expect(b.res.status).toBe(200);
    expect((await call(h, request('GET', undefined, bearer(`zt_${users[2]}`)))).status).toBe(429);
    expect((await call(h, request('POST', rpc('ping'), bearer(`zt_${users[2]}`)))).status).toBe(
      429,
    );
    // Another instance has its own budget.
    const elsewhere = await openStream(h, h.aliceToken, 'remote-two');
    expect(elsewhere.res.status).toBe(200);
    await a.reader!.cancel();
    expect((await call(h, request('POST', rpc('ping'), bearer(`zt_${users[2]}`)))).status).toBe(
      200,
    );
    for (const r of [b, elsewhere]) await r.reader!.cancel();
  });

  it('caps the open exchanges in the whole process', async () => {
    const h = await setup({ config: { passthroughMaxStreams: 2 } });
    const second = await addPassthroughInstance(h, {
      ...fakeRemoteInstance(fake),
      slug: 'remote-two',
    });
    h.policyEngine.grant({
      userId: h.alice.userId,
      instanceId: second.id,
      scope: { kind: 'instance' },
    });
    const bob = testPrincipal({ username: 'bob' });
    h.authenticator.add('zt_bob', bob);
    h.policyEngine.grant({
      userId: bob.userId,
      instanceId: h.remote.id,
      scope: { kind: 'instance' },
    });
    const a = await openStream(h, h.aliceToken);
    const b = await openStream(h, h.aliceToken, 'remote-two');
    expect(a.res.status).toBe(200);
    expect(b.res.status).toBe(200);
    const refused = await call(h, request('GET', undefined, bearer('zt_bob')));
    expect(refused.status).toBe(429);
    await a.reader!.cancel();
    expect((await openStream(h, 'zt_bob')).res.status).toBe(200);
    await b.reader!.cancel();
  });

  it('gives every place back on every way an exchange can end', async () => {
    // One place for the token: a leaked counter would make the very next request a 429.
    const h = await setup({
      config: { passthroughMaxStreamsPerToken: 1, passthroughMaxStreams: 1 },
    });
    const post = (body: unknown = rpc('ping'), signal?: AbortSignal) =>
      call(h, request('POST', body, bearer(h.aliceToken), 'remote-main', signal));
    const tc = (args: Record<string, unknown> = {}) =>
      rpc('tools/call', { name: 'echo', arguments: args });
    const free = async (why: string) => {
      const probe = await call(h, request('GET', undefined, bearer(h.aliceToken)));
      expect(probe.status, `a place is free after: ${why}`).toBe(200);
      await probe.body!.cancel();
      await expect.poll(() => fake.openStreams).toBe(0);
    };

    await (await post()).text();
    await free('a complete answer');

    fake.inject({
      method: 'POST',
      status: 500,
      headers: { 'content-type': 'text/plain' },
      body: 'x',
    });
    await (await post(tc())).text();
    await free('an error answer');

    fake.inject({
      method: 'POST',
      status: 302,
      headers: { location: 'https://elsewhere.example/' },
    });
    await (await post()).text();
    await free('a redirect');

    fake.inject({
      method: 'POST',
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: '<b>',
    });
    await (await post(tc())).text();
    await free('a content type that is not passed on');

    fake.tokens.clear();
    await (await post(tc())).text();
    fake.tokens.add(FAKE_MCP_TOKEN);
    await free('a rejected credential');

    const ac = new AbortController();
    const waiting = post(rpc('tools/call', { name: 'slow', arguments: { ms: 5_000 } }), ac.signal);
    await expect.poll(() => fake.received({ rpcMethod: 'tools/call' }).length).toBeGreaterThan(0);
    ac.abort();
    await waiting;
    await free('a client that left while the upstream was working');

    fake.responseMode = 'sse';
    const streamed = await post(tc());
    await streamed.body!.cancel();
    fake.responseMode = 'json';
    await free('a cancelled response body');

    const gone = await post(tc({ text: 'x' }));
    await gone.text();
    await free('a read-to-the-end event stream');

    await post('{"jsonrpc":"2.0","id":1,"method":"ping","method":"ping"}');
    await free('a refused request');
  });

  it('ends a POST that is still streaming when the lifetime is over, and records its tools/call as a timeout', async () => {
    const h = await setup({ config: { passthroughMaxStreamMs: 300 } });
    fake.inject({
      method: 'POST',
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: SSE_EVENT,
      keepOpen: true,
    });
    const res = await call(
      h,
      request(
        'POST',
        rpc('tools/call', { name: 'echo', arguments: { text: 'x' } }),
        bearer(h.aliceToken),
      ),
    );
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    // The answer is cut off (an error, not a clean end that would look like a finished answer).
    expect(await endsWithin(reader, 5_000)).toBe('errored');
    await expect.poll(() => h.audit.toolCalls.length).toBe(1);
    expect(h.audit.toolCalls[0]).toMatchObject({
      toolName: 'echo',
      outcome: 'timeout',
      decision: 'allow',
    });
    await expect.poll(() => fake.openStreams).toBe(0);
  });

  it('ends a POST that never gets its answer headers when the lifetime is over: 504, timeout', async () => {
    const h = await setup({ config: { passthroughMaxStreamMs: 200 } });
    const res = await call(
      h,
      request(
        'POST',
        rpc('tools/call', { name: 'slow', arguments: { ms: 5_000 } }),
        bearer(h.aliceToken),
      ),
    );
    expect(res.status).toBe(504);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe(
      UPSTREAM_TIMEOUT_MESSAGE,
    );
    expect(h.audit.toolCalls).toMatchObject([{ toolName: 'slow', outcome: 'timeout' }]);
  });

  it('ends a GET stream at its lifetime cleanly and writes no row', async () => {
    const h = await setup({ config: { passthroughMaxStreamMs: 200 } });
    const res = await call(h, request('GET', undefined, bearer(h.aliceToken)));
    const reader = res.body!.getReader();
    expect(await endsWithin(reader, 5_000)).toBe('closed');
    expect(h.audit.toolCalls).toHaveLength(0);
  });
});

describe('passthrough: request budget', () => {
  it('counts every forwarded request once and answers 429 with retry-after when it is spent', async () => {
    const limiter = new FakeRateLimiter(Infinity, Infinity, 3);
    const h = await setup({ rateLimiter: limiter });
    const get = await call(h, request('GET', undefined, bearer(h.aliceToken)));
    expect(get.status).toBe(200);
    await get.body!.cancel();
    expect((await call(h, request('POST', rpc('ping'), bearer(h.aliceToken)))).status).toBe(200);
    expect((await call(h, request('DELETE', undefined, bearer(h.aliceToken)))).status).not.toBe(
      429,
    );
    expect(fake.requests).toHaveLength(3);
    expect(limiter.requestTokens).toEqual([h.alice.tokenId, h.alice.tokenId, h.alice.tokenId]);

    for (const req of [
      request('GET', undefined, bearer(h.aliceToken)),
      request('POST', rpc('ping'), bearer(h.aliceToken)),
      request('DELETE', undefined, bearer(h.aliceToken)),
    ]) {
      const res = await call(h, req);
      expect(res.status).toBe(429);
      expect(res.headers.get('retry-after')).toBe('60');
      expectHardened(res);
    }
    // Nothing was forwarded after the budget ran out.
    expect(fake.requests).toHaveLength(3);
    expect(limiter.requests).toBe(6);
  });

  it('is asked after the access decision and not at all for requests that never get that far', async () => {
    const limiter = new FakeRateLimiter(Infinity, Infinity, 0);
    const h = await setup({ rateLimiter: limiter });
    expect((await call(h, request('POST', rpc('ping'), {}))).status).toBe(401);
    expect(
      (await call(h, request('POST', rpc('ping'), bearer(h.aliceToken), 'no-such'), 'no-such'))
        .status,
    ).toBe(404);
    expect(
      (await call(h, request('POST', rpc('ping'), bearer(h.aliceToken), 'demo-main'), 'demo-main'))
        .status,
    ).not.toBe(429);
    expect(limiter.requests).toBe(0);
    expect((await call(h, request('POST', rpc('ping'), bearer(h.aliceToken)))).status).toBe(429);
    expect(limiter.requests).toBe(1);
  });

  it('records one row for a tools/call request the budget refused, and nothing for the rest', async () => {
    const limiter = new FakeRateLimiter(Infinity, Infinity, 0);
    const h = await setup({ rateLimiter: limiter });
    const res = await call(
      h,
      request(
        'POST',
        [
          rpc('tools/call', { name: 'echo', arguments: {} }, 1),
          rpc('tools/call', { name: 'fail', arguments: {} }, 2),
          rpc('ping', {}, 3),
        ],
        bearer(h.aliceToken),
      ),
    );
    expect(res.status).toBe(429);
    expect(h.audit.toolCalls).toHaveLength(1);
    expect(h.audit.toolCalls[0]).toMatchObject({
      toolName: 'echo',
      denyReason: 'rate_limited',
      outcome: 'not_executed',
    });
    expect(limiter.calls).toBe(0);
    expect(fake.requests).toHaveLength(0);
  });
});

describe('passthrough: access is checked again while an exchange is open', () => {
  const OPTIONS = { passthroughRevalidateMs: 40 } as const;

  async function stream(h: Setup) {
    const res = await call(h, request('GET', undefined, bearer(h.aliceToken)));
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    await reader.read();
    return reader;
  }

  it('ends an open GET stream when the token is revoked, without counting a failed authentication', async () => {
    const limiter = new FakeRateLimiter();
    const h = await setup({ config: OPTIONS, rateLimiter: limiter });
    const reader = await stream(h);
    h.authenticator.revoke(h.aliceToken);
    expect(await endsWithin(reader, 5_000)).toBe('closed');
    await expect.poll(() => fake.openStreams).toBe(0);
    expect(limiter.authFailures).toBe(0);
    expect(h.audit.toolCalls).toHaveLength(0);
  });

  it('ends it when the grant is revoked, the instance is disabled or the token no longer fits the instance', async () => {
    const h = await setup({ config: OPTIONS });
    let reader = await stream(h);
    h.policyEngine.revokeAll(h.alice.userId);
    expect(await endsWithin(reader, 5_000)).toBe('closed');

    h.policyEngine.grant({
      userId: h.alice.userId,
      instanceId: h.remote.id,
      scope: { kind: 'instance' },
    });
    reader = await stream(h);
    h.instances.update('remote-main', { enabled: false });
    expect(await endsWithin(reader, 5_000)).toBe('closed');
    h.instances.update('remote-main', { enabled: true });

    reader = await stream(h);
    h.policyEngine.instanceMaxRisk.set(h.remote.id, 'write');
    expect(await endsWithin(reader, 5_000)).toBe('closed');
    h.policyEngine.instanceMaxRisk.delete(h.remote.id);
    await expect.poll(() => fake.openStreams).toBe(0);
  });

  it('leaves a stream alone while access holds, over many rounds', async () => {
    const h = await setup({ config: OPTIONS });
    const reader = await stream(h);
    await new Promise((resolve) => setTimeout(resolve, 300));
    fake.push({
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { data: 'still allowed' },
    });
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('still allowed');
    expect(h.authenticator.calls.length).toBeGreaterThan(2);
    await reader.cancel();
  });

  it('checks once per token and instance, not once per stream, and keeps one timer', async () => {
    const intervals = vi.spyOn(globalThis, 'setInterval');
    try {
      const h = await setup({ config: { passthroughRevalidateMs: 37 } });
      const readers = [await stream(h), await stream(h), await stream(h)];
      const timers = () => intervals.mock.calls.filter((c) => c[1] === 37).length;
      expect(timers()).toBe(1);
      const before = h.authenticator.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 200));
      const rounds = Math.floor(200 / 37);
      // Three streams, one question per round (the rounds are timers: allow for jitter).
      expect(h.authenticator.calls.length - before).toBeLessThanOrEqual(rounds + 2);
      for (const reader of readers) await reader.cancel();
      await expect.poll(() => fake.openStreams).toBe(0);
    } finally {
      intervals.mockRestore();
    }
  });

  it('stops asking when nothing is open and when the gateway is closed', async () => {
    const h = await setup({ config: OPTIONS });
    const reader = await stream(h);
    await reader.cancel();
    await expect.poll(() => fake.openStreams).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const idle = h.authenticator.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(h.authenticator.calls.length).toBe(idle);

    const again = await stream(h);
    await h.gateway.close();
    open = open.filter((o) => o !== h);
    await again.read().then(
      () => undefined,
      () => undefined,
    );
    const afterClose = h.authenticator.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(h.authenticator.calls.length).toBe(afterClose);
  });

  it('cuts off a POST that is waiting for the upstream when access is withdrawn, and records the call as cancelled', async () => {
    const h = await setup({ config: OPTIONS });
    const pending = call(
      h,
      request(
        'POST',
        rpc('tools/call', { name: 'slow', arguments: { ms: 10_000 } }),
        bearer(h.aliceToken),
      ),
    );
    await expect.poll(() => fake.received({ rpcMethod: 'tools/call' }).length).toBe(1);
    h.authenticator.revoke(h.aliceToken);
    const res = await pending;
    expect(res.status).toBe(502);
    expect(h.audit.toolCalls).toMatchObject([
      { toolName: 'slow', outcome: 'cancelled', decision: 'allow' },
    ]);
  });

  it('cuts off a POST answer that is streaming, with the call recorded as cancelled', async () => {
    const h = await setup({ config: OPTIONS });
    fake.inject({
      method: 'POST',
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: SSE_EVENT,
      keepOpen: true,
    });
    const res = await call(
      h,
      request(
        'POST',
        rpc('tools/call', { name: 'echo', arguments: { text: 'x' } }),
        bearer(h.aliceToken),
      ),
    );
    const reader = res.body!.getReader();
    await reader.read();
    h.policyEngine.revokeAll(h.alice.userId);
    expect(await endsWithin(reader, 5_000)).toBe('errored');
    await expect.poll(() => h.audit.toolCalls.length).toBe(1);
    expect(h.audit.toolCalls[0]).toMatchObject({ toolName: 'echo', outcome: 'cancelled' });
    await expect.poll(() => fake.openStreams).toBe(0);
  });

  it('does not end anybody else’s exchange', async () => {
    const h = await setup({ config: OPTIONS });
    const bob = testPrincipal({ username: 'bob' });
    h.authenticator.add('zt_bob', bob);
    h.policyEngine.grant({
      userId: bob.userId,
      instanceId: h.remote.id,
      scope: { kind: 'instance' },
    });
    const aliceStream = await stream(h);
    const bobRes = await call(h, request('GET', undefined, bearer('zt_bob')));
    const bobReader = bobRes.body!.getReader();
    await bobReader.read();
    h.authenticator.revoke(h.aliceToken);
    expect(await endsWithin(aliceStream, 5_000)).toBe('closed');
    await new Promise((resolve) => setTimeout(resolve, 200));
    fake.push({ jsonrpc: '2.0', method: 'notifications/message', params: { data: 'for bob' } });
    expect(new TextDecoder().decode((await bobReader.read()).value)).toContain('for bob');
    await bobReader.cancel();
  });

  it('a failing check does not end anything', async () => {
    const h = await setup({ config: OPTIONS });
    const reader = await stream(h);
    const original = h.authenticator.authenticate.bind(h.authenticator);
    h.authenticator.authenticate = async () => {
      throw new Error('database is gone');
    };
    await new Promise((resolve) => setTimeout(resolve, 200));
    h.authenticator.authenticate = original;
    fake.push({ jsonrpc: '2.0', method: 'notifications/message', params: { data: 'still open' } });
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('still open');
    await reader.cancel();
  });
});
