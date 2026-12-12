import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { expect, test } from '@playwright/test';
import {
  FAKE_TOKEN_ID,
  FAKE_TOKEN_SECRET,
  startFakePve,
  type FakePve,
} from '@zorma/connector-proxmox/testing';
import type { InstanceId } from '@zorma/shared';
import type { UserActor } from '../lib/server/services';
import { viaProxy } from './browser';
import { openSeed, seedServiceAccount, uniqueSuffix, value, type Seed } from './seed';
import { DIRECT, PUBLIC_HOST, PUBLIC_ORIGIN } from './support';

/**
 * A real MCP call over HTTP against the production build: the data (user, instance, grant,
 * token) is seeded through the same services the dashboard uses, into the run's database, and
 * the official MCP client talks to /mcp/<slug> of the running server. The upstream is the fake
 * Proxmox VE server, started in this worker.
 */
test.describe('MCP over HTTP against the production build', () => {
  let fake: FakePve;
  let seed: Seed;
  let token: string;
  let instanceId: InstanceId;
  // Set per worker in beforeAll: with fullyParallel every worker runs beforeAll and creates its
  // own server, and slugs are never reused.
  let slug = '';

  test.beforeAll(async () => {
    fake = await startFakePve();
    seed = await openSeed();
    const { services, admin } = seed;
    const suffix = uniqueSuffix();
    slug = `pve-e2e-${suffix}`;
    const username = `mcp-${suffix}`;
    const userId = await seedServiceAccount(seed, username);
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
        subject: { kind: 'user', userId },
        scope: { kind: 'risk', maxRisk: 'read' },
        reauthenticated: false,
      }),
    );
    const actor: UserActor = { ...admin, userId, username, role: 'user' };
    token = value(
      await services.tokens.create(actor, { name: 'e2e', reauthenticated: true }),
    ).plaintext;
  });

  test.afterAll(async () => {
    await fake?.close();
    await seed?.close();
  });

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
      await seed.services.auditLog.listToolCalls(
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
