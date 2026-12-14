import type { InstanceId } from '@zorma/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { REDACTED } from './redact.ts';
import {
  createTestGateway,
  FakeRateLimiter,
  staticHttpGuards,
  testPrincipal,
  type TestGatewayOptions,
} from './testing.ts';

type Harness = Awaited<ReturnType<typeof createTestGateway>>;
let open: Harness[] = [];

async function setup(options: TestGatewayOptions = {}): Promise<Harness> {
  const h = await createTestGateway(options);
  open.push(h);
  return h;
}

afterEach(async () => {
  await Promise.all(open.map((h) => h.gateway.close()));
  open = [];
});

const URL_BASE = 'http://localhost/mcp/';

function rpc(method: string, params?: Record<string, unknown>, id: number | null = 1) {
  return { jsonrpc: '2.0', ...(id !== null && { id }), method, ...(params && { params }) };
}

function post(body: unknown, headers: Record<string, string> = {}, slug = 'demo-main'): Request {
  return new Request(URL_BASE + slug, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

/** Parses a JSON or single-message SSE response body into the JSON-RPC message(s). */
async function messages(res: Response): Promise<Record<string, unknown>[]> {
  const text = await res.text();
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    return text
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);
  }
  return [JSON.parse(text) as Record<string, unknown>];
}

async function result(res: Response): Promise<Record<string, unknown>> {
  const all = await messages(res);
  const final = all.find((m) => 'result' in m || 'error' in m);
  if (!final) throw new Error(`no response in ${JSON.stringify(all)}`);
  return final;
}

async function listTools(h: Harness, token = h.aliceToken, slug = 'demo-main') {
  const res = await h.gateway.handle(post(rpc('tools/list'), bearer(token), slug), slug);
  expect(res.status).toBe(200);
  const msg = await result(res);
  return (
    msg.result as {
      tools: {
        name: string;
        annotations: Record<string, unknown>;
        inputSchema: Record<string, unknown>;
      }[];
    }
  ).tools;
}

async function callTool(h: Harness, name: string, args: unknown = {}, token = h.aliceToken) {
  const res = await h.gateway.handle(
    post(rpc('tools/call', { name, arguments: args }), bearer(token)),
    'demo-main',
  );
  expect(res.status).toBe(200);
  return result(res);
}

function expectMcpHeaders(res: Response) {
  expect(res.headers.get('cache-control')).toBe('no-store, no-transform');
  expect(res.headers.get('x-accel-buffering')).toBe('no');
}

describe('edge checks', () => {
  it('answers other methods than POST, GET and DELETE with 405 before authenticating', async () => {
    const h = await setup();
    for (const method of ['PUT', 'PATCH']) {
      const res = await h.gateway.handle(
        new Request(URL_BASE + 'demo-main', { method }),
        'demo-main',
      );
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
      expectMcpHeaders(res);
    }
    expect(h.authenticator.calls).toHaveLength(0);
  });

  it('answers GET and DELETE on a tools instance with 405, after authentication and the 404 rules', async () => {
    const h = await setup();
    for (const method of ['GET', 'DELETE']) {
      const anonymous = await h.gateway.handle(
        new Request(URL_BASE + 'demo-main', { method }),
        'demo-main',
      );
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
      const unknown = await h.gateway.handle(
        new Request(URL_BASE + 'nope', { method, headers: bearer(h.aliceToken) }),
        'nope',
      );
      expect(unknown.status).toBe(404);
      const res = await h.gateway.handle(
        new Request(URL_BASE + 'demo-main', { method, headers: bearer(h.aliceToken) }),
        'demo-main',
      );
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
      expectMcpHeaders(res);
    }
    expect(h.audit.toolCalls).toHaveLength(0);
  });

  it('rejects a Host that does not match PUBLIC_BASE_URL with 403', async () => {
    const h = await setup({ http: staticHttpGuards({ hosts: ['mcp.example.com'] }) });
    const res = await h.gateway.handle(post(rpc('tools/list'), bearer(h.aliceToken)), 'demo-main');
    expect(res.status).toBe(403);
    expect(h.authenticator.calls).toHaveLength(0);
  });

  it('rejects an Origin that is not allowed with 403, accepts listed origins', async () => {
    const h = await setup({ http: staticHttpGuards({ origins: ['https://app.example.com'] }) });
    const bad = await h.gateway.handle(
      post(rpc('tools/list'), { ...bearer(h.aliceToken), origin: 'https://evil.example.net' }),
      'demo-main',
    );
    expect(bad.status).toBe(403);
    expectMcpHeaders(bad);
    const good = await h.gateway.handle(
      post(rpc('tools/list'), { ...bearer(h.aliceToken), origin: 'https://app.example.com' }),
      'demo-main',
    );
    expect(good.status).toBe(200);
  });

  it('requires application/json (415)', async () => {
    const h = await setup();
    const res = await h.gateway.handle(
      post(rpc('tools/list'), { ...bearer(h.aliceToken), 'content-type': 'text/plain' }),
      'demo-main',
    );
    expect(res.status).toBe(415);
  });

  it('rejects bodies over the limit with 413 (declared and streamed)', async () => {
    const h = await setup({ config: { maxBodyBytes: 1024 } });
    const big = rpc('tools/call', { name: 'demo_echo', arguments: { text: 'x'.repeat(2000) } });
    const declared = await h.gateway.handle(post(big, bearer(h.aliceToken)), 'demo-main');
    expect(declared.status).toBe(413);

    const bytes = new TextEncoder().encode(JSON.stringify(big));
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += 100) c.enqueue(bytes.slice(i, i + 100));
        c.close();
      },
    });
    const chunked = new Request(URL_BASE + 'demo-main', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(h.aliceToken) },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    const streamed = await h.gateway.handle(chunked, 'demo-main');
    expect(streamed.status).toBe(413);
    expect(h.authenticator.calls).toHaveLength(0);
  });
});

describe('authentication', () => {
  it('returns the identical 401 for every token failure, before looking at the slug', async () => {
    const h = await setup();
    const revoked = 'zt_revoked_token';
    h.authenticator.add(revoked, testPrincipal());
    h.authenticator.revoke(revoked);
    const cases: Record<string, string>[] = [
      {},
      { authorization: 'Basic eDp5' },
      { authorization: 'Bearer ' },
      { authorization: 'Bearer a b' },
      bearer('zt_unknown'),
      bearer(revoked),
    ];
    const bodies = new Set<string>();
    for (const headers of cases) {
      for (const slug of ['demo-main', 'no-such-instance']) {
        const res = await h.gateway.handle(post(rpc('tools/list'), headers, slug), slug);
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
        expectMcpHeaders(res);
        bodies.add(await res.text());
      }
    }
    expect(bodies.size).toBe(1);
    expect(h.instances.lookups).toBe(0);
  });

  it('switches to 429 once the auth-failure budget is spent', async () => {
    const h = await setup({ rateLimiter: new FakeRateLimiter(2) });
    const statuses = [];
    for (let i = 0; i < 4; i++) {
      const res = await h.gateway.handle(post(rpc('tools/list'), bearer('zt_bad')), 'demo-main');
      statuses.push(res.status);
    }
    expect(statuses).toEqual([401, 401, 429, 429]);
  });

  it('rejects malformed JSON and batches from authenticated callers with 400', async () => {
    const h = await setup();
    const bad = await h.gateway.handle(post('{"jsonrpc":', bearer(h.aliceToken)), 'demo-main');
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: number } }).error.code).toBe(-32700);
    const batch = await h.gateway.handle(
      post([rpc('tools/list'), rpc('tools/list', undefined, 2)], bearer(h.aliceToken)),
      'demo-main',
    );
    expect(batch.status).toBe(400);
  });
});

describe('instance resolution', () => {
  it('returns the identical 404 for every way an instance can be unavailable', async () => {
    const h = await setup();
    const { instance, alice } = h;
    const bodies = new Set<string>();
    const expect404 = async (slug: string, token = h.aliceToken) => {
      const res = await h.gateway.handle(post(rpc('tools/list'), bearer(token), slug), slug);
      expect(res.status).toBe(404);
      expectMcpHeaders(res);
      bodies.add(await res.text());
    };

    await expect404('no-such-instance');
    await expect404('Not_A_Slug!');

    h.instances.put({ ...instance, id: 'x' as InstanceId, slug: 'disabled-one', enabled: false });
    await expect404('disabled-one');
    h.instances.put({ ...instance, id: 'y' as InstanceId, slug: 'deleted-one', deleted: true });
    await expect404('deleted-one');
    h.instances.put({ ...instance, slug: 'unknown-type', connectorType: 'nope' });
    await expect404('unknown-type');

    const limited = testPrincipal({ tokenInstanceIds: ['other' as InstanceId] });
    h.authenticator.add('zt_limited', limited);
    h.policyEngine.grant({
      userId: limited.userId,
      instanceId: instance.id,
      scope: { kind: 'instance' },
    });
    await expect404('demo-main', 'zt_limited');

    h.authenticator.add('zt_nogrant', testPrincipal({ username: 'bob' }));
    await expect404('demo-main', 'zt_nogrant');

    const admin = testPrincipal({ username: 'root', role: 'admin' });
    h.authenticator.add('zt_admin', admin);
    await expect404('demo-main', 'zt_admin');

    expect(bodies.size).toBe(1);
    // Alice still gets in.
    expect((await listTools(h)).length).toBeGreaterThan(0);
    expect(alice.role).toBe('user');
  });

  it('audits tools/call refused at the 401 and 404 stages', async () => {
    const h = await setup();
    const call = rpc('tools/call', { name: 'demo_echo', arguments: { text: 'hi', password: 'p' } });
    await h.gateway.handle(post(call, bearer('zt_bad')), 'demo-main');
    await h.gateway.handle(post(call, bearer(h.aliceToken), 'missing-one'), 'missing-one');
    const limited = testPrincipal({ tokenInstanceIds: [] });
    h.authenticator.add('zt_limited', limited);
    await h.gateway.handle(post(call, bearer('zt_limited')), 'demo-main');
    h.authenticator.add('zt_nogrant', testPrincipal());
    await h.gateway.handle(post(call, bearer('zt_nogrant')), 'demo-main');
    // tools/list is not audited.
    await h.gateway.handle(post(rpc('tools/list'), bearer('zt_bad')), 'demo-main');

    expect(
      h.audit.toolCalls.map((e) => [e.denyReason, e.instanceSlug, e.decision, e.outcome]),
    ).toEqual([
      ['token_invalid', 'demo-main', 'deny', 'not_executed'],
      ['instance_unavailable', 'missing-one', 'deny', 'not_executed'],
      ['token_instance_not_allowed', 'demo-main', 'deny', 'not_executed'],
      ['no_grant', 'demo-main', 'deny', 'not_executed'],
    ]);
    const first = h.audit.toolCalls[0]!;
    expect(first.userId).toBeNull();
    expect(first.toolName).toBe('demo_echo');
    expect(first.argsRedacted).toEqual({ text: 'hi', password: REDACTED });
    expect(h.audit.toolCalls[2]!.instanceId).toBe(h.instance.id);
  });
});

describe('tools/list', () => {
  it('lists permitted tools in name order with schema and risk annotations', async () => {
    const h = await setup();
    const tools = await listTools(h);
    expect(tools.map((t) => t.name)).toEqual([
      'demo_delete',
      'demo_echo',
      'demo_error',
      'demo_failure',
      'demo_note',
      'demo_slow',
      'demo_throw',
      'demo_update',
    ]);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.demo_echo!.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(byName.demo_update!.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
    expect(byName.demo_delete!.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(byName.demo_echo!.inputSchema).toMatchObject({
      type: 'object',
      properties: { text: { type: 'string', maxLength: 1000 } },
      required: ['text'],
    });
    // Defaults make fields optional on the input side.
    expect(byName.demo_slow!.inputSchema.required).toBeUndefined();
  });

  it('filters by grant scope, tool switch and risk caps', async () => {
    const h = await setup();
    const { instance } = h;

    const reader = testPrincipal({ username: 'reader' });
    h.authenticator.add('zt_reader', reader);
    h.policyEngine.grant({
      userId: reader.userId,
      instanceId: instance.id,
      scope: { kind: 'risk', risk: 'read' },
    });
    expect((await listTools(h, 'zt_reader')).map((t) => t.name)).toEqual([
      'demo_echo',
      'demo_error',
      'demo_failure',
      'demo_slow',
      'demo_throw',
    ]);

    const single = testPrincipal({ username: 'single' });
    h.authenticator.add('zt_single', single);
    h.policyEngine.grant({
      userId: single.userId,
      instanceId: instance.id,
      scope: { kind: 'tool', name: 'demo_update' },
    });
    expect((await listTools(h, 'zt_single')).map((t) => t.name)).toEqual(['demo_update']);

    const capped = testPrincipal({ username: 'capped', tokenMaxRisk: 'write' });
    h.authenticator.add('zt_capped', capped);
    h.policyEngine.grant({
      userId: capped.userId,
      instanceId: instance.id,
      scope: { kind: 'instance' },
    });
    expect((await listTools(h, 'zt_capped')).map((t) => t.name)).not.toContain('demo_delete');

    h.policyEngine.disabledTools.set(instance.id, new Set(['demo_echo']));
    expect((await listTools(h)).map((t) => t.name)).not.toContain('demo_echo');

    h.policyEngine.instanceMaxRisk.set(instance.id, 'read');
    expect((await listTools(h)).map((t) => t.name)).toEqual([
      'demo_error',
      'demo_failure',
      'demo_slow',
      'demo_throw',
    ]);
  });

  it('reflects revocation on the next request', async () => {
    const h = await setup();
    expect((await listTools(h)).length).toBe(8);
    h.policyEngine.revokeAll(h.alice.userId);
    const res = await h.gateway.handle(post(rpc('tools/list'), bearer(h.aliceToken)), 'demo-main');
    expect(res.status).toBe(404);
  });
});

describe('tools/call authorization', () => {
  async function expectUnknownTool(h: Harness, name: string, token = h.aliceToken) {
    const msg = await callTool(h, name, { text: 'x', name: 'n', id: 1 }, token);
    expect(msg.error).toEqual({ code: -32602, message: 'Unknown tool' });
    return JSON.stringify(msg.error);
  }

  it('denies with the identical error for every reason and audits the reason', async () => {
    const h = await setup();
    const { instance } = h;
    const errors = new Set<string>();

    errors.add(await expectUnknownTool(h, 'no_such_tool'));

    h.policyEngine.disabledTools.set(instance.id, new Set(['demo_echo']));
    errors.add(await expectUnknownTool(h, 'demo_echo'));
    h.policyEngine.disabledTools.delete(instance.id);

    h.policyEngine.instanceMaxRisk.set(instance.id, 'write');
    errors.add(await expectUnknownTool(h, 'demo_delete'));
    h.policyEngine.instanceMaxRisk.delete(instance.id);

    const capped = testPrincipal({ tokenMaxRisk: 'read' });
    h.authenticator.add('zt_capped', capped);
    h.policyEngine.grant({
      userId: capped.userId,
      instanceId: instance.id,
      scope: { kind: 'instance' },
    });
    errors.add(await expectUnknownTool(h, 'demo_update', 'zt_capped'));

    const single = testPrincipal();
    h.authenticator.add('zt_single', single);
    h.policyEngine.grant({
      userId: single.userId,
      instanceId: instance.id,
      scope: { kind: 'tool', name: 'demo_echo' },
    });
    errors.add(await expectUnknownTool(h, 'demo_update', 'zt_single'));

    h.policyEngine.disabledTools.set(instance.id, new Set(['demo_update']));
    errors.add(await expectUnknownTool(h, 'demo_update'));

    expect(errors.size).toBe(1);
    expect(h.audit.toolCalls.map((e) => e.denyReason)).toEqual([
      'unknown_tool',
      'tool_disabled',
      'instance_max_risk',
      'token_max_risk',
      'no_grant',
      'tool_disabled',
    ]);
    for (const e of h.audit.toolCalls) {
      expect(e).toMatchObject({ decision: 'deny', outcome: 'not_executed', matchedGrantIds: [] });
    }
    expect(h.events.created).toHaveLength(0);
  });

  it('denies with rate_limited once the call budget is spent', async () => {
    const h = await setup({ rateLimiter: new FakeRateLimiter(Infinity, 1) });
    expect((await callTool(h, 'demo_echo', { text: 'a' })).result).toMatchObject({
      content: [{ text: 'main: a' }],
    });
    const limited = (await callTool(h, 'demo_echo', { text: 'b' })).result as { isError: boolean };
    expect(limited.isError).toBe(true);
    expect(h.audit.toolCalls.map((e) => [e.decision, e.denyReason, e.outcome])).toEqual([
      ['allow', null, 'ok'],
      ['deny', 'rate_limited', 'not_executed'],
    ]);
  });
});

describe('tools/call execution', () => {
  it('runs a permitted tool and audits it', async () => {
    const h = await setup();
    const msg = await callTool(h, 'demo_echo', { text: 'hello', apiToken: 'sekrit' });
    // Unknown keys are stripped by zod; the call succeeds.
    expect(msg.result).toMatchObject({ content: [{ type: 'text', text: 'main: hello' }] });
    expect(h.secretBox.opened).toEqual([`instance:${h.instance.id}`]);
    const [event] = h.audit.toolCalls;
    expect(event).toMatchObject({
      decision: 'allow',
      denyReason: null,
      outcome: 'ok',
      toolName: 'demo_echo',
      risk: 'read',
      username: 'alice',
      userId: h.alice.userId,
      tokenId: h.alice.tokenId,
      instanceId: h.instance.id,
      instanceSlug: 'demo-main',
      sourceIp: '127.0.0.1',
      matchedGrantIds: [h.aliceGrant],
      argsRedacted: { text: 'hello', apiToken: REDACTED },
    });
    expect(event!.argsSha256).toHaveLength(32);
    expect(event!.durationMs).toBeGreaterThanOrEqual(0);
    expect(event!.resultBytes).toBeGreaterThan(0);
  });

  it("writes the tool's own audit view of the arguments and hashes the full arguments", async () => {
    const h = await setup();
    await callTool(h, 'demo_note', { to: 'bob', body: 'private text' });
    await callTool(h, 'demo_note', { to: 'bob', body: 'x'.repeat(200) });
    await callTool(h, 'demo_note', { to: 'boom', body: 'private text' });
    h.policyEngine.disabledTools.set(h.instance.id, new Set(['demo_note']));
    await callTool(h, 'demo_note', { to: 'bob', body: 'private text' });
    h.policyEngine.disabledTools.delete(h.instance.id);
    h.authenticator.add('zt_nogrant', testPrincipal());
    await h.gateway.handle(
      post(
        rpc('tools/call', { name: 'demo_note', arguments: { to: 'bob', body: 'private text' } }),
        bearer('zt_nogrant'),
      ),
      'demo-main',
    );

    const [ok, invalid, failed, disabled, early] = h.audit.toolCalls;
    expect(ok).toMatchObject({ outcome: 'ok', argsRedacted: { to: 'bob', body: '12 chars' } });
    expect(invalid).toMatchObject({
      outcome: 'tool_error',
      argsRedacted: { redactForAudit: 'unvalidated', keys: ['to', 'body'] },
    });
    expect(failed).toMatchObject({
      outcome: 'ok',
      argsRedacted: { redactForAudit: 'failed', keys: ['to', 'body'] },
    });
    expect(disabled).toMatchObject({
      denyReason: 'tool_disabled',
      argsRedacted: { to: 'bob', body: '12 chars' },
    });
    expect(early).toMatchObject({
      denyReason: 'no_grant',
      argsRedacted: { to: 'bob', body: '12 chars' },
    });
    expect(JSON.stringify(h.audit.toolCalls)).not.toContain('private text');
    // the hash is over the full arguments, so equal views of different bodies hash differently
    expect(ok!.argsSha256!.equals(disabled!.argsSha256!)).toBe(true);
    expect(ok!.argsSha256!.equals(invalid!.argsSha256!)).toBe(false);
  });

  it('hashes canonical arguments independent of key order', async () => {
    const h = await setup();
    await callTool(h, 'demo_update', { name: 'a', extra: { b: 1, a: 2 } });
    await callTool(h, 'demo_update', { extra: { a: 2, b: 1 }, name: 'a' });
    const [a, b] = h.audit.toolCalls;
    expect(a!.argsSha256!.equals(b!.argsSha256!)).toBe(true);
  });

  it('turns validation failures into error results', async () => {
    const h = await setup();
    const msg = await callTool(h, 'demo_echo', { text: 42 });
    const res = msg.result as { isError: boolean; content: { text: string }[] };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/^Invalid arguments:\n- text: /);
    expect(h.audit.toolCalls[0]).toMatchObject({ decision: 'allow', outcome: 'tool_error' });
    expect(h.events.created).toHaveLength(0);
  });

  it('maps thrown errors to a generic error result without internals', async () => {
    const h = await setup();
    const msg = await callTool(h, 'demo_throw');
    const text = JSON.stringify(msg);
    expect(text).not.toMatch(/ECONNREFUSED|10\.0\.0\.1|PVEAPIToken|leak/);
    expect(msg.result).toMatchObject({ isError: true });
    expect(h.audit.toolCalls[0]!.outcome).toBe('upstream_error');
  });

  it('records error results as tool_error', async () => {
    const h = await setup();
    const msg = await callTool(h, 'demo_error');
    expect(msg.result).toMatchObject({ isError: true, content: [{ text: 'upstream said no' }] });
    expect(h.audit.toolCalls[0]!.outcome).toBe('tool_error');
  });

  it.each([
    ['unavailable', undefined, 'upstream_error', null],
    ['unauthenticated', 401, 'upstream_error', 401],
    ['tls_error', undefined, 'upstream_error', null],
    ['upstream_error', 500, 'upstream_error', 500],
    ['timeout', undefined, 'timeout', null],
    ['not_found', 404, 'tool_error', 404],
    ['permission_denied', 403, 'tool_error', 403],
    ['invalid_argument', 400, 'tool_error', 400],
  ] as const)(
    'audits a structured %s failure as %s with the upstream status',
    async (code, status, outcome, recorded) => {
      const h = await setup();
      const msg = await callTool(h, 'demo_failure', {
        code,
        ...(status !== undefined && { status }),
      });
      expect(msg.result).toMatchObject({ isError: true, structuredContent: { code } });
      // The gateway-only failure info never reaches the client.
      expect(JSON.stringify(msg.result)).not.toContain('upstreamStatus');
      expect(msg.result).not.toHaveProperty('failure');
      expect(h.audit.toolCalls[0]).toMatchObject({ outcome, upstreamStatus: recorded });
    },
  );

  it('ignores an implausible upstream status', async () => {
    const h = await setup();
    await callTool(h, 'demo_failure', { code: 'upstream_error', status: 42 });
    expect(h.audit.toolCalls[0]).toMatchObject({ outcome: 'upstream_error', upstreamStatus: null });
  });

  it('aborts tools that exceed the timeout', async () => {
    const h = await setup({ config: { toolTimeoutMs: 100 } });
    const msg = await callTool(h, 'demo_slow', { steps: 3, intervalMs: 1000 });
    expect(msg.result).toMatchObject({ isError: true });
    expect(JSON.stringify(msg.result)).toContain('did not finish');
    expect(h.audit.toolCalls[0]!.outcome).toBe('timeout');
    expect(h.events.aborts).toEqual([{ step: 1, reason: 'TimeoutError' }]);
  });

  it('reports an unavailable instance when secrets cannot be opened', async () => {
    const h = await setup();
    h.instances.update('demo-main', {
      revision: 2,
      sealedSecrets: await h.secretBox.sealJson('another-instance', { apiToken: 'x' }),
    });
    const msg = await callTool(h, 'demo_echo', { text: 'x' });
    expect(msg.result).toMatchObject({
      isError: true,
      content: [{ text: 'The instance is currently unavailable.' }],
    });
    expect(h.audit.toolCalls[0]!.outcome).toBe('upstream_error');
  });

  it('streams progress over SSE when the client sends a progress token', async () => {
    const h = await setup();
    const res = await h.gateway.handle(
      post(
        rpc('tools/call', {
          name: 'demo_slow',
          arguments: { steps: 3, intervalMs: 10 },
          _meta: { progressToken: 'p1' },
        }),
        bearer(h.aliceToken),
      ),
      'demo-main',
    );
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expectMcpHeaders(res);
    const all = await messages(res);
    const progress = all.filter((m) => m.method === 'notifications/progress');
    expect(progress.map((m) => (m.params as { progress: number }).progress)).toEqual([1, 2, 3]);
    expect(all.at(-1)).toHaveProperty('result');
  });

  it('sends no progress without a progress token', async () => {
    const h = await setup();
    const res = await h.gateway.handle(
      post(
        rpc('tools/call', { name: 'demo_slow', arguments: { steps: 2, intervalMs: 5 } }),
        bearer(h.aliceToken),
      ),
      'demo-main',
    );
    const all = await messages(res);
    expect(all.filter((m) => m.method === 'notifications/progress')).toHaveLength(0);
  });
});

describe('close', () => {
  const slowCall = (h: Harness, intervalMs: number) =>
    h.gateway.handle(
      post(
        rpc('tools/call', { name: 'demo_slow', arguments: { steps: 2, intervalMs } }),
        bearer(h.aliceToken),
      ),
      'demo-main',
    );
  /** Waits until the gateway is inside the tool handler (the client was created for it). */
  async function untilRunning(h: Harness) {
    for (let i = 0; i < 100 && h.events.created.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(h.events.created).toHaveLength(1);
  }

  it('lets a running tool call finish and write its audit row before it resolves', async () => {
    const h = await setup();
    const pending = slowCall(h, 100);
    await untilRunning(h);

    await h.gateway.close({ drainMs: 5_000 });
    // Shutdown closes the database pool right after this; the audit row must already be written.
    expect(h.audit.toolCalls).toHaveLength(1);
    expect(h.audit.toolCalls[0]).toMatchObject({ toolName: 'demo_slow', outcome: 'ok' });
    expect(h.events.aborts).toEqual([]);
    expect(await result(await pending)).toHaveProperty('result.structuredContent.steps', 2);
  });

  it('cancels calls still running after the drain window and audits them as cancelled', async () => {
    const h = await setup();
    const pending = slowCall(h, 10_000);
    await untilRunning(h);

    await h.gateway.close({ drainMs: 50 });
    expect(h.audit.toolCalls).toHaveLength(1);
    expect(h.audit.toolCalls[0]).toMatchObject({ toolName: 'demo_slow', outcome: 'cancelled' });
    expect(h.events.aborts).toEqual([{ step: 1, reason: 'AbortError' }]);
    await pending;
  });
});
