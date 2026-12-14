/**
 * The Microsoft 365 Mail connector through the real stack: MySQL, the services of the composition
 * root (with the connector bound to the fake Entra ID + Graph server), the wired gateway and the
 * official MCP client. Checks grants, per-mailbox rights, the two-step send, the audit view that
 * keeps mail bodies out of the log, and re-authentication for widening config changes.
 */
import { randomBytes } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  createCallRateLimiter,
  createSecretBox,
  createTokenUsageTracker,
  type CreatedToken,
} from '@zorma/auth';
import { noopLogger } from '@zorma/connector-sdk';
import {
  FAKE_CLIENT_ID,
  FAKE_CLIENT_SECRET,
  FAKE_TENANT,
  fakeConnector,
  startFakeGraph,
} from '@zorma/connector-m365-mail/testing';
import type { FakeGraph } from '@zorma/connector-m365-mail/testing';
import {
  compiledInConnectors,
  createConnectorRegistry,
  syncConnectorCatalogue,
  type InstanceDto,
} from '@zorma/core';
import { auditToolCalls } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { ClientCache, createGateway, type Gateway } from '@zorma/gateway';
import { ErrorCode, parseConfig, type Result, type UserId } from '@zorma/shared';
import { asc } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGatewayDeps } from './gateway-deps';
import { createServices, type Services, type UserActor } from './services';

const HOST = 'mcp.example.test';
const PASSWORD = 'correct horse battery staple 42';
const MAILBOXES = 'support@contoso.com | modify, send | Support\nboss@contoso.com | | Management';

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

describe.skipIf(!hasTestDatabase())(
  'Microsoft 365 Mail MCP path end to end (MySQL, fake Graph)',
  () => {
    let t: TestDatabase;
    let fake: FakeGraph;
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
      fake = await startFakeGraph();
      const connectors = createConnectorRegistry(
        compiledInConnectors.map((c) => (c.type === 'm365-mail' ? fakeConnector(fake) : c)),
      );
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
        connectors,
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
          connectorType: 'm365-mail',
          slug: 'm365-support',
          displayName: 'Support mail',
          config: {
            tenantId: FAKE_TENANT,
            clientId: FAKE_CLIENT_ID,
            authMethod: 'client_secret',
            mailboxes: MAILBOXES,
          },
          secrets: { clientSecret: FAKE_CLIENT_SECRET },
          tls: { mode: 'custom_ca', caPem: fake.certificates.ca.certPem },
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
      value(
        await services.grants.createGrant(admin, {
          instanceId: instance.id,
          subject: { kind: 'user', userId: alice.userId },
          scope: { kind: 'tool', toolName: 'm365_mail_message_send' },
          reauthenticated: true,
          confirmSlug: instance.slug,
        }),
      );
      token = value(await services.tokens.create(alice, { name: 'laptop', reauthenticated: true }));
      fake.addMessage('support@contoso.com', { subject: 'Printer broken' });
    });

    afterAll(async () => {
      for (const client of clients) await client.close().catch(() => {});
      await gateway?.close();
      await fake?.close();
      await t?.drop();
    });

    it('passes the connection test before and after creating', async () => {
      const probe = value(await services.instances.probeExisting(admin, instance.id));
      expect(probe.ok).toBe(true);
    });

    it('lists the read tools plus the granted send tool', async () => {
      const client = await connect(token.plaintext);
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain('m365_mail_message_search');
      expect(names).toContain('m365_mail_message_send');
      expect(names).not.toContain('m365_mail_message_forward');
      expect(names).not.toContain('m365_mail_message_move');
    });

    it('searches a shared mailbox', async () => {
      const client = await connect(token.plaintext);
      const result = await client.callTool({
        name: 'm365_mail_message_search',
        arguments: { mailbox: 'support@contoso.com' },
      });
      expect(result.isError).toBeFalsy();
      expect(text(result)).toContain('Printer broken');
    });

    it('refuses sending from the read-only mailbox, then sends after confirmation', async () => {
      const client = await connect(token.plaintext);
      const refused = await client.callTool({
        name: 'm365_mail_message_send',
        arguments: { mailbox: 'boss@contoso.com', to: ['it@contoso.com'], subject: 'x', body: 'y' },
      });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain('mailbox_right_missing');

      const args = {
        mailbox: 'support@contoso.com',
        to: ['it@contoso.com'],
        subject: 'Printer',
        body: 'The printer on floor 2 is broken. Confidential detail 4711.',
      };
      const preview = await client.callTool({ name: 'm365_mail_message_send', arguments: args });
      const step = preview.structuredContent as { confirmation_token?: string };
      expect(step.confirmation_token).toEqual(expect.any(String));
      expect(fake.sent).toHaveLength(0);
      const done = await client.callTool({
        name: 'm365_mail_message_send',
        arguments: { ...args, confirmation_token: step.confirmation_token },
      });
      expect(done.isError).toBeFalsy();
      expect(fake.sent).toEqual([
        expect.objectContaining({ mailbox: 'support@contoso.com', to: ['it@contoso.com'] }),
      ]);
    });

    it('keeps mail bodies out of the audit log', async () => {
      const rows = await t.db
        .select({
          tool: auditToolCalls.toolName,
          decision: auditToolCalls.decision,
          outcome: auditToolCalls.outcome,
          args: auditToolCalls.argsRedacted,
        })
        .from(auditToolCalls)
        .orderBy(asc(auditToolCalls.id));
      expect(rows.map((r) => [r.tool, r.decision, r.outcome])).toEqual([
        ['m365_mail_message_search', 'allow', 'ok'],
        ['m365_mail_message_send', 'allow', 'tool_error'],
        ['m365_mail_message_send', 'allow', 'ok'],
        ['m365_mail_message_send', 'allow', 'ok'],
      ]);
      const sent = rows.at(-1)!.args as Record<string, unknown>;
      expect(sent.to).toEqual(['it@contoso.com']);
      expect(sent.body).toMatchObject({ chars: expect.any(Number), sha256: expect.any(String) });
      expect(JSON.stringify(rows)).not.toContain('4711');
    });

    it('requires re-authentication to add a mailbox or a right, not to remove one', async () => {
      const current = value(await services.instances.getInstance(admin, instance.id));
      const widen = await services.instances.updateInstance(admin, instance.id, {
        config: { ...current.config, mailboxes: `${MAILBOXES}\nceo@contoso.com` },
        reauthenticated: false,
      });
      expect(!widen.ok && widen.error.code).toBe(ErrorCode.ReauthRequired);
      const narrow = await services.instances.updateInstance(admin, instance.id, {
        config: { ...current.config, mailboxes: 'support@contoso.com | send' },
        reauthenticated: false,
      });
      expect(narrow.ok).toBe(true);
    });
  },
);
