/**
 * The PatchMon connector through the real stack: MySQL, the services of the composition root,
 * the wired gateway, the fake PatchMon HTTPS server and the official MCP client. A user holds a
 * read grant; the two-step host deletion and the audit log are checked.
 */
import { randomBytes } from 'node:crypto';
import { Client, ProtocolError, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  createCallRateLimiter,
  createSecretBox,
  createTokenUsageTracker,
  type CreatedToken,
} from '@zorma/auth';
import { noopLogger } from '@zorma/connector-sdk';
import { HOST_IDS, startFakePatchMon } from '@zorma/connector-patchmon/testing';
import type { FakePatchMon } from '@zorma/connector-patchmon/testing';
import { patchmonConnector } from '@zorma/connector-patchmon';
import { syncConnectorCatalogue, type InstanceDto } from '@zorma/core';
import { auditToolCalls } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { ClientCache, createGateway, type Gateway } from '@zorma/gateway';
import { parseConfig, type Result, type UserId } from '@zorma/shared';
import { asc } from 'drizzle-orm';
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

describe.skipIf(!hasTestDatabase())('PatchMon MCP path end to end (MySQL, fake server)', () => {
  let t: TestDatabase;
  let fake: FakePatchMon;
  let services: Services;
  let gateway: Gateway;
  let admin: UserActor;
  let alice: UserActor;
  let instance: InstanceDto;
  let token: CreatedToken;
  const clients: Client[] = [];

  async function fetchGateway(input: string | URL | Request, init?: RequestInit) {
    const req = new Request(input, init);
    req.headers.set('host', HOST);
    req.headers.set('x-forwarded-for', '198.51.100.20');
    return gateway.handle(req, new URL(req.url).pathname.split('/').at(-1)!);
  }

  async function connect(bearer: string): Promise<Client> {
    const client = new Client({ name: 'e2e', version: '1.0.0' }, { logger: {} });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`https://${HOST}/mcp/${instance.slug}`), {
        fetch: fetchGateway,
        authProvider: { token: async () => bearer },
      }),
    );
    clients.push(client);
    return client;
  }

  beforeAll(async () => {
    t = await createTestDatabase();
    fake = await startFakePatchMon({ scopes: { host: ['get', 'delete'] } });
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
    });
    await syncConnectorCatalogue(t.db, services.connectors.list());
    gateway = createGateway(
      createGatewayDeps(services, { log: noopLogger, clientCache: new ClientCache() }),
    );

    const code = value(await services.setup.issueCode()).code;
    const created = value(await services.setup.createFirstAdmin(code, 'root', PASSWORD, null));
    admin = actorOf(created.userId, 'root', 'admin');
    const { user, invite } = value(
      await services.users.createUser(admin, { username: 'alice', role: 'user', kind: 'human' }),
    );
    value(await services.users.acceptInvite(invite!.token, PASSWORD));
    alice = actorOf(user.id, 'alice', 'user');

    instance = value(
      await services.instances.createInstance(admin, {
        connectorType: 'patchmon',
        slug: 'patchmon-lab',
        displayName: 'Lab patching',
        config: { baseUrl: fake.url, tokenKey: fake.tokenKey },
        secrets: { tokenSecret: fake.tokenSecret },
        tls: { mode: 'pinned', fingerprintSha256: fake.fingerprintSha256 },
        reauthenticated: false,
      }),
    );
    value(
      await services.grants.createGrant(admin, {
        instanceId: instance.id,
        subject: { kind: 'user', userId: alice.userId },
        scope: { kind: 'risk', maxRisk: 'read' },
        reauthenticated: false,
      }),
    );
    token = value(await services.tokens.create(alice, { name: 'laptop', reauthenticated: true }));
  });

  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => {});
    await gateway?.close();
    await fake?.close();
    await t?.drop();
  });

  it('lists exactly the permitted tools', async () => {
    const client = await connect(token.plaintext);
    const expected = patchmonConnector.tools
      .filter((tool) => tool.risk === 'read')
      .map((tool) => tool.name)
      .sort();
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(expected);
  });

  it('lists hosts with the stored credentials', async () => {
    const client = await connect(token.plaintext);
    const result = await client.callTool({
      name: 'patchmon_host_list',
      arguments: { update_state: 'security_required' },
    });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain('web-01');
    expect(text(result)).not.toContain('db-01');
    expect(fake.requests.find((r) => r.path === '/api/v1/api/hosts')?.query.include).toBe('stats');
  });

  it('answers "Unknown tool" for the destructive tool without a grant', async () => {
    const client = await connect(token.plaintext);
    const error = await client
      .callTool({ name: 'patchmon_host_delete', arguments: { host_id: HOST_IDS.old } })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(ProtocolError);
    expect(fake.hosts.has(HOST_IDS.old)).toBe(true);
  });

  it('runs the two-step delete once it is granted', async () => {
    const client = await connect(token.plaintext);
    value(
      await services.grants.createGrant(admin, {
        instanceId: instance.id,
        subject: { kind: 'user', userId: alice.userId },
        scope: { kind: 'tool', toolName: 'patchmon_host_delete' },
        reauthenticated: true,
        confirmSlug: instance.slug,
      }),
    );
    const preview = await client.callTool({
      name: 'patchmon_host_delete',
      arguments: { host_id: HOST_IDS.old },
    });
    const step = preview.structuredContent as { confirmation_token?: string };
    expect(step.confirmation_token).toEqual(expect.any(String));
    expect(fake.hosts.has(HOST_IDS.old)).toBe(true);
    const done = await client.callTool({
      name: 'patchmon_host_delete',
      arguments: { host_id: HOST_IDS.old, confirmation_token: step.confirmation_token },
    });
    expect(done.isError).toBeFalsy();
    expect(fake.hosts.has(HOST_IDS.old)).toBe(false);
  });

  it('has written every call to the audit log', async () => {
    const rows = await t.db
      .select({
        tool: auditToolCalls.toolName,
        decision: auditToolCalls.decision,
        reason: auditToolCalls.denyReason,
        outcome: auditToolCalls.outcome,
        slug: auditToolCalls.instanceSlug,
      })
      .from(auditToolCalls)
      .orderBy(asc(auditToolCalls.id));
    expect(rows.map((r) => [r.tool, r.decision, r.reason])).toEqual([
      ['patchmon_host_list', 'allow', null],
      ['patchmon_host_delete', 'deny', 'no_grant'],
      ['patchmon_host_delete', 'allow', null],
      ['patchmon_host_delete', 'allow', null],
    ]);
    expect(rows.every((r) => r.slug === 'patchmon-lab')).toBe(true);
    expect(rows.filter((r) => r.decision === 'allow').every((r) => r.outcome === 'ok')).toBe(true);
  });
});
