/**
 * The product's core promise, end to end: real MySQL, the real services from the composition
 * root, the wired gateway, the fake Proxmox VE HTTPS server, and the official MCP client.
 * Admin → instance → group and grants → token → MCP calls, with every caps and revocation rule
 * checked on the very next request and every tools/call found in `audit_tool_calls`.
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
import {
  FAKE_TOKEN_ID,
  FAKE_TOKEN_SECRET,
  startFakePve,
  type FakePve,
} from '@zorma/connector-proxmox/testing';
import { proxmoxConnector } from '@zorma/connector-proxmox';
import { instanceSecretAad, syncConnectorCatalogue, type InstanceDto } from '@zorma/core';
import { auditToolCalls, instances as instancesTable } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { ClientCache, createGateway, type Gateway } from '@zorma/gateway';
import { parseConfig, type GrantId, type Result, type UserId } from '@zorma/shared';
import { asc, eq } from 'drizzle-orm';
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

describe.skipIf(!hasTestDatabase())('MCP path end to end (MySQL, fake PVE)', () => {
  let t: TestDatabase;
  let fake: FakePve;
  let services: Services;
  let gateway: Gateway;
  let admin: UserActor;
  let alice: UserActor;
  let instance: InstanceDto;
  let otherInstance: InstanceDto;
  let token: CreatedToken;
  const clients: Client[] = [];
  /** Every tools/call this test makes, in order, as it must appear in the audit log. */
  const expectedAudit: [tool: string | null, decision: 'allow' | 'deny', reason: string | null][] =
    [];

  /** Hands requests to the gateway in-process, as the route handler does. */
  async function fetchGateway(input: string | URL | Request, init?: RequestInit) {
    const req = new Request(input, init);
    req.headers.set('host', HOST);
    req.headers.set('x-forwarded-for', '198.51.100.20');
    const slug = new URL(req.url).pathname.split('/').at(-1)!;
    return gateway.handle(req, slug);
  }

  async function connect(bearer: string, slug = instance.slug): Promise<Client> {
    const client = new Client({ name: 'e2e', version: '1.0.0' }, { logger: {} });
    const transport = new StreamableHTTPClientTransport(new URL(`https://${HOST}/mcp/${slug}`), {
      fetch: fetchGateway,
      authProvider: { token: async () => bearer },
    });
    await client.connect(transport);
    clients.push(client);
    return client;
  }

  /** A raw `tools/call` POST (for the 401 / 404 paths, where the client cannot connect). */
  async function rawCall(bearer: string, slug: string, name: string) {
    return fetchGateway(`https://${HOST}/mcp/${slug}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: {} },
      }),
    });
  }

  async function toolNames(client: Client): Promise<string[]> {
    return (await client.listTools()).tools.map((tool) => tool.name);
  }

  async function expectUnknownTool(client: Client, name: string, args = {}) {
    const error = await client.callTool({ name, arguments: args }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ProtocolError);
    expect((error as ProtocolError).code).toBe(-32602);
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
    });
    await syncConnectorCatalogue(t.db, services.connectors.list());
    gateway = createGateway(
      createGatewayDeps(services, { log: noopLogger, clientCache: new ClientCache() }),
    );

    // First admin through the real bootstrap path.
    const code = value(await services.setup.issueCode()).code;
    const created = value(await services.setup.createFirstAdmin(code, 'root', PASSWORD, null));
    admin = actorOf(created.userId, 'root', 'admin');

    // A user through the invite flow.
    const { user, invite } = value(
      await services.users.createUser(admin, { username: 'alice', role: 'user', kind: 'human' }),
    );
    value(await services.users.acceptInvite(invite!.token, PASSWORD));
    alice = actorOf(user.id, 'alice', 'user');

    // The instance, pinned to the fake server's certificate.
    instance = value(
      await services.instances.createInstance(admin, {
        connectorType: 'proxmox',
        slug: 'pve-lab',
        displayName: 'Lab cluster',
        config: { baseUrl: fake.url },
        secrets: { tokenId: FAKE_TOKEN_ID, tokenSecret: FAKE_TOKEN_SECRET },
        tls: { mode: 'pinned', fingerprintSha256: fake.fingerprintSha256 },
        reauthenticated: false,
      }),
    );
    otherInstance = value(
      await services.instances.createInstance(admin, {
        connectorType: 'proxmox',
        slug: 'pve-other',
        displayName: 'Other cluster',
        config: { baseUrl: fake.url },
        secrets: { tokenId: FAKE_TOKEN_ID, tokenSecret: FAKE_TOKEN_SECRET },
        tls: fake.tls('custom_ca'),
        reauthenticated: false,
      }),
    );

    // Read-only via a group, one write tool directly.
    const group = value(await services.groups.createGroup(admin, { name: 'operators' }));
    value(await services.groups.addMember(admin, group.id, alice.userId));
    value(
      await services.grants.createGrant(admin, {
        instanceId: instance.id,
        subject: { kind: 'group', groupId: group.id },
        scope: { kind: 'risk', maxRisk: 'read' },
        reauthenticated: false,
      }),
    );
    value(
      await services.grants.createGrant(admin, {
        instanceId: instance.id,
        subject: { kind: 'user', userId: alice.userId },
        scope: { kind: 'tool', toolName: 'pve_snapshot_create' },
        reauthenticated: true,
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

  it('seals instance secrets with the AAD the gateway opens them with', async () => {
    const [row] = await t.db
      .select({ ciphertext: instancesTable.secretsCiphertext, keyId: instancesTable.secretsKeyId })
      .from(instancesTable)
      .where(eq(instancesTable.id, instance.id));
    const sealed = { keyId: row!.keyId!, ciphertext: row!.ciphertext! };
    const opened = await services.secretBox.open(sealed, instanceSecretAad(instance.id));
    expect(JSON.parse(opened.toString('utf8'))).toMatchObject({ tokenId: FAKE_TOKEN_ID });
    // Any other AAD (e.g. the bare id) must fail: a drift between the two sides would break here
    // and in every tool call below.
    await expect(services.secretBox.open(sealed, instance.id)).rejects.toThrow();
  });

  it('lists exactly the permitted tools', async () => {
    const client = await connect(token.plaintext);
    const expected = proxmoxConnector.tools
      .filter((tool) => tool.risk === 'read')
      .map((tool) => tool.name)
      .concat('pve_snapshot_create')
      .sort();
    expect(await toolNames(client)).toEqual(expected);
  });

  it('runs a read tool against the upstream', async () => {
    const client = await connect(token.plaintext);
    const result = await client.callTool({ name: 'pve_guest_list', arguments: {} });
    expectedAudit.push(['pve_guest_list', 'allow', null]);
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain('web01');
    expect(fake.requests.some((r) => r.path === '/cluster/resources')).toBe(true);
  });

  it('answers "Unknown tool" for a write tool without a grant', async () => {
    const client = await connect(token.plaintext);
    await expectUnknownTool(client, 'pve_guest_start', { vmid: 101 });
    expectedAudit.push(['pve_guest_start', 'deny', 'no_grant']);
  });

  it('runs the two-step confirmation of a destructive tool, and revocation is immediate', async () => {
    const client = await connect(token.plaintext);
    await expectUnknownTool(client, 'pve_guest_stop', { vmid: 100 });
    expectedAudit.push(['pve_guest_stop', 'deny', 'no_grant']);

    const grant = value(
      await services.grants.createGrant(admin, {
        instanceId: instance.id,
        subject: { kind: 'user', userId: alice.userId },
        scope: { kind: 'tool', toolName: 'pve_guest_stop' },
        reauthenticated: true,
        confirmSlug: instance.slug,
      }),
    );
    expect(await toolNames(client)).toContain('pve_guest_stop');

    const preview = await client.callTool({ name: 'pve_guest_stop', arguments: { vmid: 100 } });
    expectedAudit.push(['pve_guest_stop', 'allow', null]);
    const step1 = preview.structuredContent as { confirmation_token?: string };
    expect(step1.confirmation_token).toEqual(expect.any(String));
    expect(fake.guests.get(100)?.status).toBe('running');

    const confirmed = await client.callTool({
      name: 'pve_guest_stop',
      arguments: { vmid: 100, confirmation_token: step1.confirmation_token, wait_seconds: 5 },
    });
    expectedAudit.push(['pve_guest_stop', 'allow', null]);
    expect(confirmed.isError).toBeFalsy();
    expect(fake.guests.get(100)?.status).toBe('stopped');

    value(await services.grants.deleteGrant(admin, grant.grant.id as GrantId));
    expect(await toolNames(client)).not.toContain('pve_guest_stop');
    await expectUnknownTool(client, 'pve_guest_stop', { vmid: 200 });
    expectedAudit.push(['pve_guest_stop', 'deny', 'no_grant']);
  });

  it('hides a tool switched off on the instance', async () => {
    const client = await connect(token.plaintext);
    value(await services.instances.setToolEnabled(admin, instance.id, 'pve_node_list', false));
    expect(await toolNames(client)).not.toContain('pve_node_list');
    await expectUnknownTool(client, 'pve_node_list');
    expectedAudit.push(['pve_node_list', 'deny', 'tool_disabled']);
    value(await services.instances.setToolEnabled(admin, instance.id, 'pve_node_list', true));
    expect(await toolNames(client)).toContain('pve_node_list');
  });

  it('enforces the instance max_risk', async () => {
    const client = await connect(token.plaintext);
    value(await services.instances.setMaxRisk(admin, instance.id, 'read'));
    expect(await toolNames(client)).not.toContain('pve_snapshot_create');
    await expectUnknownTool(client, 'pve_snapshot_create', { vmid: 100, snapname: 'x1' });
    expectedAudit.push(['pve_snapshot_create', 'deny', 'instance_max_risk']);
    value(await services.instances.setMaxRisk(admin, instance.id, 'destructive', true));
    expect(await toolNames(client)).toContain('pve_snapshot_create');
  });

  it('fails cleanly with tls_mode=system against the self-signed upstream; insecure works', async () => {
    const client = await connect(token.plaintext);
    value(
      await services.instances.setTls(admin, instance.id, {
        mode: 'system',
        reauthenticated: true,
      }),
    );
    const failed = await client.callTool({ name: 'pve_guest_list', arguments: {} });
    expectedAudit.push(['pve_guest_list', 'allow', null]);
    expect(failed.isError).toBe(true);
    expect(text(failed)).toMatch(/certificate/i);
    expect(text(failed)).not.toMatch(/PVEAPIToken|0b6bd0a7/);

    value(
      await services.instances.setTls(admin, instance.id, {
        mode: 'insecure',
        reauthenticated: true,
      }),
    );
    const worked = await client.callTool({ name: 'pve_guest_list', arguments: {} });
    expectedAudit.push(['pve_guest_list', 'allow', null]);
    expect(worked.isError).toBeFalsy();
    expect(text(worked)).toContain('web01');
  });

  it('answers 404 for a token restricted to another instance', async () => {
    const restricted = value(
      await services.tokens.create(alice, {
        name: 'other-only',
        instanceIds: [otherInstance.id],
        reauthenticated: true,
      }),
    );
    const response = await rawCall(restricted.plaintext, instance.slug, 'pve_guest_list');
    expectedAudit.push(['pve_guest_list', 'deny', 'token_instance_not_allowed']);
    expect(response.status).toBe(404);
  });

  it('answers 401 once the user is disabled', async () => {
    value(await services.users.setStatus(admin, alice.userId, 'disabled'));
    const response = await rawCall(token.plaintext, instance.slug, 'pve_guest_list');
    expectedAudit.push(['pve_guest_list', 'deny', 'token_invalid']);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
  });

  it('has written every tools/call to the audit log with its decision', async () => {
    const rows = await t.db
      .select({
        tool: auditToolCalls.toolName,
        decision: auditToolCalls.decision,
        reason: auditToolCalls.denyReason,
        outcome: auditToolCalls.outcome,
        username: auditToolCalls.username,
        slug: auditToolCalls.instanceSlug,
        ip: auditToolCalls.sourceIp,
      })
      .from(auditToolCalls)
      .orderBy(asc(auditToolCalls.id));
    expect(rows.map((r) => [r.tool, r.decision, r.reason])).toEqual(expectedAudit);
    expect(rows.every((r) => r.slug === instance.slug)).toBe(true);
    expect(rows.every((r) => r.ip === '198.51.100.20')).toBe(true);
    // Allowed calls carry their outcome. The connector turns the TLS failure into an error
    // result (with a readable message) coded `tls_error`, which the gateway records as an
    // `upstream_error`, not as a `tool_error`.
    expect(rows.filter((r) => r.decision === 'allow').map((r) => r.outcome)).toEqual([
      'ok',
      'ok',
      'ok',
      'upstream_error',
      'ok',
    ]);
  });
});
