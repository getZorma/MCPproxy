import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { expect, test } from '@playwright/test';
import { createSecretBox, loadMasterKey } from '@zorma/auth';
import {
  FAKE_TOKEN_ID,
  FAKE_TOKEN_SECRET,
  startFakePve,
  type FakePve,
} from '@zorma/connector-proxmox/testing';
import { syncConnectorCatalogue } from '@zorma/core';
import { createDb, createPool, users } from '@zorma/db';
import { testDatabaseUrl } from '@zorma/db/testing';
import { parseConfig, type InstanceId, type Result, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { createServices, type Services, type UserActor } from '../lib/server/services';
import { DIRECT, E2E_ADMIN, PUBLIC_HOST, PUBLIC_ORIGIN } from './support';

function value<T, E>(result: Result<T, E>): T {
  if (!result.ok) throw new Error(`unexpected failure: ${JSON.stringify(result.error)}`);
  return result.value;
}

/**
 * A real MCP call over HTTP against the production build: the data (user, instance, grant,
 * token) is seeded through the same services the dashboard uses, into the run's database, and
 * the official MCP client talks to /mcp/<slug> of the running server. The upstream is the fake
 * Proxmox VE server, started in this worker.
 */
test.describe('MCP over HTTP against the production build', () => {
  let fake: FakePve;
  let pool: ReturnType<typeof createPool>;
  let services: Services;
  let token: string;
  let instanceId: InstanceId;
  // Set per worker in beforeAll: with fullyParallel every worker runs beforeAll and creates its
  // own server, and slugs are never reused.
  let slug = '';

  test.beforeAll(async () => {
    fake = await startFakePve();
    slug = `pve-e2e-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const url = testDatabaseUrl(process.env.ZORMA_E2E_DATABASE!);
    pool = createPool(url, { connectionLimit: 2 });
    const db = createDb(pool);
    services = createServices({
      config: parseConfig({
        DATABASE_URL: url,
        PUBLIC_BASE_URL: PUBLIC_ORIGIN,
        MASTER_KEY_FILE: process.env.ZORMA_E2E_MASTER_KEY_FILE!,
      }),
      db,
      pool,
      secretBox: createSecretBox({
        current: await loadMasterKey(process.env.ZORMA_E2E_MASTER_KEY_FILE!),
      }),
    });
    await syncConnectorCatalogue(db, services.connectors.list());

    const [row] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, E2E_ADMIN.username));
    const admin: UserActor = {
      kind: 'user',
      userId: row!.id as UserId,
      username: E2E_ADMIN.username,
      role: 'admin',
      ip: null,
      requestId: 'e2e-seed',
    };
    const username = `mcp-${slug.slice('pve-e2e-'.length)}`;
    const { user } = value(
      await services.users.createUser(admin, { username, role: 'user', kind: 'service' }),
    );
    const instance = value(
      await services.instances.createInstance(admin, {
        connectorType: 'proxmox',
        slug,
        displayName: 'E2E cluster',
        config: { baseUrl: fake.url },
        secrets: { tokenId: FAKE_TOKEN_ID, tokenSecret: FAKE_TOKEN_SECRET },
        tls: fake.tls('custom_ca'),
        reauthenticated: false,
      }),
    );
    instanceId = instance.id;
    value(
      await services.grants.createGrant(admin, {
        instanceId: instance.id,
        subject: { kind: 'user', userId: user.id },
        scope: { kind: 'risk', maxRisk: 'read' },
        reauthenticated: false,
      }),
    );
    const actor: UserActor = { ...admin, userId: user.id, username, role: 'user' };
    token = value(await services.tokens.create(actor, { name: 'e2e' })).plaintext;
  });

  test.afterAll(async () => {
    await fake?.close();
    await pool?.end();
  });

  /**
   * Sends to the listening socket with the public Host, as the reverse proxy would. `fetch`
   * (undici) always derives Host from the URL, so this uses `node:http` directly.
   */
  const viaProxy: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const body = req.method === 'GET' ? undefined : Buffer.from(await req.arrayBuffer());
    const target = new URL(req.url);
    const headers: Record<string, string> = Object.fromEntries(req.headers);
    headers.host = PUBLIC_HOST;
    headers['x-forwarded-for'] = '203.0.113.7';
    if (body) headers['content-length'] = String(body.length);
    return new Promise<Response>((resolve, reject) => {
      const outgoing = httpRequest(
        `${DIRECT}${target.pathname}${target.search}`,
        // A connection per request: a kept-alive socket the server has already closed answers
        // "socket hang up" on reuse.
        { method: req.method, headers, signal: req.signal, agent: false },
        (res) => {
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (value !== undefined) responseHeaders.set(name, String(value));
          }
          const status = res.statusCode ?? 502;
          const noBody = status === 202 || status === 204 || req.method === 'HEAD';
          resolve(
            new Response(noBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
              status,
              headers: responseHeaders,
            }),
          );
        },
      );
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  };

  test('lists the granted tools and calls one through the official client', async () => {
    const client = new Client({ name: 'playwright', version: '1.0.0' }, { logger: {} });
    const transport = new StreamableHTTPClientTransport(new URL(`${PUBLIC_ORIGIN}/mcp/${slug}`), {
      fetch: viaProxy,
      authProvider: { token: async () => token },
    });
    await client.connect(transport);
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name);
      expect(tools).toContain('pve_guest_list');
      expect(tools).not.toContain('pve_guest_start');

      const result = await client.callTool({ name: 'pve_guest_list', arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(JSON.stringify(result.content)).toContain('web01');
    } finally {
      await client.close();
    }

    // The call went through the server's real audit sink.
    const audited = value(
      await services.auditLog.listToolCalls(
        { kind: 'system', username: 'e2e', requestId: 'e2e' },
        { instanceId },
      ),
    );
    expect(audited.items.map((r) => [r.toolName, r.decision, r.outcome])).toEqual([
      ['pve_guest_list', 'allow', 'ok'],
    ]);
  });

  test('rejects a wrong token with the uniform 401', async ({ request }) => {
    const response = await request.post(`${DIRECT}/mcp/${slug}`, {
      headers: {
        Host: PUBLIC_HOST,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token.slice(0, -4)}AAAA`,
      },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(response.status()).toBe(401);
    expect(response.headers()['www-authenticate']).toBe('Bearer error="invalid_token"');
  });
});
