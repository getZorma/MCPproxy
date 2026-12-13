/**
 * User-owned MCP servers end to end: real MySQL, the real services from the composition root,
 * the wired gateway, the real Proxmox connector against the fake PVE HTTPS server (which listens
 * on the loopback interface, i.e. exactly the kind of address a user must not reach by default),
 * and the official MCP client.
 */
import { randomBytes } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createCallRateLimiter, createSecretBox, createTokenUsageTracker } from '@zorma/auth';
import { noopLogger } from '@zorma/connector-sdk';
import {
  FAKE_TOKEN_ID,
  FAKE_TOKEN_SECRET,
  startFakePve,
  type FakePve,
} from '@zorma/connector-proxmox/testing';
import { syncConnectorCatalogue, type InstanceDto } from '@zorma/core';
import { auditToolCalls, instances as instancesTable } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { ClientCache, createGateway, type Gateway } from '@zorma/gateway';
import { ErrorCode, parseConfig, type Result, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGatewayDeps } from './gateway-deps';
import { createServices, type Services, type UserActor } from './services';

const HOST = 'mcp.example.test';
const PASSWORD = 'correct horse battery staple 42';

function value<T, E>(result: Result<T, E>): T {
  if (!result.ok) throw new Error(`unexpected failure: ${JSON.stringify(result.error)}`);
  return result.value;
}

function actorOf(id: UserId, username: string, role: 'admin' | 'user'): UserActor {
  return { kind: 'user', userId: id, username, role, ip: '203.0.113.9', requestId: 'e2e' };
}

function text(result: { content: unknown }): string {
  return (result.content as { type: string; text?: string }[]).map((c) => c.text ?? '').join('');
}

describe.skipIf(!hasTestDatabase())('user-owned servers end to end (MySQL, fake PVE)', () => {
  let t: TestDatabase;
  let fake: FakePve;
  let services: Services;
  let gateway: Gateway;
  let admin: UserActor;
  let alice: UserActor;
  let bob: UserActor;
  let own: InstanceDto;
  let managed: InstanceDto;
  const tokens: Record<'alice' | 'bob' | 'admin', string> = { alice: '', bob: '', admin: '' };
  const clients: Client[] = [];

  async function fetchGateway(input: string | URL | Request, init?: RequestInit) {
    const req = new Request(input, init);
    req.headers.set('host', HOST);
    req.headers.set('x-forwarded-for', '198.51.100.20');
    const slug = new URL(req.url).pathname.split('/').at(-1)!;
    return gateway.handle(req, slug);
  }

  async function connect(bearer: string, slug: string): Promise<Client> {
    const client = new Client({ name: 'e2e', version: '1.0.0' }, { logger: {} });
    const transport = new StreamableHTTPClientTransport(new URL(`https://${HOST}/mcp/${slug}`), {
      fetch: fetchGateway,
      authProvider: { token: async () => bearer },
    });
    await client.connect(transport);
    clients.push(client);
    return client;
  }

  async function raw(bearer: string, slug: string, method = 'tools/list') {
    const response = await fetchGateway(`https://${HOST}/mcp/${slug}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        ...(method === 'tools/call' && { params: { name: 'pve_guest_list', arguments: {} } }),
      }),
    });
    return { status: response.status, body: await response.text() };
  }

  const ownInput = () => ({
    connectorType: 'proxmox',
    slug: 'home-lab',
    displayName: 'Home lab',
    config: { baseUrl: fake.url },
    secrets: { tokenId: FAKE_TOKEN_ID, tokenSecret: FAKE_TOKEN_SECRET },
    tls: { mode: 'pinned' as const, fingerprintSha256: fake.fingerprintSha256 },
    reauthenticated: false,
  });

  const allowPrivateTargets = async (allowed: boolean) =>
    value(
      await services.settings.set(admin, 'user_instances.allow_private_targets', allowed, {
        reauthenticated: true,
      }),
    );

  async function person(username: string): Promise<UserActor> {
    const { user, invite } = value(
      await services.users.createUser(admin, { username, role: 'user', kind: 'human' }),
    );
    value(await services.users.acceptInvite(invite!.token, PASSWORD));
    return actorOf(user.id, username, 'user');
  }

  beforeAll(async () => {
    t = await createTestDatabase();
    fake = await startFakePve({ taskDurationMs: 20 });
    services = createServices({
      config: parseConfig({
        DATABASE_URL: t.url,
        PUBLIC_BASE_URL: `https://${HOST}`,
        MASTER_KEY_FILE: '/not/used/in/this/test',
        TRUSTED_PROXY_HOPS: '1',
      }),
      db: t.db,
      pool: t.pool,
      secretBox: createSecretBox({ current: randomBytes(32) }),
      callRateLimiter: createCallRateLimiter({
        callsPerMinute: 10_000,
        writeCallsPerMinute: 10_000,
      }),
      tokenUsage: createTokenUsageTracker(),
      policyCacheTtlMs: 0,
    });
    await syncConnectorCatalogue(t.db, services.connectors.list());
    gateway = createGateway(
      createGatewayDeps(services, {
        log: noopLogger,
        clientCache: new ClientCache({ drainMs: 0 }),
      }),
    );

    const code = value(await services.setup.issueCode()).code;
    const created = value(await services.setup.createFirstAdmin(code, 'root', PASSWORD, null));
    admin = actorOf(created.userId, 'root', 'admin');
    alice = await person('alice');
    bob = await person('bob');

    managed = value(
      await services.instances.createInstance(admin, {
        ...ownInput(),
        slug: 'pve-managed',
        displayName: 'Managed cluster',
      }),
    );
    for (const [name, actor] of [
      ['alice', alice],
      ['bob', bob],
      ['admin', admin],
    ] as const) {
      tokens[name] = value(
        await services.tokens.create(actor, { name: 'laptop', reauthenticated: true }),
      ).plaintext;
    }
  });

  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => {});
    await gateway?.close();
    await fake?.close();
    await t?.drop();
  });

  it('refuses a loopback target by default, at the connection test and at creation', async () => {
    expect(value(await services.userInstances.limits(alice))).toEqual({
      enabled: true,
      maxPerUser: 10,
      used: 0,
      allowPrivateTargets: false,
    });
    const before = fake.requests.length;
    for (const attempt of [
      services.userInstances.probe(alice, ownInput()),
      services.userInstances.create(alice, ownInput()),
    ]) {
      const result = await attempt;
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe(ErrorCode.ValidationFailed);
        expect(Object.keys(result.error.fieldErrors ?? {})).toEqual(['config.baseUrl']);
      }
    }
    // The upstream was never contacted.
    expect(fake.requests.length).toBe(before);
    // An administrator's instance on the same address is not affected.
    expect(value(await services.instances.probeExisting(admin, managed.id)).ok).toBe(true);
  });

  it('lets the owner create and use a server once private targets are allowed, without any grant', async () => {
    await allowPrivateTargets(true);
    expect(value(await services.userInstances.probe(alice, ownInput())).ok).toBe(true);
    own = value(await services.userInstances.create(alice, ownInput()));
    expect(own.slug).toMatch(/^home-lab-[a-z2-9]{8}$/);
    expect(own.ownerUserId).toBe(alice.userId);
    expect(value(await services.userInstances.test(alice, own.slug)).ok).toBe(true);

    const client = await connect(tokens.alice, own.slug);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('pve_guest_list');
    expect(names).toContain('pve_guest_delete');
    const listed = await client.callTool({ name: 'pve_guest_list', arguments: {} });
    expect(listed.isError).toBeFalsy();
    expect(text(listed)).toContain('web01');

    // The owner's caps apply: risk cap of the instance, tool switch, token allow-list.
    value(await services.userInstances.setMaxRisk(alice, own.id, 'read'));
    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain(
      'pve_guest_delete',
    );
    value(await services.userInstances.setToolEnabled(alice, own.id, 'pve_guest_list', false));
    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain(
      'pve_guest_list',
    );
    value(await services.userInstances.setToolEnabled(alice, own.id, 'pve_guest_list', true));
  });

  it('answers everybody else, administrators included, like a slug that does not exist', async () => {
    const unknownSlug = 'home-lab-zzzzzzzz';
    for (const who of ['bob', 'admin'] as const) {
      for (const method of ['tools/list', 'tools/call']) {
        const foreign = await raw(tokens[who], own.slug, method);
        const unknown = await raw(tokens[who], unknownSlug, method);
        expect(foreign).toEqual(unknown);
        expect(foreign.status).toBe(404);
      }
    }
    // The denied calls were recorded like calls to an unknown slug: no instance, no owner.
    const rows = await t.db
      .select()
      .from(auditToolCalls)
      .where(eq(auditToolCalls.instanceSlug, own.slug));
    const foreignRows = rows.filter((row) => row.userId !== alice.userId);
    expect(foreignRows).toHaveLength(2);
    for (const row of foreignRows) {
      expect(row).toMatchObject({
        decision: 'deny',
        denyReason: 'instance_unavailable',
        instanceId: null,
        instanceOwnerId: null,
      });
    }
  });

  it('gives an administrator nothing in the dashboard services either', async () => {
    const list = value(await services.instances.listInstances(admin, { includeDeleted: true }));
    expect(list.map((instance) => instance.slug)).toEqual([managed.slug]);
    for (const target of [own.id, own.slug]) {
      const found = await services.instances.getInstance(admin, target);
      expect(found.ok ? null : found.error.code).toBe(ErrorCode.NotFound);
      const viaUserService = await services.userInstances.get(admin, target);
      expect(viaUserService.ok ? null : viaUserService.error.code).toBe(ErrorCode.NotFound);
    }
    for (const subject of [
      { kind: 'user' as const, userId: admin.userId },
      { kind: 'user' as const, userId: bob.userId },
    ]) {
      const grant = await services.grants.createGrant(admin, {
        instanceId: own.id,
        subject,
        scope: { kind: 'instance' },
        reauthenticated: true,
        confirmSlug: own.slug,
      });
      expect(grant.ok ? null : grant.error.code).toBe(ErrorCode.NotFound);
    }
    // Still a 404 for the administrator's token afterwards.
    expect((await raw(tokens.admin, own.slug)).status).toBe(404);

    // The audit log: the owner's calls are not there, the events only as bare facts.
    const calls = value(await services.auditLog.listToolCalls(admin, {}, { limit: 200 }));
    expect(calls.items.some((call) => call.instanceId === own.id)).toBe(false);
    const events = value(await services.auditLog.listAdminEvents(admin, { targetId: own.id }));
    expect(events.items.length).toBeGreaterThan(0);
    for (const event of events.items) {
      expect(event).toMatchObject({ targetLabel: null, diff: null, actorUserId: alice.userId });
    }
    // The owner reads both.
    const ownCalls = value(await services.userInstances.listToolCalls(alice, own.slug));
    expect(ownCalls.items.map((call) => call.toolName)).toContain('pve_guest_list');
    const ownEvents = value(await services.userInstances.listEvents(alice, own.slug));
    expect(ownEvents.items.at(-1)).toMatchObject({
      action: 'user_instance.create',
      targetLabel: own.slug,
    });
  });

  it('explains access: own servers for the user only', async () => {
    const mine = await services.explainOwnAccess(alice);
    expect(mine.map((entry) => [entry.slug, entry.owned])).toEqual([[own.slug, true]]);
    expect(await services.explainAccess(alice.userId)).toEqual([]);
    expect(await services.explainOwnAccess(bob)).toEqual([]);
  });

  it('limits tokens to own servers, and never to somebody else’s', async () => {
    const limited = value(
      await services.tokens.create(alice, {
        name: 'home only',
        instanceIds: [own.id],
        maxRisk: 'read',
        reauthenticated: false,
      }),
    );
    expect((await raw(limited.plaintext, own.slug)).status).toBe(200);
    expect((await raw(limited.plaintext, managed.slug)).status).toBe(404);

    for (const actor of [bob, admin]) {
      const foreign = await services.tokens.create(actor, {
        name: 'not mine',
        instanceIds: [own.id],
        maxRisk: 'read',
        reauthenticated: false,
      });
      expect(foreign.ok ? null : foreign.error.fieldErrors).toEqual({
        instanceIds: ['One of the instances does not exist.'],
      });
    }

    // An administrator looking at Alice's tokens learns that one entry is private, not which.
    const seenByAdmin = value(await services.tokens.list(admin, { userId: alice.userId }));
    const token = seenByAdmin.find((entry) => entry.name === 'home only')!;
    expect(token).toMatchObject({ instanceIds: [], hiddenInstanceCount: 1 });
    expect(JSON.stringify(seenByAdmin)).not.toContain(own.id);
    const seenByAlice = value(await services.tokens.list(alice));
    expect(seenByAlice.find((entry) => entry.name === 'home only')!.instanceIds).toEqual([own.id]);
  });

  it('cuts the connection to a private target the moment the setting is switched off', async () => {
    const client = await connect(tokens.alice, own.slug);
    expect((await client.callTool({ name: 'pve_guest_list', arguments: {} })).isError).toBeFalsy();

    await allowPrivateTargets(false);
    const before = fake.requests.length;
    const refused = await client.callTool({ name: 'pve_guest_list', arguments: {} });
    expect(refused.isError).toBe(true);
    expect(text(refused)).not.toMatch(/web01|127\.0\.0\.1/);
    // The connection test and the health check are refused the same way.
    const test = value(await services.userInstances.test(alice, own.id));
    expect(test).toMatchObject({ ok: false, kind: 'network' });
    // Neither of them reached the upstream.
    expect(fake.requests.length).toBe(before);
    await services.checkInstanceHealth(new AbortController().signal);
    const [row] = await t.db.select().from(instancesTable).where(eq(instancesTable.id, own.id));
    expect(row).toMatchObject({ lastTestOk: false });
    // The administrator's instance on the same address keeps working.
    const [managedRow] = await t.db
      .select()
      .from(instancesTable)
      .where(eq(instancesTable.id, managed.id));
    expect(managedRow).toMatchObject({ lastTestOk: true });

    await allowPrivateTargets(true);
    expect((await client.callTool({ name: 'pve_guest_list', arguments: {} })).isError).toBeFalsy();
  });

  it('keeps existing servers working while creation is switched off', async () => {
    value(await services.settings.set(admin, 'user_instances.enabled', false));
    const refused = await services.userInstances.create(alice, ownInput());
    expect(refused.ok ? null : refused.error.code).toBe(ErrorCode.Forbidden);
    expect((await raw(tokens.alice, own.slug)).status).toBe(200);
    value(await services.settings.set(admin, 'user_instances.enabled', true));
  });

  it('enforces the personal limit from the settings', async () => {
    value(await services.settings.set(admin, 'user_instances.max_per_user', 1));
    const refused = await services.userInstances.create(alice, ownInput());
    expect(refused.ok ? null : refused.error.code).toBe(ErrorCode.Conflict);
    // Bob has none yet.
    const bobs = value(await services.userInstances.create(bob, ownInput()));
    expect(bobs.slug).not.toBe(own.slug);
    expect((await raw(tokens.alice, bobs.slug)).status).toBe(404);
    expect((await raw(tokens.bob, bobs.slug)).status).toBe(200);
    value(await services.settings.set(admin, 'user_instances.max_per_user', 10));
  });

  it('does not contact a disabled owner’s server, and removes it with the owner', async () => {
    value(await services.users.setStatus(admin, alice.userId, 'disabled'));
    expect((await raw(tokens.alice, own.slug)).status).toBe(401);
    await t.db
      .update(instancesTable)
      .set({ lastTestAt: null, lastTestOk: null })
      .where(eq(instancesTable.id, own.id));
    await services.checkInstanceHealth(new AbortController().signal);
    const [skipped] = await t.db.select().from(instancesTable).where(eq(instancesTable.id, own.id));
    expect(skipped!.lastTestAt).toBeNull();

    value(await services.users.deleteUser(admin, alice.userId, true));
    expect(await t.db.select().from(instancesTable).where(eq(instancesTable.id, own.id))).toEqual(
      [],
    );
    expect(await services.instances.getGatewayView(own.slug)).toBeNull();
  });
});
