/**
 * The e-mail connector through the gateway's real path: real MySQL, the real services from the
 * composition root, the wired gateway, the in-process fake IMAP and SMTP servers, and the
 * official MCP client. Grants shape the tool list, the two-step confirmation of a send is bound to
 * the caller, and every tools/call is found in `audit_tool_calls`.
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
import { emailConnector } from '@zorma/connector-email';
import {
  FAKE_PASSWORD,
  INJECTION_TEXT,
  PIXEL_PNG,
  SEED,
  fakeInstance,
  startFakeMail,
  type FakeMail,
} from '@zorma/connector-email/testing';
import { instanceSecretAad, syncConnectorCatalogue, type InstanceDto } from '@zorma/core';
import { auditAdminEvents, auditToolCalls, instances as instancesTable } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { ClientCache, createGateway, type Gateway } from '@zorma/gateway';
import { ErrorCode, parseConfig, type Result, type UserId } from '@zorma/shared';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGatewayDeps } from './gateway-deps';
import { createServices, type Services, type UserActor } from './services';

const HOST = 'mcp.example.test';
const PASSWORD = 'correct horse battery staple 42';
const RECIPIENT = 'recipient@example.org';

function value<T, E>(result: Result<T, E>): T {
  if (!result.ok) throw new Error(`unexpected failure: ${JSON.stringify(result.error)}`);
  return result.value;
}

function failure<T, E>(result: Result<T, E>): E {
  if (result.ok) throw new Error('expected a failure');
  return result.error;
}

function actorOf(id: UserId, username: string, role: 'admin' | 'user'): UserActor {
  return { kind: 'user', userId: id, username, role, ip: '203.0.113.9', requestId: 'e2e' };
}

type Content = { type: string; text?: string; data?: string; mimeType?: string };

function text(result: { content: unknown }): string {
  return (result.content as Content[]).map((c) => c.text ?? '').join('');
}

/** The parts of a connector tool's JSON document this test reads. */
interface Doc {
  notice?: string;
  folder?: string;
  total?: number;
  items: { uid: number; subject: string }[];
  message: {
    body: { text: string };
    attachments: { index: number; filename: string }[];
  };
  confirmation_token?: string;
  confirmation_required?: boolean;
  attachment?: unknown;
}

/** The JSON document a connector tool returned (the first text block). */
function json(result: { content: unknown }): Doc {
  const first = (result.content as Content[]).find((c) => c.type === 'text');
  return JSON.parse(first?.text ?? 'null') as Doc;
}

describe.skipIf(!hasTestDatabase())('MCP path end to end (MySQL, fake mail servers)', () => {
  let t: TestDatabase;
  let fake: FakeMail;
  let services: Services;
  let gateway: Gateway;
  let admin: UserActor;
  let alice: UserActor;
  let bob: UserActor;
  let instance: InstanceDto;
  let aliceToken: CreatedToken;
  let bobToken: CreatedToken;
  const clients: Client[] = [];
  /** Every tools/call this test makes, in order, as it must appear in the audit log. */
  const expectedAudit: [
    username: string,
    tool: string,
    decision: 'allow' | 'deny',
    reason: string | null,
    outcome: string,
  ][] = [];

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

  async function toolNames(client: Client): Promise<string[]> {
    return (await client.listTools()).tools.map((tool) => tool.name).sort();
  }

  async function expectUnknownTool(client: Client, name: string, args = {}) {
    const error = await client.callTool({ name, arguments: args }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ProtocolError);
    expect((error as ProtocolError).code).toBe(-32602);
  }

  /** Calls a tool and records the audit row it must leave behind. */
  async function call(
    who: 'alice' | 'bob',
    client: Client,
    name: string,
    args: Record<string, unknown>,
    outcome: string,
  ) {
    const result = await client.callTool({ name, arguments: args });
    expectedAudit.push([who, name, 'allow', null, outcome]);
    return result;
  }

  const namesWithRisk = (...risks: string[]) =>
    emailConnector.tools
      .filter((tool) => risks.includes(tool.risk))
      .map((tool) => tool.name)
      .sort();

  const sendArgs = { to: [RECIPIENT], subject: 'Status report', body: 'All systems are running.' };

  beforeAll(async () => {
    t = await createTestDatabase();
    fake = await startFakeMail();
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

    // Two users through the invite flow, each with an API token.
    async function addUser(name: string) {
      const { user, invite } = value(
        await services.users.createUser(admin, { username: name, role: 'user', kind: 'human' }),
      );
      value(await services.users.acceptInvite(invite!.token, PASSWORD));
      const actor = actorOf(user.id, name, 'user');
      const token = value(await services.tokens.create(actor, { name, reauthenticated: true }));
      return { actor, token };
    }
    ({ actor: alice, token: aliceToken } = await addUser('alice'));
    ({ actor: bob, token: bobToken } = await addUser('bob'));

    const mail = fakeInstance(fake);
    instance = value(
      await services.instances.createInstance(admin, {
        connectorType: 'email',
        slug: 'mail-lab',
        displayName: 'Lab mailbox',
        config: mail.config,
        secrets: mail.secrets,
        tls: mail.tls,
        reauthenticated: false,
      }),
    );
  });

  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => {});
    await gateway?.close();
    await fake?.close();
    await t?.drop();
  });

  it('syncs the catalogue with every tool and its declared risk', async () => {
    const tools = value(await services.instances.listInstanceTools(admin, instance.id));
    expect(emailConnector.tools).toHaveLength(15);
    expect(tools).toHaveLength(15);
    expect(tools.map((tool) => [tool.name, tool.risk])).toEqual(
      emailConnector.tools
        .map((tool) => [tool.name, tool.risk])
        .sort(([a], [b]) => (a! < b! ? -1 : 1)),
    );
    expect(tools.every((tool) => tool.enabled)).toBe(true);
    expect(namesWithRisk('read')).toHaveLength(5);
    expect(namesWithRisk('write')).toHaveLength(5);
    expect(namesWithRisk('destructive')).toHaveLength(5);
  });

  it('stores the password sealed and never returns it', async () => {
    const [row] = await t.db
      .select({ ciphertext: instancesTable.secretsCiphertext, keyId: instancesTable.secretsKeyId })
      .from(instancesTable)
      .where(eq(instancesTable.id, instance.id));
    const sealed = { keyId: row!.keyId!, ciphertext: row!.ciphertext! };
    const opened = await services.secretBox.open(sealed, instanceSecretAad(instance.id));
    expect(JSON.parse(opened.toString('utf8'))).toEqual({ password: FAKE_PASSWORD });
    expect(row!.ciphertext!.toString('latin1')).not.toContain(FAKE_PASSWORD);

    const seen = [
      instance,
      value(await services.instances.getInstance(admin, instance.id)),
      value(await services.instances.listInstances(admin, {})),
      value(await services.instances.listInstanceTools(admin, instance.id)),
      await t.db.select().from(auditAdminEvents),
    ];
    expect(instance.secretSet).toBe(true);
    for (const result of seen) expect(JSON.stringify(result)).not.toContain(FAKE_PASSWORD);
  });

  it('passes the connection test with a pinned certificate as well as with a custom CA', async () => {
    const mail = fakeInstance(fake);
    const tls = { mode: 'pinned' as const, fingerprintSha256: fake.fingerprintSha256 };
    const probed = value(
      await services.instances.probeInstance(admin, {
        connectorType: 'email',
        config: mail.config,
        secrets: mail.secrets,
        tls,
      }),
    );
    expect(probed).toMatchObject({ ok: true });

    const pinned = value(
      await services.instances.createInstance(admin, {
        connectorType: 'email',
        slug: 'mail-pinned',
        displayName: 'Pinned mailbox',
        config: mail.config,
        secrets: mail.secrets,
        tls,
        reauthenticated: false,
      }),
    );
    expect(value(await services.instances.probeExisting(admin, pinned.id))).toMatchObject({
      ok: true,
    });
    expect(value(await services.instances.probeExisting(admin, instance.id))).toMatchObject({
      ok: true,
    });
    // A wrong pin is refused, so the pass above means something.
    const wrong = value(
      await services.instances.probeInstance(admin, {
        connectorType: 'email',
        config: mail.config,
        secrets: mail.secrets,
        tls: { mode: 'pinned', fingerprintSha256: '00'.repeat(32) },
      }),
    );
    expect(wrong.ok).toBe(false);
  });

  it('lists exactly the tools the grants allow', async () => {
    // Without any grant the instance does not exist for alice (404), so connect after the first.
    value(
      await services.grants.createGrant(admin, {
        instanceId: instance.id,
        subject: { kind: 'user', userId: alice.userId },
        scope: { kind: 'risk', maxRisk: 'read' },
        reauthenticated: false,
      }),
    );
    const client = await connect(aliceToken.plaintext);
    expect(await toolNames(client)).toEqual(namesWithRisk('read'));
    expect(await toolNames(client)).toHaveLength(5);

    value(
      await services.grants.createGrant(admin, {
        instanceId: instance.id,
        subject: { kind: 'user', userId: alice.userId },
        scope: { kind: 'risk', maxRisk: 'write' },
        reauthenticated: true,
      }),
    );
    const names = await toolNames(client);
    expect(names).toEqual(namesWithRisk('read', 'write'));
    expect(names).toHaveLength(10);
    for (const name of [
      'email_message_send',
      'email_message_reply',
      'email_message_forward',
      'email_message_delete',
      'email_folder_delete',
    ]) {
      expect(names).not.toContain(name);
    }

    await expectUnknownTool(client, 'email_message_send', sendArgs);
    expectedAudit.push(['alice', 'email_message_send', 'deny', 'no_grant', 'not_executed']);
    expect(fake.deliveries).toHaveLength(0);
  });

  it('reads the mailbox through MCP and keeps third-party text as data', async () => {
    const client = await connect(aliceToken.plaintext);

    const listed = await call('alice', client, 'email_message_list', { folder: 'INBOX' }, 'ok');
    expect(listed.isError).toBeFalsy();
    const list = json(listed);
    expect(Object.keys(list)[0]).toBe('notice');
    expect(list.folder).toBe('INBOX');
    const inbox = fake.store.messages('INBOX');
    expect(list.total).toBe(inbox.length);
    expect(
      list.items.map((item: { uid: number }) => item.uid).sort((a: number, b: number) => a - b),
    ).toEqual(inbox.map((m) => m.uid));
    expect(list.items.map((item: { subject: string }) => item.subject)).toContain(
      SEED.plain.subject,
    );

    const got = await call(
      'alice',
      client,
      'email_message_get',
      { folder: 'INBOX', uid: SEED.injection.uid },
      'ok',
    );
    expect(got.isError).toBeFalsy();
    const message = json(got);
    expect(Object.keys(message)[0]).toBe('notice');
    expect(message.message.body.text).toBe(INJECTION_TEXT);
    // Reading must not mark the message as read.
    expect(
      fake.store
        .messages('INBOX')
        .find((m) => m.uid === SEED.injection.uid)!
        .flags.has('\\Seen'),
    ).toBe(false);

    const withAttachments = json(
      await call(
        'alice',
        client,
        'email_message_get',
        { folder: 'INBOX', uid: SEED.attachments.uid },
        'ok',
      ),
    );
    const pixel = withAttachments.message.attachments.find(
      (a: { filename: string }) => a.filename === 'pixel.png',
    );
    expect(pixel).toBeDefined();
    const attachment = await call(
      'alice',
      client,
      'email_attachment_get',
      { folder: 'INBOX', uid: SEED.attachments.uid, index: pixel!.index },
      'ok',
    );
    expect(attachment.isError).toBeFalsy();
    const blocks = attachment.content as Content[];
    expect(blocks.map((b) => b.type)).toEqual(['text', 'image']);
    expect(blocks[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(blocks[1]!.data).toBe(PIXEL_PNG.toString('base64'));
    expect(json(attachment).attachment).toMatchObject({ kind: 'image', filename: 'pixel.png' });
  });

  it('runs a write tool against the mailbox', async () => {
    const client = await connect(aliceToken.plaintext);
    const uid = SEED.html.uid;
    const flagsOf = () => fake.store.messages('INBOX').find((m) => m.uid === uid)!.flags;
    expect(flagsOf().has('\\Seen')).toBe(false);

    const result = await call(
      'alice',
      client,
      'email_message_mark',
      { folder: 'INBOX', uids: [uid], seen: true },
      'ok',
    );
    expect(result.isError).toBeFalsy();
    expect(json(result)).toMatchObject({ folder: 'INBOX', updated: 1, changes: { seen: true } });
    expect(flagsOf().has('\\Seen')).toBe(true);
  });

  it('sends only after the confirmation step, exactly once', async () => {
    value(
      await services.grants.createGrant(admin, {
        instanceId: instance.id,
        subject: { kind: 'user', userId: alice.userId },
        scope: { kind: 'tool', toolName: 'email_message_send' },
        reauthenticated: true,
        confirmSlug: instance.slug,
      }),
    );
    const client = await connect(aliceToken.plaintext);
    expect(await toolNames(client)).toContain('email_message_send');
    const sentBefore = fake.store.messages('Sent').length;

    const preview = await call('alice', client, 'email_message_send', sendArgs, 'ok');
    expect(preview.isError).toBeFalsy();
    const step1 = json(preview);
    expect(step1).toMatchObject({ confirmation_required: true, tool: 'email_message_send' });
    expect(step1.confirmation_token).toEqual(expect.any(String));
    expect(fake.deliveries).toHaveLength(0);
    expect(fake.store.messages('Sent')).toHaveLength(sentBefore);

    const confirmed = await call(
      'alice',
      client,
      'email_message_send',
      { ...sendArgs, confirmation_token: step1.confirmation_token },
      'ok',
    );
    expect(confirmed.isError).toBeFalsy();
    expect(json(confirmed)).toMatchObject({ sent: true, accepted: 1 });
    expect(fake.deliveries).toHaveLength(1);
    const delivery = fake.deliveries[0]!;
    expect(delivery.from).toBe(instance.config.fromAddress);
    expect(delivery.to).toEqual([RECIPIENT]);
    expect(delivery.raw.toString('utf8')).toContain('Subject: Status report');
    expect(delivery.raw.toString('utf8')).toContain('Test Assistant');

    const sent = fake.store.messages('Sent');
    expect(sent).toHaveLength(sentBefore + 1);
    expect(sent.at(-1)!.raw.toString('utf8')).toContain('Subject: Status report');

    const replay = await call(
      'alice',
      client,
      'email_message_send',
      { ...sendArgs, confirmation_token: step1.confirmation_token },
      'tool_error',
    );
    expect(replay.isError).toBe(true);
    expect(json(replay)).toMatchObject({ code: 'confirmation_invalid' });
    expect(fake.deliveries).toHaveLength(1);
    expect(fake.store.messages('Sent')).toHaveLength(sentBefore + 1);
  });

  it('binds the confirmation token to the principal', async () => {
    value(
      await services.grants.createGrant(admin, {
        instanceId: instance.id,
        subject: { kind: 'user', userId: bob.userId },
        scope: { kind: 'risk', maxRisk: 'read' },
        reauthenticated: false,
      }),
    );
    value(
      await services.grants.createGrant(admin, {
        instanceId: instance.id,
        subject: { kind: 'user', userId: bob.userId },
        scope: { kind: 'tool', toolName: 'email_message_send' },
        reauthenticated: true,
        confirmSlug: instance.slug,
      }),
    );
    const aliceClient = await connect(aliceToken.plaintext);
    const bobClient = await connect(bobToken.plaintext);
    expect(await toolNames(bobClient)).toEqual(
      [...namesWithRisk('read'), 'email_message_send'].sort(),
    );

    const preview = json(await call('alice', aliceClient, 'email_message_send', sendArgs, 'ok'));
    expect(preview.confirmation_token).toEqual(expect.any(String));

    const stolen = await call(
      'bob',
      bobClient,
      'email_message_send',
      { ...sendArgs, confirmation_token: preview.confirmation_token },
      'tool_error',
    );
    expect(stolen.isError).toBe(true);
    expect(json(stolen)).toMatchObject({ code: 'confirmation_invalid' });
    expect(fake.deliveries).toHaveLength(1);

    // Bob's own preview works, and still nothing is delivered.
    const own = json(await call('bob', bobClient, 'email_message_send', sendArgs, 'ok'));
    expect(own.confirmation_required).toBe(true);
    expect(own.confirmation_token).not.toBe(preview.confirmation_token);
    expect(fake.deliveries).toHaveLength(1);
  });

  it('records an upstream failure as an upstream error, not as success', async () => {
    const client = await connect(aliceToken.plaintext);
    // Reads open the folder read-only (EXAMINE). The client keeps INBOX open from the earlier
    // calls, so another folder forces the command.
    fake.inject({ protocol: 'imap', command: 'EXAMINE', bye: 'shutting down', times: Infinity });
    let failed;
    try {
      failed = await call(
        'alice',
        client,
        'email_message_list',
        { folder: 'Projects' },
        'upstream_error',
      );
    } finally {
      fake.clearInjections();
    }
    expect(failed.isError).toBe(true);
    expect(json(failed)).toMatchObject({ code: 'unavailable', retryable: true });
    expect(text(failed)).not.toContain(FAKE_PASSWORD);

    // The client reconnects once the server behaves again.
    const again = await call('alice', client, 'email_message_list', { folder: 'INBOX' }, 'ok');
    expect(again.isError).toBeFalsy();
  });

  it('keeps working after the settings change, and demands the endpoint-key rules', async () => {
    const client = await connect(aliceToken.plaintext);
    const row = async () =>
      value(await services.instances.getInstance(admin, instance.id)) as InstanceDto;
    const config = (patch: Record<string, unknown>) => ({ ...instance.config, ...patch });

    for (const patch of [{ imapHost: 'localhost' }, { smtpPort: 2525 }]) {
      const refused = failure(
        await services.instances.updateInstance(admin, instance.id, {
          config: config(patch),
          secrets: fakeInstance(fake).secrets,
          reauthenticated: false,
        }),
      );
      expect(refused.code).toBe(ErrorCode.ReauthRequired);

      const noSecrets = failure(
        await services.instances.updateInstance(admin, instance.id, {
          config: config(patch),
          reauthenticated: true,
        }),
      );
      expect(noSecrets.code).toBe(ErrorCode.ValidationFailed);
      expect(noSecrets.fieldErrors).toHaveProperty('secrets');
    }
    expect((await row()).config).toEqual(instance.config);
    expect((await row()).revision).toBe(instance.revision);

    // A key that is not an endpoint needs neither re-authentication nor the password.
    const connectionsBefore = fake.stats.imapConnections;
    const renamed = value(
      await services.instances.updateInstance(admin, instance.id, {
        config: config({ fromName: 'Renamed Assistant' }),
        reauthenticated: false,
      }),
    );
    expect(renamed.config.fromName).toBe('Renamed Assistant');
    expect(renamed.revision).toBe(instance.revision + 1);
    const afterRename = await call(
      'alice',
      client,
      'email_message_list',
      { folder: 'INBOX', limit: 1 },
      'ok',
    );
    expect(afterRename.isError).toBeFalsy();
    // A fresh client had to connect: the gateway rebuilt it for the new revision.
    expect(fake.stats.imapConnections).toBeGreaterThan(connectionsBefore);

    // An endpoint change with re-authentication and the password re-entered goes through.
    const moved = value(
      await services.instances.updateInstance(admin, instance.id, {
        config: config({ fromName: 'Renamed Assistant', imapHost: 'localhost' }),
        secrets: fakeInstance(fake).secrets,
        reauthenticated: true,
      }),
    );
    expect(moved.config.imapHost).toBe('localhost');
    expect(moved.revision).toBe(instance.revision + 2);
    const loginsBefore = fake.stats.imapLogins.length;
    const afterMove = await call('alice', client, 'email_folder_list', {}, 'ok');
    expect(afterMove.isError).toBeFalsy();
    expect(fake.stats.imapLogins.length).toBeGreaterThan(loginsBefore);
    expect(fake.stats.imapLogins.every((login) => login.ok)).toBe(true);
  });

  it('has written every tools/call to the audit log', async () => {
    const rows = await t.db
      .select({
        tool: auditToolCalls.toolName,
        decision: auditToolCalls.decision,
        reason: auditToolCalls.denyReason,
        outcome: auditToolCalls.outcome,
        username: auditToolCalls.username,
        slug: auditToolCalls.instanceSlug,
        risk: auditToolCalls.risk,
        args: auditToolCalls.argsRedacted,
      })
      .from(auditToolCalls)
      .orderBy(asc(auditToolCalls.id));
    expect(rows.map((r) => [r.username, r.tool, r.decision, r.reason, r.outcome])).toEqual(
      expectedAudit,
    );
    expect(rows.every((r) => r.slug === instance.slug)).toBe(true);

    // The upstream failure is not recorded as a success.
    const failed = rows.filter((r) => r.outcome === 'upstream_error');
    expect(failed.map((r) => r.tool)).toEqual(['email_message_list']);

    // The confirmed send: arguments are kept, the token is redacted, the password is nowhere.
    const sends = rows.filter((r) => r.tool === 'email_message_send' && r.decision === 'allow');
    const confirmed = sends.filter(
      (r) => (r.args as Record<string, unknown>).confirmation_token !== undefined,
    );
    expect(confirmed.length).toBeGreaterThanOrEqual(2);
    for (const row of confirmed) {
      expect(row.args).toMatchObject({ to: [RECIPIENT], confirmation_token: '[REDACTED]' });
      expect(row.risk).toBe('destructive');
    }
    expect(JSON.stringify(rows)).not.toContain(FAKE_PASSWORD);
    expect(JSON.stringify(rows)).not.toMatch(/"confirmation_token":"(?!\[REDACTED\])/);
  });
});
