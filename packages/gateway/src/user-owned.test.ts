import { defineConnector, defineTool, effectiveTargets, ok } from '@zorma/connector-sdk';
import type { UpstreamTls } from '@zorma/connector-sdk';
import { type InstanceId, newId } from '@zorma/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ClientCache } from './client-cache.ts';
import { createGateway } from './gateway.ts';
import { createTestGateway, testPrincipal } from './testing.ts';
import type { Gateway, GatewayInstance } from './types.ts';

// User-owned instances at the gateway: the owner needs no grant, everybody else (administrators
// included) gets exactly what a slug that was never issued gets.

type Harness = Awaited<ReturnType<typeof createTestGateway>>;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

function post(slug: string, token: string, body: unknown): Request {
  return new Request(`http://localhost/mcp/${slug}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}
const listRequest = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const callRequest = (name: string, args: unknown = {}) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});

async function body(res: Response): Promise<{ result?: unknown; error?: unknown }> {
  const text = await res.text();
  const line = (res.headers.get('content-type') ?? '').includes('text/event-stream')
    ? text
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6))
        .at(-1)!
    : text;
  return JSON.parse(line) as { result?: unknown; error?: unknown };
}

/** Comparable essence of a response: status, the headers that matter and the body. */
async function shape(res: Response) {
  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    wwwAuthenticate: res.headers.get('www-authenticate'),
    cacheControl: res.headers.get('cache-control'),
    body: await res.text(),
  };
}

async function setup() {
  const h = await createTestGateway();
  closers.push(() => h.gateway.close());
  const owner = testPrincipal({ username: 'olivia' });
  h.authenticator.add('zt_owner', owner);
  const id = newId<InstanceId>();
  const owned: GatewayInstance = {
    ...h.instance,
    id,
    slug: 'home-lab-x7k2p9qa',
    ownerUserId: owner.userId,
    config: { label: 'home', revision: 1 },
    sealedSecrets: await h.secretBox.sealJson(id, { apiToken: 'owner-secret' }),
    tls: { mode: 'system', targets: 'public' },
  };
  h.instances.put(owned);
  h.policyEngine.owners.set(id, owner.userId);
  return { h, owner, owned };
}

function strangers(h: Harness, owned: GatewayInstance) {
  const other = testPrincipal({ username: 'bob' });
  const admin = testPrincipal({ username: 'root', role: 'admin' });
  // A grant holder: the row exists in the fake engine, and must give nothing.
  const granted = testPrincipal({ username: 'carol' });
  h.policyEngine.grant({
    userId: granted.userId,
    instanceId: owned.id,
    scope: { kind: 'instance' },
  });
  const adminGranted = testPrincipal({ username: 'root2', role: 'admin' });
  h.policyEngine.grant({
    userId: adminGranted.userId,
    instanceId: owned.id,
    scope: { kind: 'instance' },
  });
  // A token whose allow-list names the instance.
  const listed = testPrincipal({ username: 'dave', tokenInstanceIds: [owned.id] });
  const tokens = {
    zt_other: other,
    zt_admin: admin,
    zt_granted: granted,
    zt_admin_granted: adminGranted,
    zt_listed: listed,
  };
  for (const [token, principal] of Object.entries(tokens)) h.authenticator.add(token, principal);
  return tokens;
}

describe('user-owned instances at the gateway', () => {
  it('serves the owner without any grant and records the owner on the audit row', async () => {
    const { h, owner, owned } = await setup();
    const list = await h.gateway.handle(post(owned.slug, 'zt_owner', listRequest), owned.slug);
    expect(list.status).toBe(200);
    const tools = ((await body(list)).result as { tools: { name: string }[] }).tools;
    expect(tools.map((t) => t.name)).toContain('demo_echo');

    const call = await h.gateway.handle(
      post(owned.slug, 'zt_owner', callRequest('demo_echo', { text: 'hi' })),
      owned.slug,
    );
    expect((await body(call)).result).toMatchObject({ content: [{ text: 'home: hi' }] });
    expect(h.audit.toolCalls).toHaveLength(1);
    expect(h.audit.toolCalls[0]).toMatchObject({
      decision: 'allow',
      userId: owner.userId,
      instanceId: owned.id,
      instanceSlug: owned.slug,
      instanceOwnerId: owner.userId,
      matchedGrantIds: [],
    });
  });

  it('records no owner for calls on admin-managed instances', async () => {
    const { h } = await setup();
    await h.gateway.handle(
      post('demo-main', h.aliceToken, callRequest('demo_echo', { text: 'hi' })),
      'demo-main',
    );
    expect(h.audit.toolCalls[0]).toMatchObject({
      instanceId: h.instance.id,
      instanceOwnerId: null,
    });
  });

  it('answers everybody else exactly like a slug that does not exist', async () => {
    const { h, owned } = await setup();
    const tokens = strangers(h, owned);
    for (const request of [listRequest, callRequest('demo_echo', { text: 'hi' })]) {
      for (const token of Object.keys(tokens)) {
        const lookupsBefore = h.policyEngine.calls.length;
        const foreign = await shape(
          await h.gateway.handle(post(owned.slug, token, request), owned.slug),
        );
        const unknown = await shape(
          await h.gateway.handle(post('no-such-server', token, request), 'no-such-server'),
        );
        expect({ token, ...foreign }).toEqual({ token, ...unknown });
        expect(foreign.status).toBe(404);
        // Dropped before the policy engine, the client cache or the connector are involved.
        expect(h.policyEngine.calls.length).toBe(lookupsBefore);
      }
    }
    expect(h.events.created).toHaveLength(0);
    expect(h.secretBox.opened).toEqual([]);
  });

  it('audits such a call like one to an unknown slug: no instance id, no owner', async () => {
    const { h, owned } = await setup();
    const tokens = strangers(h, owned);
    for (const token of Object.keys(tokens)) {
      await h.gateway.handle(
        post(owned.slug, token, callRequest('demo_echo', { text: 'hi' })),
        owned.slug,
      );
      await h.gateway.handle(
        post('no-such-server', token, callRequest('demo_echo', { text: 'hi' })),
        'no-such-server',
      );
    }
    const rows = h.audit.toolCalls;
    expect(rows).toHaveLength(Object.keys(tokens).length * 2);
    for (let i = 0; i < rows.length; i += 2) {
      const foreign = rows[i]!;
      const unknown = rows[i + 1]!;
      expect(foreign).toMatchObject({
        decision: 'deny',
        denyReason: 'instance_unavailable',
        instanceId: null,
        instanceOwnerId: null,
        instanceSlug: owned.slug,
        outcome: 'not_executed',
      });
      // Identical to the unknown-slug row except for the slug the caller typed and the request id.
      expect({ ...foreign, instanceSlug: '', requestId: '' }).toEqual({
        ...unknown,
        instanceSlug: '',
        requestId: '',
      });
    }
  });

  it('applies the usual caps to the owner', async () => {
    const { h, owner, owned } = await setup();
    const expect404 = async (token: string) => {
      const res = await h.gateway.handle(post(owned.slug, token, listRequest), owned.slug);
      expect(res.status).toBe(404);
    };

    // Token allow-list that does not name the instance.
    h.authenticator.add(
      'zt_owner_limited',
      testPrincipal({ userId: owner.userId, tokenInstanceIds: [h.instance.id] }),
    );
    await expect404('zt_owner_limited');

    // Token risk cap and tool switch.
    h.authenticator.add(
      'zt_owner_read',
      testPrincipal({ userId: owner.userId, tokenMaxRisk: 'read' }),
    );
    const readOnly = await h.gateway.handle(
      post(owned.slug, 'zt_owner_read', listRequest),
      owned.slug,
    );
    const readTools = ((await body(readOnly)).result as { tools: { name: string }[] }).tools;
    expect(readTools.map((t) => t.name)).not.toContain('demo_update');
    h.policyEngine.disabledTools.set(owned.id, new Set(['demo_echo']));
    const denied = await h.gateway.handle(
      post(owned.slug, 'zt_owner', callRequest('demo_echo', { text: 'hi' })),
      owned.slug,
    );
    expect((await body(denied)).error).toMatchObject({ code: -32602, message: 'Unknown tool' });
    expect(h.audit.toolCalls.at(-1)).toMatchObject({
      denyReason: 'tool_disabled',
      instanceOwnerId: owner.userId,
    });

    // Disabled and deleted.
    h.instances.update(owned.slug, { enabled: false });
    await expect404('zt_owner');
    h.instances.update(owned.slug, { enabled: true, deleted: true });
    await expect404('zt_owner');

    // A revoked token (what disabling or deleting the owner does) is a 401 like any other.
    h.authenticator.revoke('zt_owner');
    const res = await h.gateway.handle(post(owned.slug, 'zt_owner', listRequest), owned.slug);
    expect(res.status).toBe(401);
  });
});

describe('target-address policy at the gateway', () => {
  /** A connector that reports the policy it was built and called under. */
  function probeConnector() {
    const seen: { built: UpstreamTls[]; ambientAtBuild: string[]; ambientInHandler: string[] } = {
      built: [],
      ambientAtBuild: [],
      ambientInHandler: [],
    };
    const connector = defineConnector({
      type: 'demo',
      displayName: 'Probe',
      version: '1.0.0',
      configSchema: z.object({ label: z.string(), revision: z.number().int().default(1) }),
      secretSchema: z.object({ apiToken: z.string().min(1) }),
      createClient: async (_cfg, _secrets, tls) => {
        seen.built.push(tls);
        seen.ambientAtBuild.push(effectiveTargets());
        return { id: seen.built.length };
      },
      testConnection: async () => ({ ok: true }),
      tools: [
        defineTool({
          name: 'where',
          title: 'Where',
          description: 'Reports the ambient target policy.',
          risk: 'read',
          input: z.object({}),
          handler: async () => {
            await Promise.resolve();
            seen.ambientInHandler.push(effectiveTargets());
            return ok('done');
          },
        }),
      ],
    });
    return { connector, seen };
  }

  async function probeGateway() {
    const { h, owner, owned } = await setup();
    const { connector, seen } = probeConnector();
    const clientCache = new ClientCache({ drainMs: 0 });
    const gateway: Gateway = createGateway({
      ...h.deps,
      connectors: { get: (type) => (type === 'demo' ? connector : undefined) },
      clientCache,
    });
    closers.push(() => gateway.close());
    const call = async (slug: string, token: string) => {
      const res = await gateway.handle(post(slug, token, callRequest('where')), slug);
      expect((await body(res)).result).toMatchObject({ content: [{ text: 'done' }] });
    };
    return { h, owner, owned, seen, call, clientCache };
  }

  it('builds and runs a restricted instance under the public-only policy, and others without', async () => {
    const { h, owned, seen, call } = await probeGateway();
    await call(owned.slug, 'zt_owner');
    await call('demo-main', h.aliceToken);
    expect(seen.built).toEqual([{ mode: 'system', targets: 'public' }, { mode: 'system' }]);
    expect(seen.ambientAtBuild).toEqual(['public', 'any']);
    expect(seen.ambientInHandler).toEqual(['public', 'any']);
    // Nothing leaks out of the request.
    expect(effectiveTargets()).toBe('any');
  });

  it('never reuses a client across a policy change', async () => {
    const { h, owned, seen, call } = await probeGateway();
    await call(owned.slug, 'zt_owner');
    await call(owned.slug, 'zt_owner');
    expect(seen.built).toHaveLength(1);

    // The administrator allows private targets: same revision, new client.
    h.instances.update(owned.slug, { tls: { mode: 'system' } });
    await call(owned.slug, 'zt_owner');
    expect(seen.built.at(-1)).toEqual({ mode: 'system' });
    expect(seen.ambientInHandler.at(-1)).toBe('any');

    // And takes it back: the unrestricted client must not serve another call.
    h.instances.update(owned.slug, { tls: { mode: 'system', targets: 'public' } });
    await call(owned.slug, 'zt_owner');
    expect(seen.built).toHaveLength(3);
    expect(seen.built.at(-1)).toEqual({ mode: 'system', targets: 'public' });
    expect(seen.ambientInHandler.at(-1)).toBe('public');
  });
});
