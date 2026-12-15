/**
 * The syslog mirror end to end: real MySQL, the services from the composition root with
 * `SYSLOG_HOST` set, the wired gateway, the fake Proxmox VE server, and a UDP receiver on
 * loopback. Every tools/call, allowed or denied, arrives as one RFC 5424 datagram and is still in
 * `audit_tool_calls`.
 */
import { randomBytes } from 'node:crypto';
import { createSocket, type Socket } from 'node:dgram';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createCallRateLimiter, createSecretBox, createTokenUsageTracker } from '@zorma/auth';
import { noopLogger } from '@zorma/connector-sdk';
import {
  FAKE_TOKEN_ID,
  FAKE_TOKEN_SECRET,
  startFakePve,
  type FakePve,
} from '@zorma/connector-proxmox/testing';
import { syncConnectorCatalogue } from '@zorma/core';
import { auditToolCalls } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { ClientCache, createGateway, type Gateway } from '@zorma/gateway';
import { parseConfig, type Result, type UserId } from '@zorma/shared';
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

/** SD-PARAMs of a received line. */
function params(line: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const match of line.matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)) result[match[1]!] = match[2]!;
  return result;
}

describe.skipIf(!hasTestDatabase())('syslog mirror end to end (MySQL, fake PVE, UDP)', () => {
  let t: TestDatabase;
  let fake: FakePve;
  let receiver: Socket;
  let services: Services;
  let gateway: Gateway;
  let bearer: string;
  let admin: UserActor;
  const received: string[] = [];
  const clients: Client[] = [];

  async function fetchGateway(input: string | URL | Request, init?: RequestInit) {
    const req = new Request(input, init);
    req.headers.set('host', HOST);
    req.headers.set('x-forwarded-for', '198.51.100.20');
    return gateway.handle(req, new URL(req.url).pathname.split('/').at(-1)!);
  }

  async function connect(token: string): Promise<Client> {
    const client = new Client({ name: 'syslog-e2e', version: '1.0.0' }, { logger: {} });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`https://${HOST}/mcp/pve-lab`), {
        fetch: fetchGateway,
        authProvider: { token: async () => token },
      }),
    );
    clients.push(client);
    return client;
  }

  /** The datagram of the next call with this tool name. */
  async function lineFor(tool: string): Promise<string> {
    let line: string | undefined;
    await expect
      .poll(() => (line = received.find((l) => params(l).tool === tool)), { timeout: 5000 })
      .toBeDefined();
    return line!;
  }

  beforeAll(async () => {
    receiver = createSocket('udp4');
    receiver.on('message', (data) => received.push(data.toString('utf8')));
    await new Promise<void>((resolve) => receiver.bind(0, '127.0.0.1', resolve));

    t = await createTestDatabase();
    fake = await startFakePve({ taskDurationMs: 20 });
    services = createServices({
      config: parseConfig({
        DATABASE_URL: t.url,
        PUBLIC_BASE_URL: `https://${HOST}`,
        MASTER_KEY_FILE: '/not/used/in/this/test',
        TRUSTED_PROXY_HOPS: '1',
        SYSLOG_HOST: '127.0.0.1',
        SYSLOG_PORT: String(receiver.address().port),
        SYSLOG_FACILITY: 'local3',
      }),
      db: t.db,
      pool: t.pool,
      secretBox: createSecretBox({ current: randomBytes(32) }),
      callRateLimiter: createCallRateLimiter({ callsPerMinute: 1000, writeCallsPerMinute: 1000 }),
      tokenUsage: createTokenUsageTracker(),
    });
    await syncConnectorCatalogue(t.db, services.connectors.list());
    gateway = createGateway(
      createGatewayDeps(services, { log: noopLogger, clientCache: new ClientCache() }),
    );

    const code = value(await services.setup.issueCode()).code;
    const root = value(await services.setup.createFirstAdmin(code, 'root', PASSWORD, null));
    admin = actorOf(root.userId, 'root', 'admin');
    const { user, invite } = value(
      await services.users.createUser(admin, { username: 'alice', role: 'user', kind: 'human' }),
    );
    value(await services.users.acceptInvite(invite!.token, PASSWORD));
    const alice = actorOf(user.id, 'alice', 'user');
    const instance = value(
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
    value(
      await services.grants.createGrant(admin, {
        instanceId: instance.id,
        subject: { kind: 'user', userId: alice.userId },
        scope: { kind: 'risk', maxRisk: 'read' },
        reauthenticated: false,
      }),
    );
    bearer = value(
      await services.tokens.create(alice, { name: 'laptop', reauthenticated: true }),
    ).plaintext;
  });

  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => {});
    await gateway?.close();
    await fake?.close();
    await t?.drop();
    receiver?.close();
  });

  it('sends an allowed call', async () => {
    const client = await connect(bearer);
    await client.callTool({ name: 'pve_cluster_status', arguments: {} });
    const line = await lineFor('pve_cluster_status');
    // local3 (19) * 8 + info (6)
    expect(line).toMatch(/^<158>1 \S+ mcp\.example\.test zorma \d+ tool_call \[mcp@32473 /);
    expect(params(line)).toMatchObject({
      decision: 'allow',
      outcome: 'ok',
      user: 'alice',
      instance: 'pve-lab',
      sourceIp: '198.51.100.20',
      risk: 'read',
    });
    // Arguments go along by default (redacted, as JSON).
    expect(params(line).args).toBe('{}');
  });

  it('sends a call refused by policy, with the real reason', async () => {
    const client = await connect(bearer);
    await client
      .callTool({ name: 'pve_guest_start', arguments: { node: 'pve1', vmid: 100 } })
      .catch(() => {});
    const line = await lineFor('pve_guest_start');
    expect(line).toMatch(/^<156>1 /); // local3 * 8 + warning
    expect(params(line)).toMatchObject({ decision: 'deny', outcome: 'not_executed' });
    expect(params(line).denyReason).toBeTruthy();
    expect(JSON.parse(params(line).args!.replace(/\\(["\\\]])/g, '$1'))).toEqual({
      node: 'pve1',
      vmid: 100,
    });
  });

  it('sends a call with an invalid token, and the database has every call too', async () => {
    const response = await fetchGateway(`https://${HOST}/mcp/pve-lab`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer not-a-token',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'pve_node_list', arguments: {} },
      }),
    });
    expect(response.status).toBe(401);
    const line = await lineFor('pve_node_list');
    expect(params(line)).toMatchObject({ decision: 'deny', denyReason: 'token_invalid' });
    expect(params(line).user).toBeUndefined();

    const rows = await t.db.select({ tool: auditToolCalls.toolName }).from(auditToolCalls);
    expect(rows.map((row) => row.tool).sort()).toEqual(
      ['pve_cluster_status', 'pve_guest_start', 'pve_node_list'].sort(),
    );
    expect(received).toHaveLength(3);
  });

  it('records no arguments while the setting is off, and hides the stored ones', async () => {
    value(await services.settings.set(admin, 'audit.record_tool_arguments', false));
    const client = await connect(bearer);
    await client
      .callTool({ name: 'pve_guest_stop', arguments: { node: 'pve1', vmid: 101 } })
      .catch(() => {});

    // Syslog: no arguments, the hash stays.
    const line = await lineFor('pve_guest_stop');
    expect(params(line).args).toBeUndefined();
    expect(params(line).argsSha256).toMatch(/^[0-9a-f]{64}$/);

    // Database: the new row has no arguments, the older one still has its own.
    const stored = await t.db
      .select({ tool: auditToolCalls.toolName, args: auditToolCalls.argsRedacted })
      .from(auditToolCalls);
    const argsOf = (tool: string) => stored.find((row) => row.tool === tool)?.args;
    expect(argsOf('pve_guest_stop')).toBeNull();
    expect(argsOf('pve_guest_start')).toEqual({ node: 'pve1', vmid: 100 });

    // Dashboard and export: hidden for every row while the setting is off.
    const listed = value(await services.auditLog.listToolCalls(admin, {})).items;
    const start = listed.find((record) => record.toolName === 'pve_guest_start')!;
    expect(start).toMatchObject({ argsRedacted: null, argsHidden: true });
    let csv = '';
    for await (const chunk of value(services.auditLog.exportToolCallsCsv(admin, {}))) csv += chunk;
    expect(csv).not.toContain('vmid');

    // Back on (needs a fresh confirmation): the stored arguments show again.
    expect(await services.settings.set(admin, 'audit.record_tool_arguments', true)).toMatchObject({
      ok: false,
      error: { code: 'reauth_required' },
    });
    value(
      await services.settings.set(admin, 'audit.record_tool_arguments', true, {
        reauthenticated: true,
      }),
    );
    const again = value(await services.auditLog.listToolCalls(admin, {})).items;
    expect(again.find((record) => record.toolName === 'pve_guest_start')).toMatchObject({
      argsRedacted: { node: 'pve1', vmid: 100 },
    });
    expect(
      again.find((record) => record.toolName === 'pve_guest_start')!.argsHidden,
    ).toBeUndefined();
  });
});
