/**
 * Drives the gateway with the official MCP client through an in-process fetch, once per protocol
 * era: `legacy` (2025-era `initialize`, served statelessly) and `auto` (2026-07-28 `server/discover`).
 */
import { Client, ProtocolError, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createTestGateway,
  staticHttpGuards,
  testPrincipal,
  type TestGatewayOptions,
} from './testing.ts';

type Harness = Awaited<ReturnType<typeof createTestGateway>>;
type Era = 'legacy' | 'auto';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(options: TestGatewayOptions = {}): Promise<Harness> {
  const h = await createTestGateway(options);
  cleanup.push(() => h.gateway.close());
  return h;
}

interface Exchange {
  method: string | undefined;
  status: number;
  contentType: string | null;
}

/** A `fetch` that hands requests straight to the gateway and records every status. */
function inProcessFetch(h: Harness, log: Exchange[], extraHeaders: Record<string, string> = {}) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    for (const [k, v] of Object.entries(extraHeaders)) req.headers.set(k, v);
    let method: string | undefined;
    try {
      method = (JSON.parse(await req.clone().text()) as { method?: string }).method;
    } catch {
      method = undefined;
    }
    const slug = new URL(req.url).pathname.split('/').at(-1)!;
    const res = await h.gateway.handle(req, slug);
    log.push({ method, status: res.status, contentType: res.headers.get('content-type') });
    return res;
  };
}

async function connect(
  h: Harness,
  era: Era,
  { token = h.aliceToken, slug = 'demo-main', headers = {} as Record<string, string> } = {},
) {
  const log: Exchange[] = [];
  const client = new Client(
    { name: 'conformance', version: '1.0.0' },
    { versionNegotiation: { mode: era }, logger: {} },
  );
  const transport = new StreamableHTTPClientTransport(new URL(`http://localhost/mcp/${slug}`), {
    fetch: inProcessFetch(h, log, headers),
    authProvider: { token: async () => token },
  });
  cleanup.push(() => client.close().catch(() => {}));
  await client.connect(transport);
  return { client, log };
}

async function connectError(h: Harness, era: Era, options: Parameters<typeof connect>[2]) {
  const log: Exchange[] = [];
  const client = new Client(
    { name: 'conformance', version: '1.0.0' },
    { versionNegotiation: { mode: era }, logger: {} },
  );
  const slug = options?.slug ?? 'demo-main';
  const transport = new StreamableHTTPClientTransport(new URL(`http://localhost/mcp/${slug}`), {
    fetch: inProcessFetch(h, log, options?.headers),
    authProvider: { token: async () => options?.token ?? h.aliceToken },
  });
  const error = await client.connect(transport).then(
    () => null,
    (e: unknown) => e,
  );
  await client.close().catch(() => {});
  return { error, log };
}

function text(result: { content: unknown }): string {
  return (result.content as { type: string; text: string }[]).map((c) => c.text).join('');
}

describe.each<Era>(['legacy', 'auto'])('official client, %s era', (era) => {
  it('negotiates the expected protocol revision', async () => {
    const h = await setup();
    const { client } = await connect(h, era);
    expect(client.getNegotiatedProtocolVersion()).toBe(
      era === 'auto' ? '2026-07-28' : '2025-11-25',
    );
  });

  it('filters tools/list per caller', async () => {
    const h = await setup();
    const reader = testPrincipal({ username: 'reader' });
    h.authenticator.add('zt_reader', reader);
    h.policyEngine.grant({
      userId: reader.userId,
      instanceId: h.instance.id,
      scope: { kind: 'risk', risk: 'read' },
    });

    const alice = await connect(h, era);
    const bob = await connect(h, era, { token: 'zt_reader' });
    const aliceTools = (await alice.client.listTools()).tools.map((t) => t.name);
    const bobTools = (await bob.client.listTools()).tools.map((t) => t.name);
    expect(aliceTools).toEqual([...aliceTools].sort());
    expect(aliceTools).toContain('demo_delete');
    expect(bobTools).toEqual([
      'demo_echo',
      'demo_error',
      'demo_failure',
      'demo_slow',
      'demo_throw',
    ]);
    const del = (await alice.client.listTools()).tools.find((t) => t.name === 'demo_delete')!;
    expect(del.annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false });
  });

  it('runs a permitted call and rejects denied and unknown tools identically', async () => {
    const h = await setup();
    const reader = testPrincipal({ username: 'reader' });
    h.authenticator.add('zt_reader', reader);
    h.policyEngine.grant({
      userId: reader.userId,
      instanceId: h.instance.id,
      scope: { kind: 'risk', risk: 'read' },
    });
    const { client } = await connect(h, era, { token: 'zt_reader' });

    const ok = await client.callTool({ name: 'demo_echo', arguments: { text: 'hi' } });
    expect(text(ok)).toBe('main: hi');

    const failures = [];
    for (const name of ['demo_delete', 'does_not_exist']) {
      const error = await client.callTool({ name, arguments: { id: 1 } }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ProtocolError);
      failures.push({
        code: (error as ProtocolError).code,
        message: (error as ProtocolError).message,
      });
    }
    expect(failures[0]).toEqual(failures[1]);
    expect(failures[0]!.code).toBe(-32602);
    expect(h.audit.toolCalls.map((e) => e.denyReason)).toEqual([null, 'no_grant', 'unknown_tool']);
  });

  it('returns validation failures as error results', async () => {
    const h = await setup();
    const { client } = await connect(h, era);
    const result = await client.callTool({ name: 'demo_echo', arguments: { text: 7 } });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Invalid arguments');
  });

  it('sends the same 401 for every token failure', async () => {
    const h = await setup();
    h.authenticator.add('zt_gone', testPrincipal());
    h.authenticator.revoke('zt_gone');
    const outcomes = [];
    for (const token of ['zt_unknown', 'zt_gone', 'not a token']) {
      const { error, log } = await connectError(h, era, { token });
      expect(error).toBeInstanceOf(Error);
      outcomes.push(log.map((x) => x.status));
    }
    expect(new Set(outcomes.map((o) => JSON.stringify(o))).size).toBe(1);
    expect(outcomes[0]).toContain(401);
    expect(outcomes[0]).not.toContain(200);
  });

  it('sends the same 404 for an unknown slug and for a caller without grants', async () => {
    const h = await setup();
    h.authenticator.add('zt_nogrant', testPrincipal({ username: 'bob' }));
    const unknown = await connectError(h, era, { slug: 'no-such-thing' });
    const noGrant = await connectError(h, era, { token: 'zt_nogrant' });
    expect(unknown.error).toBeInstanceOf(Error);
    expect(noGrant.error).toBeInstanceOf(Error);
    expect(unknown.log.map((x) => x.status)).toEqual(noGrant.log.map((x) => x.status));
    expect(unknown.log.map((x) => x.status)).toContain(404);
  });

  it('rejects a disallowed Origin with 403', async () => {
    const h = await setup({ http: staticHttpGuards({ origins: ['https://ok.example.com'] }) });
    const { error, log } = await connectError(h, era, {
      headers: { origin: 'https://evil.example.net' },
    });
    expect(error).toBeInstanceOf(Error);
    expect(log.map((x) => x.status)).toEqual([403]);
    const { client } = await connect(h, era, { headers: { origin: 'https://ok.example.com' } });
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
  });

  it('enforces the body limit with 413', async () => {
    const h = await setup({ config: { maxBodyBytes: 4096 } });
    const { client, log } = await connect(h, era);
    await expect(
      client.callTool({ name: 'demo_echo', arguments: { text: 'x'.repeat(5000) } }),
    ).rejects.toThrow();
    expect(log.at(-1)!.status).toBe(413);
  });

  it('turns a tool timeout into an error result and aborts the handler', async () => {
    const h = await setup({ config: { toolTimeoutMs: 150 } });
    const { client } = await connect(h, era);
    const result = await client.callTool({
      name: 'demo_slow',
      arguments: { steps: 5, intervalMs: 1000 },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('did not finish');
    expect(h.events.aborts).toEqual([{ step: 1, reason: 'TimeoutError' }]);
    expect(h.audit.toolCalls[0]!.outcome).toBe('timeout');
  });

  it('streams progress notifications before the result', async () => {
    const h = await setup();
    const { client, log } = await connect(h, era);
    const seen: string[] = [];
    const result = await client.callTool(
      { name: 'demo_slow', arguments: { steps: 3, intervalMs: 20 } },
      { onprogress: (p) => seen.push(`progress ${p.progress}/${p.total}`) },
    );
    seen.push('result');
    expect(result.isError).toBeFalsy();
    expect(seen).toEqual(['progress 1/3', 'progress 2/3', 'progress 3/3', 'result']);
    expect(log.at(-1)!.contentType).toContain('text/event-stream');
  });

  it('aborts the handler when the client cancels the call', async () => {
    const h = await setup();
    const { client } = await connect(h, era);
    const ac = new AbortController();
    const pending = client.callTool(
      { name: 'demo_slow', arguments: { steps: 10, intervalMs: 50 } },
      { signal: ac.signal, onprogress: () => ac.abort() },
    );
    await expect(pending).rejects.toThrow();
    await expect.poll(() => h.events.aborts.length, { timeout: 2000 }).toBe(1);
    await expect.poll(() => h.audit.toolCalls.length, { timeout: 2000 }).toBe(1);
    expect(h.audit.toolCalls[0]).toMatchObject({ decision: 'allow', outcome: 'cancelled' });
  });

  it('swaps the connector client when the instance revision changes', async () => {
    const h = await setup({ cache: { drainMs: 20 } });
    const { client } = await connect(h, era);
    const call = async () =>
      (await client.callTool({ name: 'demo_slow', arguments: { steps: 1, intervalMs: 0 } }))
        .structuredContent as { revision: number };

    expect((await call()).revision).toBe(1);
    expect((await call()).revision).toBe(1);
    expect(h.events.created).toHaveLength(1);

    h.instances.update('demo-main', { revision: 2, config: { label: 'main', revision: 2 } });
    expect((await call()).revision).toBe(2);
    expect(h.events.created).toHaveLength(2);
    await expect.poll(() => h.events.disposed.map((c) => c.revision)).toEqual([1]);
  });
});

describe('modern-only details', () => {
  it('marks tools/list results private and uncached', async () => {
    const h = await setup();
    const { client } = await connect(h, 'auto');
    const list = (await client.listTools()) as { ttlMs?: number; cacheScope?: string };
    expect(list.ttlMs).toBe(0);
    expect(list.cacheScope).toBe('private');
  });

  it('acknowledges subscriptions/listen with nothing honoured and closes the stream', async () => {
    const h = await setup();
    const res = await inProcessFetch(h, [])('http://localhost/mcp/demo-main', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'subscriptions/listen',
        authorization: `Bearer ${h.aliceToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'subscriptions/listen',
        params: {
          notifications: { toolsListChanged: true },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    // Resolves only because the stream closes by itself.
    const body = await res.text();
    expect(res.headers.get('cache-control')).toBe('no-store, no-transform');
    const frames = body
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);
    expect(frames[0]).toMatchObject({
      method: 'notifications/subscriptions/acknowledged',
      params: { notifications: {} },
    });
    expect(frames.at(-1)).toHaveProperty('result');
  });

  it('ignores a cancellation from a different token', async () => {
    const h = await setup();
    const mallory = testPrincipal({ username: 'mallory' });
    h.authenticator.add('zt_mallory', mallory);
    h.policyEngine.grant({
      userId: mallory.userId,
      instanceId: h.instance.id,
      scope: { kind: 'instance' },
    });
    const post = (token: string, body: unknown) =>
      h.gateway.handle(
        new Request('http://localhost/mcp/demo-main', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(body),
        }),
        'demo-main',
      );
    const call = post(h.aliceToken, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'demo_slow', arguments: { steps: 2, intervalMs: 50 } },
    });
    await new Promise((r) => setTimeout(r, 20));
    const cancel = await post('zt_mallory', {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 7 },
    });
    expect(cancel.status).toBe(202);
    const res = await call;
    expect(await res.text()).toContain('"revision":1');
    expect(h.events.aborts).toHaveLength(0);
  });
});
