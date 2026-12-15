/**
 * A remote MCP server behind `/mcp/<slug>` (static token mode) through the real stack: MySQL, the
 * services of the composition root (instances, grants, groups, tokens, policy engine, audit sink,
 * secret box), the wired gateway and a fake remote MCP server over HTTPS on the loopback
 * interface. Only the upstream is fake. The OAuth mode has its own file.
 */
import { createHash } from 'node:crypto';
import {
  FAKE_MCP_TOKEN,
  startFakeRemoteMcp,
  type FakeRemoteMcp,
} from '@zorma/connector-remote-mcp/testing';
import { type InstanceDto } from '@zorma/core';
import {
  auditAdminEvents,
  auditToolCalls,
  grants as grantsTable,
  instances as instancesTable,
} from '@zorma/db';
import { hasTestDatabase } from '@zorma/db/testing';
import { ClientCache, createGateway, type Gateway } from '@zorma/gateway';
import { noopLogger } from '@zorma/connector-sdk';
import { ErrorCode, newId, type GrantId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGatewayDeps } from './gateway-deps';
import {
  auditRows,
  createStack,
  eventually,
  failure,
  mcp,
  rpc,
  settled,
  toolCall,
  value,
  waitForAudit,
  type Stack,
} from './remote-mcp-path-kit';
import type { UserActor } from './services';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

describe.skipIf(!hasTestDatabase())('remote MCP server, token mode (MySQL, fake upstream)', () => {
  let stack: Stack;
  let fake: FakeRemoteMcp;
  let seq = 0;

  const input = (
    overrides: Record<string, unknown> = {},
    secrets: Record<string, unknown> = {},
  ) => ({
    connectorType: 'remote-mcp',
    slug: `remote-${++seq}`,
    displayName: 'Remote',
    config: { baseUrl: fake.url, auth: 'token', ...overrides },
    secrets: { token: FAKE_MCP_TOKEN, ...secrets },
    tls: fake.tls('custom_ca'),
    reauthenticated: false,
  });

  /** An admin-managed instance on the fake. */
  async function makeInstance(
    overrides: Record<string, unknown> = {},
    secrets: Record<string, unknown> = {},
    server: FakeRemoteMcp = fake,
  ): Promise<InstanceDto> {
    const base = input(overrides, secrets);
    return value(
      await stack.services.instances.createInstance(stack.admin, {
        ...base,
        config: { ...base.config, baseUrl: server.url },
        tls: server.tls('custom_ca'),
      }),
    );
  }

  /** Grants the whole instance to a user or group (needs re-authentication, like the dashboard). */
  async function grantWhole(instance: InstanceDto, actor: UserActor) {
    return value(
      await stack.services.grants.createGrant(stack.admin, {
        instanceId: instance.id,
        subject: { kind: 'user', userId: actor.userId },
        scope: { kind: 'instance' },
        reauthenticated: true,
        confirmSlug: instance.slug,
      }),
    ).grant;
  }

  /** A user with their own token. */
  async function user(name: string, tokenOptions: Parameters<Stack['mint']>[1] = {}) {
    const actor = await stack.person(name);
    const token = await stack.mint(actor, tokenOptions);
    return { actor, token, bearer: token.plaintext };
  }

  const reply = async (call: Parameters<typeof mcp>[1]) => settled(await mcp(stack, call));

  beforeAll(async () => {
    stack = await createStack();
    fake = await startFakeRemoteMcp();
  });

  afterAll(async () => {
    await fake?.close();
    await stack?.close();
  });

  describe('the proxy path', () => {
    let instance: InstanceDto;
    let alice: Awaited<ReturnType<typeof user>>;

    beforeAll(async () => {
      instance = await makeInstance();
      alice = await user('alice');
      await grantWhole(instance, alice.actor);
    });

    it('passes the handshake, the tool list and a call through byte for byte and swaps the credential', async () => {
      const before = fake.requests.length;
      // Everything a browser-like client could add; none of it may reach the upstream.
      const hostile = {
        cookie: 'dashboard_session=secret',
        'x-forwarded-for': '203.0.113.77',
        'x-forwarded-proto': 'http',
        forwarded: 'for=10.0.0.1',
        'x-api-key': 'client-supplied-key',
        'proxy-authorization': 'Basic Zm9vOmJhcg==',
        'accept-language': 'de',
        'user-agent': 'e2e-client/1.0',
      };
      const sent = [
        rpc('initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'e2e', version: '1' },
        }),
      ];
      const init = await mcp(stack, {
        bearer: alice.bearer,
        slug: instance.slug,
        body: sent[0],
        headers: hostile,
      });
      expect(init.status).toBe(200);
      const session = init.headers.get('mcp-session-id');
      expect(session).toEqual(expect.any(String));
      expect(fake.sessions.has(session!)).toBe(true);
      const initText = await init.text();

      const sessionHeaders = {
        ...hostile,
        'mcp-session-id': session!,
        'mcp-protocol-version': '2025-06-18',
      };
      sent.push(rpc('tools/list'));
      const list = await mcp(stack, {
        bearer: alice.bearer,
        slug: instance.slug,
        body: sent[1],
        headers: sessionHeaders,
      });
      const listText = await list.text();
      sent.push(toolCall('echo', { text: 'hello through the gateway' }));
      const call = await mcp(stack, {
        bearer: alice.bearer,
        slug: instance.slug,
        body: sent[2],
        headers: sessionHeaders,
      });
      const callText = await call.text();
      for (const response of [list, call]) expect(response.status).toBe(200);

      const records = fake.requests.slice(before);
      expect(records).toHaveLength(3);
      // The client got exactly what the upstream wrote, and the upstream got exactly what was sent.
      expect([initText, listText, callText]).toEqual(records.map((r) => r.responseBody));
      expect(records.map((r) => r.body)).toEqual(sent.map((m) => JSON.stringify(m)));
      expect(JSON.parse(callText)).toMatchObject({
        result: { content: [{ type: 'text', text: 'hello through the gateway' }] },
      });
      // The session id made the round trip in both directions.
      expect(records[1]!.headers['mcp-session-id']).toBe(session);
      expect(records[2]!.headers['mcp-session-id']).toBe(session);
      expect(records[2]!.headers['mcp-protocol-version']).toBe('2025-06-18');

      for (const record of records) {
        // The static credential, and nothing of the caller's.
        expect(record.headers.authorization).toBe(`Bearer ${FAKE_MCP_TOKEN}`);
        expect(JSON.stringify(record.headers)).not.toContain(alice.bearer);
        for (const name of [
          'cookie',
          'x-forwarded-for',
          'x-forwarded-proto',
          'forwarded',
          'x-api-key',
          'proxy-authorization',
        ]) {
          expect(record.headers[name], name).toBeUndefined();
        }
        // The allow-listed ones do.
        expect(record.headers['accept-language']).toBe('de');
        expect(record.headers['user-agent']).toBe('e2e-client/1.0');
      }

      // Upstream headers that are not on the allow-list stay behind.
      for (const response of [init, list, call]) {
        expect(response.headers.get('set-cookie')).toBeNull();
        expect(response.headers.get('x-upstream-internal')).toBeNull();
        expect(response.headers.get('content-type')).toBe('application/json');
        expect(response.headers.get('x-request-id')).toEqual(expect.any(String));
      }
    });

    it('never forwards the gateway token anywhere, also not when the client repeats it elsewhere', async () => {
      const before = fake.requests.length;
      const reply1 = await mcp(stack, {
        bearer: alice.bearer,
        slug: instance.slug,
        body: toolCall('echo', { text: 'x' }),
        // `mcp-*` headers are forwarded by design, so a client that puts its token in one is
        // the client's own doing; the Authorization header, however, is always replaced.
        headers: { 'x-custom-token': alice.bearer },
      });
      await reply1.text();
      const record = fake.requests[before]!;
      expect(record.headers['x-custom-token']).toBeUndefined();
      expect(JSON.stringify(record.headers)).not.toContain(alice.bearer);
    });

    it('answers in the upstream’s event-stream mode as it is, and relays a GET stream and the session end', async () => {
      fake.responseMode = 'sse';
      try {
        const before = fake.requests.length;
        const init = await mcp(stack, {
          bearer: alice.bearer,
          slug: instance.slug,
          body: rpc('initialize', {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'e2e', version: '1' },
          }),
        });
        expect(init.headers.get('content-type')).toBe('text/event-stream');
        const session = init.headers.get('mcp-session-id')!;
        expect(session).toEqual(expect.any(String));
        const initText = await init.text();

        const call = await mcp(stack, {
          bearer: alice.bearer,
          slug: instance.slug,
          body: toolCall('echo', { text: 'streamed' }),
          headers: { 'mcp-session-id': session },
        });
        expect(call.headers.get('content-type')).toBe('text/event-stream');
        // Intermediaries must neither compress nor buffer a stream, and nothing may keep it: the
        // gateway's own value, not the upstream's `no-cache`.
        expect(call.headers.get('cache-control')).toBe('no-store, no-transform');
        expect(call.headers.get('x-content-type-options')).toBe('nosniff');
        expect(call.headers.get('content-security-policy')).toBe(
          "default-src 'none'; frame-ancestors 'none'; sandbox",
        );
        const callText = await call.text();
        const [initRecord, callRecord] = fake.requests.slice(before);
        expect(initText).toBe(initRecord!.responseBody);
        expect(callText).toBe(callRecord!.responseBody);
        // The progress notification and the answer arrive as separate events.
        expect(callText.match(/^event: message$/gm)).toHaveLength(2);

        // GET: an event stream that receives a message the upstream pushes later.
        const get = await mcp(stack, {
          bearer: alice.bearer,
          slug: instance.slug,
          method: 'GET',
          headers: { 'mcp-session-id': session },
        });
        expect(get.status).toBe(200);
        expect(get.headers.get('content-type')).toBe('text/event-stream');
        expect(get.headers.get('set-cookie')).toBeNull();
        const reader = get.body!.getReader();
        const decoder = new TextDecoder();
        let received = '';
        const readUntil = async (pattern: RegExp) => {
          while (!pattern.test(received)) {
            const chunk = await reader.read();
            if (chunk.done) throw new Error(`stream ended before ${pattern}: ${received}`);
            received += decoder.decode(chunk.value, { stream: true });
          }
        };
        await readUntil(/stream open/);
        fake.push({ jsonrpc: '2.0', method: 'notifications/message', params: { data: 'pushed' } });
        await readUntil(/pushed/);
        const getRecord = fake.requests.find(
          (r) => r.method === 'GET' && r.headers['mcp-session-id'] === session,
        )!;
        expect(received).toBe(getRecord.responseBody);
        expect(getRecord.headers.authorization).toBe(`Bearer ${FAKE_MCP_TOKEN}`);
        expect(getRecord.headers['mcp-session-id']).toBe(session);
        // Hanging up ends the upstream stream too.
        await reader.cancel();
        await eventually(async () => (fake.openStreams === 0 ? true : undefined));

        // DELETE ends the session at the upstream.
        const del = await mcp(stack, {
          bearer: alice.bearer,
          slug: instance.slug,
          method: 'DELETE',
          headers: { 'mcp-session-id': session },
        });
        expect(del.status).toBe(200);
        await del.text();
        expect(fake.sessions.has(session)).toBe(false);
      } finally {
        fake.responseMode = 'json';
      }
    });

    it('passes an upstream answer for an unknown session on, as the protocol uses it to restart a session', async () => {
      const unknown = await reply({
        bearer: alice.bearer,
        slug: instance.slug,
        body: rpc('tools/list'),
        headers: { 'mcp-session-id': 'no-such-session' },
      });
      expect(unknown.status).toBe(404);
      expect(JSON.parse(unknown.text)).toMatchObject({ error: { message: 'Session not found' } });
    });
  });

  describe('custom credential header', () => {
    it('sends the token in the configured header, without a scheme, and ignores the client’s own', async () => {
      const keyed = await startFakeRemoteMcp({
        headerName: 'X-API-Key',
        headerScheme: '',
        tokens: ['plain-api-key-42'],
        certificates: fake.certificates,
      });
      try {
        const instance = await makeInstance(
          { headerName: 'X-API-Key', headerScheme: '' },
          { token: 'plain-api-key-42' },
          keyed,
        );
        const bob = await user('bob-keyed');
        await grantWhole(instance, bob.actor);

        const response = await reply({
          bearer: bob.bearer,
          slug: instance.slug,
          body: toolCall('echo', { text: 'keyed' }),
          headers: { 'x-api-key': 'client-supplied-key' },
        });
        expect(response.status).toBe(200);
        const [record] = keyed.requests;
        expect(record!.headers['x-api-key']).toBe('plain-api-key-42');
        // No Authorization header at all: the gateway token is not a credential for the upstream.
        expect(record!.headers.authorization).toBeUndefined();
        expect(JSON.stringify(record!.headers)).not.toContain(bob.bearer);
        expect(JSON.stringify(record!.headers)).not.toContain('client-supplied-key');
      } finally {
        await keyed.close();
      }
    });
  });

  describe('plain http upstream', () => {
    it('forwards to an http:// server with the token, and warns in the connection test', async () => {
      const plain = await startFakeRemoteMcp({ plainHttp: true });
      try {
        const base = input({ baseUrl: plain.url });
        const instance = value(
          await stack.services.instances.createInstance(stack.admin, {
            ...base,
            tls: { mode: 'system' },
          }),
        );
        const bob = await user('bob-plain');
        await grantWhole(instance, bob.actor);

        const response = await reply({
          bearer: bob.bearer,
          slug: instance.slug,
          body: toolCall('echo', { text: 'plain' }),
        });
        expect(response.status).toBe(200);
        const [record] = plain.requests;
        expect(record!.headers.authorization).toBe(plain.credential());
        expect(JSON.stringify(record!.headers)).not.toContain(bob.bearer);

        const probe = value(await stack.services.instances.probeExisting(stack.admin, instance.id));
        expect(probe.ok).toBe(true);
        expect(probe.warnings?.map((w) => w.code)).toContain('plain_http');
      } finally {
        await plain.close();
      }
    });
  });

  describe('audit', () => {
    let instance: InstanceDto;
    let carol: Awaited<ReturnType<typeof user>>;

    beforeAll(async () => {
      instance = await makeInstance();
      carol = await user('carol');
      await grantWhole(instance, carol.actor);
    });

    it('records every tools/call with user, token, instance, tool and outcome, and no secrets', async () => {
      const call = (name: string, args: Record<string, unknown> = {}) =>
        reply({ bearer: carol.bearer, slug: instance.slug, body: toolCall(name, args) });
      expect((await call('echo', { text: 'audited' })).status).toBe(200);
      // A tool error and an unknown tool are protocol-level answers of a 200 response: the
      // gateway does not parse them, so both count as ok.
      expect((await call('fail')).status).toBe(200);
      expect((await call('no_such_tool')).status).toBe(200);
      // An upstream HTTP failure is an upstream_error with its status.
      fake.inject({
        rpcMethod: 'tools/call',
        status: 500,
        body: 'boom',
        headers: { 'content-type': 'text/plain' },
      });
      const failed = await call('echo', { text: 'will fail' });
      expect(failed).toMatchObject({ status: 500, text: 'boom' });
      // A batch is one request with two calls: two rows.
      await reply({
        bearer: carol.bearer,
        slug: instance.slug,
        body: [toolCall('echo', { text: 'one' }), toolCall('echo', { text: 'two' })],
      });
      // A tools/list is not a tool call.
      await reply({ bearer: carol.bearer, slug: instance.slug, body: rpc('tools/list') });

      const rows = (
        await eventually(async () => {
          const found = (await waitForAudit(stack.t, 1)).filter(
            (r) => r.instanceId === instance.id,
          );
          return found.length >= 6 ? found : undefined;
        })
      ).sort((a, b) => a.id - b.id);
      expect(rows.map((r) => [r.toolName, r.outcome, r.upstreamStatus])).toEqual([
        ['echo', 'ok', null],
        ['fail', 'ok', null],
        ['no_such_tool', 'ok', null],
        ['echo', 'upstream_error', 500],
        ['echo', 'ok', null],
        ['echo', 'ok', null],
      ]);
      const grant = await stack.t.db
        .select()
        .from(grantsTable)
        .where(eq(grantsTable.instanceId, instance.id));
      expect(rows[0]).toMatchObject({
        userId: carol.actor.userId,
        username: 'carol',
        tokenId: carol.token.id,
        instanceId: instance.id,
        instanceSlug: instance.slug,
        instanceOwnerId: null,
        toolName: 'echo',
        // The gateway cannot classify a remote tool.
        risk: null,
        decision: 'allow',
        denyReason: null,
        matchedGrantIds: [grant[0]!.id],
        argsRedacted: { text: 'audited' },
        upstreamStatus: null,
      });
      expect(rows[0]!.resultBytes).toBeGreaterThan(0);
      expect(rows[0]!.argsSha256?.toString('hex')).toBe(sha256('{"text":"audited"}'));
      // Both calls of the batch carry the same request id.
      expect(rows[4]!.requestId).toBe(rows[5]!.requestId);
      expect(rows[4]!.requestId).not.toBe(rows[0]!.requestId);

      // The dashboard's query shows the same rows.
      const listed = value(
        await stack.services.auditLog.listToolCalls(
          stack.admin,
          { instanceId: instance.id },
          { limit: 50 },
        ),
      );
      expect(listed.items).toHaveLength(6);
      expect(listed.items.every((item) => item.risk === null && item.decision === 'allow')).toBe(
        true,
      );

      // Neither the upstream credential nor a gateway token is in any audit row.
      const everything = JSON.stringify([
        await stack.t.db.select().from(auditToolCalls),
        await stack.t.db.select().from(auditAdminEvents),
      ]);
      expect(everything).not.toContain(FAKE_MCP_TOKEN);
      expect(everything).not.toContain(carol.bearer);
    });

    it('records a refused call too, with its reason and without an upstream request', async () => {
      const dave = await user('dave-no-grant');
      const before = fake.requests.length;
      const refused = await reply({
        bearer: dave.bearer,
        slug: instance.slug,
        body: toolCall('echo'),
      });
      expect(refused.status).toBe(404);
      expect(fake.requests).toHaveLength(before);
      const rows = await eventually(async () => {
        const found = (await waitForAudit(stack.t, 1)).filter(
          (r) => r.userId === dave.actor.userId,
        );
        return found.length > 0 ? found : undefined;
      });
      expect(rows[0]).toMatchObject({
        decision: 'deny',
        denyReason: 'no_grant',
        outcome: 'not_executed',
        instanceId: instance.id,
      });
    });
  });

  describe('access', () => {
    let instance: InstanceDto;
    let other: InstanceDto;

    beforeAll(async () => {
      instance = await makeInstance();
      other = await makeInstance();
    });

    /** The 404 of a slug that was never issued, for the same token. */
    async function unknownSlug(bearer: string, method: 'POST' | 'GET') {
      return reply({
        bearer,
        slug: 'remote-never-issued',
        method,
        body: rpc('tools/list'),
        ...(method === 'GET' && { headers: { 'mcp-session-id': 'x' } }),
      });
    }

    async function expectUniform404(bearer: string, slug = instance.slug) {
      const before = fake.requests.length;
      for (const method of ['POST', 'GET'] as const) {
        const denied = await reply({
          bearer,
          slug,
          method,
          body: rpc('tools/list'),
          ...(method === 'GET' && { headers: { 'mcp-session-id': 'x' } }),
        });
        expect(denied.status, method).toBe(404);
        expect(denied, method).toEqual(await unknownSlug(bearer, method));
      }
      // The upstream was never contacted.
      expect(fake.requests).toHaveLength(before);
    }

    async function expectReaches(bearer: string, slug = instance.slug) {
      const res = await reply({ bearer, slug, body: rpc('tools/list') });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text).result.tools.length).toBeGreaterThan(0);
    }

    it('gives nothing without a grant', async () => {
      const u = await user('nobody');
      await expectUniform404(u.bearer);
    });

    it('is closed to read, write and named-tool grants, which cannot cover every tool of a server it does not know', async () => {
      const u = await user('partial');
      for (const maxRisk of ['read', 'write'] as const) {
        value(
          await stack.services.grants.createGrant(stack.admin, {
            instanceId: instance.id,
            subject: { kind: 'user', userId: u.actor.userId },
            scope: { kind: 'risk', maxRisk },
            reauthenticated: true,
          }),
        );
        await expectUniform404(u.bearer);
      }
      // The grant service knows no tool of this connector, so a named-tool grant cannot be made.
      const named = await stack.services.grants.createGrant(stack.admin, {
        instanceId: instance.id,
        subject: { kind: 'user', userId: u.actor.userId },
        scope: { kind: 'tool', toolName: 'echo' },
        reauthenticated: true,
      });
      expect(failure(named).code).toBe(ErrorCode.ValidationFailed);
      // A row of that kind (written by hand, as an old version or a connector change might leave
      // one behind) does not open the instance either.
      await stack.t.db.insert(grantsTable).values({
        id: newId<GrantId>(),
        instanceId: instance.id,
        userId: u.actor.userId,
        toolName: 'echo',
      });
      await expectUniform404(u.bearer);
    });

    it('is closed to a token capped at write, or limited to other instances', async () => {
      const capped = await user('capped', { maxRisk: 'write' });
      await grantWhole(instance, capped.actor);
      await expectUniform404(capped.bearer);

      const limited = await user('limited');
      await grantWhole(instance, limited.actor);
      await grantWhole(other, limited.actor);
      const onlyOther = await stack.mint(limited.actor, {
        instanceIds: [other.id],
        name: 'other only',
      });
      await expectUniform404(onlyOther.plaintext);
      await expectReaches(onlyOther.plaintext, other.slug);
      // The same user with an unrestricted token reaches both.
      await expectReaches(limited.bearer);
    });

    it('follows the instance: disabled, capped below destructive, deleted', async () => {
      const u = await user('follower');
      await grantWhole(instance, u.actor);
      await expectReaches(u.bearer);

      const { instances } = stack.services;
      value(await instances.setEnabled(stack.admin, instance.id, false));
      await expectUniform404(u.bearer);
      value(await instances.setEnabled(stack.admin, instance.id, true, true));
      await expectReaches(u.bearer);

      value(await instances.setMaxRisk(stack.admin, instance.id, 'write'));
      await expectUniform404(u.bearer);
      value(await instances.setMaxRisk(stack.admin, instance.id, 'destructive', true));
      await expectReaches(u.bearer);

      const doomed = await makeInstance();
      await grantWhole(doomed, u.actor);
      await expectReaches(u.bearer, doomed.slug);
      value(await instances.softDelete(stack.admin, doomed.id));
      await expectUniform404(u.bearer, doomed.slug);
    });

    it('opens for a destructive-level grant and for a grant through a group, and closes on revocation', async () => {
      const viaRisk = await user('risk-destructive');
      const riskGrant = value(
        await stack.services.grants.createGrant(stack.admin, {
          instanceId: instance.id,
          subject: { kind: 'user', userId: viaRisk.actor.userId },
          scope: { kind: 'risk', maxRisk: 'destructive' },
          reauthenticated: true,
          confirmSlug: instance.slug,
        }),
      ).grant;
      await expectReaches(viaRisk.bearer);
      value(await stack.services.grants.deleteGrant(stack.admin, riskGrant.id));
      await expectUniform404(viaRisk.bearer);

      const member = await user('group-member');
      const group = value(
        await stack.services.groups.createGroup(stack.admin, { name: 'remote-users' }),
      );
      value(
        await stack.services.groups.addMember(stack.admin, group.id, member.actor.userId, true),
      );
      await expectUniform404(member.bearer);
      const groupGrant = value(
        await stack.services.grants.createGrant(stack.admin, {
          instanceId: instance.id,
          subject: { kind: 'group', groupId: group.id },
          scope: { kind: 'instance' },
          reauthenticated: true,
          confirmSlug: instance.slug,
        }),
      ).grant;
      await expectReaches(member.bearer);
      // Leaving the group takes the access along, on the next request.
      value(await stack.services.groups.removeMember(stack.admin, group.id, member.actor.userId));
      await expectUniform404(member.bearer);
      value(
        await stack.services.groups.addMember(stack.admin, group.id, member.actor.userId, true),
      );
      await expectReaches(member.bearer);
      value(await stack.services.grants.deleteGrant(stack.admin, groupGrant.id));
      await expectUniform404(member.bearer);
    });

    it('stops at once when the token is revoked', async () => {
      const u = await user('revoked');
      await grantWhole(instance, u.actor);
      await expectReaches(u.bearer);
      value(await stack.services.tokens.revoke(u.actor, u.token.id));
      const res = await reply({ bearer: u.bearer, slug: instance.slug, body: rpc('tools/list') });
      expect(res.status).toBe(401);
    });
  });

  describe('credential changes', () => {
    it('uses a rotated token on the next request and a new base URL as soon as it is saved', async () => {
      const instance = await makeInstance();
      const u = await user('rotator');
      await grantWhole(instance, u.actor);
      const before = fake.requests.length;
      expect(
        (await reply({ bearer: u.bearer, slug: instance.slug, body: rpc('ping') })).status,
      ).toBe(200);
      expect(fake.requests[before]!.headers.authorization).toBe(`Bearer ${FAKE_MCP_TOKEN}`);

      // A secret the upstream does not accept is refused before it replaces the stored one.
      const refused = await stack.services.instances.rotateSecrets(stack.admin, instance.id, {
        secrets: { token: 'not-accepted-by-the-upstream' },
        reauthenticated: true,
      });
      expect(failure(refused).code).toBe(ErrorCode.UpstreamError);
      expect(
        (await reply({ bearer: u.bearer, slug: instance.slug, body: rpc('ping') })).status,
      ).toBe(200);

      const rotated = 'rotated-token-9876543210';
      fake.tokens.add(rotated);
      const revisionBefore = await stack.services.instances.getInstance(stack.admin, instance.id);
      value(
        await stack.services.instances.rotateSecrets(stack.admin, instance.id, {
          secrets: { token: rotated },
          reauthenticated: true,
        }),
      );
      expect(value(revisionBefore).revision).toBeLessThan(
        value(await stack.services.instances.getInstance(stack.admin, instance.id)).revision,
      );
      const mark = fake.requests.length;
      expect(
        (await reply({ bearer: u.bearer, slug: instance.slug, body: rpc('ping') })).status,
      ).toBe(200);
      const used = fake.requests.slice(mark);
      expect(used).toHaveLength(1);
      expect(used[0]!.headers.authorization).toBe(`Bearer ${rotated}`);
      // The old one is no longer sent, even if the upstream would still take it.
      expect(fake.tokens.has(FAKE_MCP_TOKEN)).toBe(true);

      // A second server: the same certificate authority, another port.
      const second = await startFakeRemoteMcp({ certificates: fake.certificates });
      try {
        const secondCount = second.requests.length;
        const firstCount = fake.requests.length;
        value(
          await stack.services.instances.updateInstance(stack.admin, instance.id, {
            config: { baseUrl: second.url, auth: 'token' },
            secrets: { token: FAKE_MCP_TOKEN },
            reauthenticated: true,
          }),
        );
        expect(
          (await reply({ bearer: u.bearer, slug: instance.slug, body: rpc('ping') })).status,
        ).toBe(200);
        expect(second.requests).toHaveLength(secondCount + 1);
        expect(second.requests.at(-1)!.headers.authorization).toBe(`Bearer ${FAKE_MCP_TOKEN}`);
        // Not a single request went to the old address, the rotated token did not follow either.
        expect(fake.requests).toHaveLength(firstCount);
        expect(JSON.stringify(second.requests.map((r) => r.headers))).not.toContain(rotated);
      } finally {
        await second.close();
      }
    });
  });

  describe('upstream failures', () => {
    it('shows a rejected credential as 502, never as 401, and records it', async () => {
      const instance = await makeInstance();
      const u = await user('rejected');
      await grantWhole(instance, u.actor);
      fake.tokens.delete(FAKE_MCP_TOKEN);
      try {
        const res = await mcp(stack, {
          bearer: u.bearer,
          slug: instance.slug,
          body: toolCall('echo'),
        });
        expect(res.status).toBe(502);
        // A 401 here would make the client drop its gateway token or start an OAuth flow.
        expect(res.headers.get('www-authenticate')).toBeNull();
        const body = JSON.parse(await res.text());
        expect(body.error.message).toContain('rejected');
        expect(JSON.stringify(body)).not.toContain(FAKE_MCP_TOKEN);
        const rows = await eventually(async () => {
          const found = (await waitForAudit(stack.t, 1)).filter(
            (r) => r.instanceId === instance.id,
          );
          return found.length > 0 ? found : undefined;
        });
        expect(rows[0]).toMatchObject({
          toolName: 'echo',
          decision: 'allow',
          outcome: 'upstream_error',
          upstreamStatus: 401,
        });
      } finally {
        fake.tokens.add(FAKE_MCP_TOKEN);
      }
    });

    it('answers 502 when the upstream is gone', async () => {
      const gone = await startFakeRemoteMcp({ certificates: fake.certificates });
      const instance = await makeInstance({}, {}, gone);
      const u = await user('unreachable');
      await grantWhole(instance, u.actor);
      await gone.close();
      const res = await reply({ bearer: u.bearer, slug: instance.slug, body: toolCall('echo') });
      expect(res.status).toBe(502);
      expect(res.text).not.toContain('127.0.0.1');
      const rows = await eventually(async () => {
        const found = (await waitForAudit(stack.t, 1)).filter((r) => r.instanceId === instance.id);
        return found.length > 0 ? found : undefined;
      });
      expect(rows[0]).toMatchObject({ outcome: 'upstream_error', upstreamStatus: null });
    });
  });

  describe('answers the gateway does not pass on', () => {
    let instance: InstanceDto;
    let erin: Awaited<ReturnType<typeof user>>;

    beforeAll(async () => {
      instance = await makeInstance();
      erin = await user('erin');
      await grantWhole(instance, erin.actor);
    });

    const outcomeOf = async () => {
      const rows = await eventually(async () => {
        const found = (await waitForAudit(stack.t, 1)).filter((r) => r.instanceId === instance.id);
        return found.length > 0 ? found : undefined;
      });
      return rows.at(-1)!;
    };

    it('does not follow a redirect and does not describe it to the client', async () => {
      const target = await startFakeRemoteMcp({ certificates: fake.certificates });
      try {
        fake.inject({
          status: 307,
          headers: { location: `${target.origin}/mcp` },
        });
        const res = await mcp(stack, {
          bearer: erin.bearer,
          slug: instance.slug,
          body: toolCall('echo', { text: 'redirected' }),
        });
        expect(res.status).toBe(502);
        expect(res.headers.get('location')).toBeNull();
        expect((await res.text()).includes(target.origin)).toBe(false);
        // The credential did not follow the redirect.
        expect(target.requests).toHaveLength(0);
        expect(await outcomeOf()).toMatchObject({ outcome: 'upstream_error' });
      } finally {
        await target.close();
      }
    });

    it('refuses a compressed answer it could not pass on unchanged', async () => {
      fake.inject({
        status: 200,
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
        body: '\u001f\u008b',
      });
      const res = await reply({
        bearer: erin.bearer,
        slug: instance.slug,
        body: toolCall('echo', { text: 'zipped' }),
      });
      expect(res.status).toBe(502);
      expect(await outcomeOf()).toMatchObject({ outcome: 'upstream_error', upstreamStatus: 200 });
    });

    it('refuses a batch with more tool calls than it audits, before anything is forwarded', async () => {
      const before = fake.requests.length;
      const batch = Array.from({ length: 33 }, (_, i) => toolCall('echo', { text: String(i) }));
      const res = await reply({ bearer: erin.bearer, slug: instance.slug, body: batch });
      expect(res.status).toBe(400);
      expect(fake.requests).toHaveLength(before);
      const allowed = await reply({
        bearer: erin.bearer,
        slug: instance.slug,
        body: batch.slice(0, 32),
      });
      expect(allowed.status).toBe(200);
    });

    it('asks for a token before it says anything about the slug', async () => {
      const before = fake.requests.length;
      for (const slug of [instance.slug, 'remote-never-issued']) {
        for (const method of ['POST', 'GET', 'DELETE'] as const) {
          const res = await settled(
            await mcp(stack, {
              bearer: 'zmcp_not_a_real_token',
              slug,
              method,
              body: rpc('tools/list'),
            }),
          );
          expect(res.status).toBe(401);
        }
      }
      expect(fake.requests).toHaveLength(before);
    });
  });

  describe('headers, argument redaction and limits', () => {
    let instance: InstanceDto;
    let frank: Awaited<ReturnType<typeof user>>;
    /** A second gateway on the same services with tight passthrough limits. */
    let tight: Gateway;
    let tightLimits: { streams: number; streamMs: number; headersMs: number };

    const lastRow = async (
      match: (row: Awaited<ReturnType<typeof waitForAudit>>[number]) => boolean,
    ) =>
      eventually(async () => {
        const found = (await waitForAudit(stack.t, 1)).filter(
          (r) => r.instanceId === instance.id && match(r),
        );
        return found.length > 0 ? found.at(-1) : undefined;
      });

    const readAll = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
      let text = '';
      const decoder = new TextDecoder();
      for (;;) {
        const next = await reader.read();
        if (next.done) return text;
        text += decoder.decode(next.value, { stream: true });
      }
    };

    beforeAll(async () => {
      instance = await makeInstance();
      frank = await user('frank');
      await grantWhole(instance, frank.actor);
      tightLimits = { streams: 1, streamMs: 300, headersMs: 300 };
      tight = createGateway(
        createGatewayDeps(stack.services, {
          log: noopLogger,
          clientCache: new ClientCache({ drainMs: 0 }),
          config: {
            passthroughMaxStreamsPerToken: tightLimits.streams,
            passthroughMaxStreamMs: tightLimits.streamMs,
            passthroughHeadersTimeoutMs: tightLimits.headersMs,
          },
        }),
      );
    });
    afterAll(async () => {
      await tight?.close();
    });

    it('asks the upstream for an uncompressed answer and passes Last-Event-ID on', async () => {
      const before = fake.requests.length;
      const res = await reply({
        bearer: frank.bearer,
        slug: instance.slug,
        body: toolCall('echo', { text: 'plain' }),
        headers: { 'accept-encoding': 'gzip, br' },
      });
      expect(res.status).toBe(200);
      expect(fake.requests[before]!.headers['accept-encoding']).toBe('identity');

      const get = await mcp(stack, {
        bearer: frank.bearer,
        slug: instance.slug,
        method: 'GET',
        headers: { 'last-event-id': '41' },
      });
      expect(get.status).toBe(200);
      expect(fake.requests.at(-1)!.headers['last-event-id']).toBe('41');
      await get.body!.cancel();
      await eventually(async () => (fake.openStreams === 0 ? true : undefined));
    });

    it('stores the arguments of a call redacted, while the upstream gets them as sent', async () => {
      const args = { text: 'x', password: 'hunter2', nested: { api_key: 'key-12345' } };
      const res = await reply({
        bearer: frank.bearer,
        slug: instance.slug,
        body: toolCall('echo', args),
      });
      expect(res.status).toBe(200);
      expect(fake.requests.at(-1)!.body).toContain('hunter2');
      const row = await lastRow(
        (r) => r.toolName === 'echo' && JSON.stringify(r.argsRedacted).includes('REDACTED'),
      );
      expect(row!.argsRedacted).toEqual({
        text: 'x',
        password: '[REDACTED]',
        nested: { api_key: '[REDACTED]' },
      });
      expect(JSON.stringify(await auditRows(stack.t))).not.toMatch(/hunter2|key-12345/);
    });

    it('records a client that hangs up as cancelled', async () => {
      const hangUp = new AbortController();
      const pending = mcp(stack, {
        bearer: frank.bearer,
        slug: instance.slug,
        body: toolCall('slow', { ms: 5000 }),
        signal: hangUp.signal,
      }).then(
        (response) => response.text().catch(() => ''),
        () => '',
      );
      await eventually(async () =>
        fake.requests.some(
          (r) => (r.message as { params?: { name?: string } })?.params?.name === 'slow',
        )
          ? true
          : undefined,
      );
      hangUp.abort();
      await pending;
      const row = await lastRow((r) => r.toolName === 'slow');
      expect(row).toMatchObject({ decision: 'allow', outcome: 'cancelled', risk: null });
    });

    it('answers 504 when the upstream does not answer in time, and records a timeout', async () => {
      fake.inject({ rpcMethod: 'tools/call', status: 200, body: '{}', delayMs: 1200 });
      const res = await settled(
        await mcp(
          { gateway: tight },
          { bearer: frank.bearer, slug: instance.slug, body: toolCall('echo', { text: 'late' }) },
        ),
      );
      expect(res.status).toBe(504);
      const row = await lastRow((r) => r.outcome === 'timeout');
      expect(row).toMatchObject({ toolName: 'echo', decision: 'allow' });
    });

    it('limits the open streams per token and ends a stream at its lifetime, cleanly', async () => {
      const open = () =>
        mcp({ gateway: tight }, { bearer: frank.bearer, slug: instance.slug, method: 'GET' });
      const first = await open();
      expect(first.status).toBe(200);
      const second = await open();
      expect(second.status).toBe(429);
      expect(second.headers.get('retry-after')).toEqual(expect.any(String));
      await second.text();
      // The first one ends by itself once its lifetime is over, and the stream is not an error.
      const text = await readAll(first.body!.getReader());
      expect(text).toContain('stream open');
      await eventually(async () => (fake.openStreams === 0 ? true : undefined));
      // The place is free again.
      const third = await open();
      expect(third.status).toBe(200);
      await third.body!.cancel();
      await eventually(async () => (fake.openStreams === 0 ? true : undefined));
    });
  });

  describe('open event streams', () => {
    // Access is decided when an exchange opens and checked again at the interval of
    // `passthroughRevalidateMs` (100 ms in this stack): an exchange for which a new request would
    // be turned away is ended, whatever the upstream pushes afterwards.
    async function openStream(instance: InstanceDto, bearer: string) {
      const init = await mcp(stack, {
        bearer,
        slug: instance.slug,
        body: rpc('initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'e2e', version: '1' },
        }),
      });
      const session = init.headers.get('mcp-session-id')!;
      await init.text();
      const get = await mcp(stack, {
        bearer,
        slug: instance.slug,
        method: 'GET',
        headers: { 'mcp-session-id': session },
      });
      expect(get.status).toBe(200);
      const reader = get.body!.getReader();
      const decoder = new TextDecoder();
      const seen = { text: '', ended: false };
      const pump = (async () => {
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            seen.text += decoder.decode(next.value, { stream: true });
          }
        } catch {
          // The gateway ended the stream with an error: also an end.
        }
        seen.ended = true;
      })();
      await eventually(async () => (seen.text.includes('stream open') ? true : undefined));
      return {
        seen,
        async stop() {
          await reader.cancel().catch(() => {});
          await pump;
        },
      };
    }

    /** What the upstream pushes after the access went: it must not reach the client. */
    async function expectEnded(stream: Awaited<ReturnType<typeof openStream>>, othersOpen = 0) {
      await eventually(async () => (stream.seen.ended ? true : undefined), 5000);
      fake.push({
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: { data: 'after-revocation' },
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(stream.seen.text).not.toContain('after-revocation');
      await eventually(async () => (fake.openStreams === othersOpen ? true : undefined));
    }

    it('keeps relaying while access holds', async () => {
      const instance = await makeInstance();
      const u = await user('keeper');
      await grantWhole(instance, u.actor);
      const stream = await openStream(instance, u.bearer);
      try {
        await new Promise((resolve) => setTimeout(resolve, 400));
        fake.push({
          jsonrpc: '2.0',
          method: 'notifications/message',
          params: { data: 'still-allowed' },
        });
        await eventually(async () =>
          stream.seen.text.includes('still-allowed') ? true : undefined,
        );
        expect(stream.seen.ended).toBe(false);
      } finally {
        await stream.stop();
      }
    });

    it('stops relaying an open GET stream once the grant is revoked', async () => {
      const instance = await makeInstance();
      const u = await user('streamer');
      const grant = await grantWhole(instance, u.actor);
      const stream = await openStream(instance, u.bearer);
      try {
        value(await stack.services.grants.deleteGrant(stack.admin, grant.id));
        await expectEnded(stream);
      } finally {
        await stream.stop();
      }
    });

    it('stops relaying once the token is revoked', async () => {
      const instance = await makeInstance();
      const u = await user('revoked-streamer');
      await grantWhole(instance, u.actor);
      const stream = await openStream(instance, u.bearer);
      try {
        value(await stack.services.tokens.revoke(u.actor, u.token.id));
        await expectEnded(stream);
      } finally {
        await stream.stop();
      }
    });

    it('stops relaying once the instance is disabled, and not for somebody else’s stream', async () => {
      const instance = await makeInstance();
      const u = await user('disabled-streamer');
      await grantWhole(instance, u.actor);
      const other = await makeInstance();
      const v = await user('bystander');
      await grantWhole(other, v.actor);
      const stream = await openStream(instance, u.bearer);
      const bystander = await openStream(other, v.bearer);
      try {
        value(await stack.services.instances.setEnabled(stack.admin, instance.id, false));
        await expectEnded(stream, 1);
        expect(bystander.seen.ended).toBe(false);
      } finally {
        await stream.stop();
        await bystander.stop();
      }
    });

    it('stops relaying once the user is disabled', async () => {
      const instance = await makeInstance();
      const u = await user('suspended');
      await grantWhole(instance, u.actor);
      const stream = await openStream(instance, u.bearer);
      try {
        value(await stack.services.users.setStatus(stack.admin, u.actor.userId, 'disabled'));
        await expectEnded(stream);
      } finally {
        await stream.stop();
      }
    });
  });

  describe('input validation', () => {
    it('needs a token in token mode', async () => {
      const result = await stack.services.instances.createInstance(stack.admin, {
        ...input(),
        secrets: {},
      });
      const error = failure(result);
      expect(error.code).toBe(ErrorCode.ValidationFailed);
      expect(Object.keys(error.fieldErrors ?? {})).toEqual(['secrets.token']);
    });

    it('accepts a plain http URL with a token, but not with OAuth or another scheme', async () => {
      const created = await stack.services.instances.createInstance(stack.admin, {
        ...input({ baseUrl: 'http://127.0.0.1:9/mcp' }),
      });
      expect(created.ok && created.value.config.baseUrl).toBe('http://127.0.0.1:9/mcp');

      for (const overrides of [
        { baseUrl: 'http://127.0.0.1:9/mcp', auth: 'oauth' },
        { baseUrl: 'ftp://127.0.0.1:9/mcp' },
      ]) {
        const result = await stack.services.instances.createInstance(stack.admin, {
          ...input(overrides, { token: undefined }),
        });
        const error = failure(result);
        expect(error.code).toBe(ErrorCode.ValidationFailed);
        expect(Object.keys(error.fieldErrors ?? {})).toEqual(['config.baseUrl']);
      }
    });

    it.each([
      'Host',
      'Cookie',
      'Mcp-Session-Id',
      'X-Forwarded-For',
      'Content-Type',
      'Bad Name',
      'X\r\nInjected',
    ])('refuses %j as the credential header', async (headerName) => {
      const result = await stack.services.instances.createInstance(stack.admin, {
        ...input({ headerName }),
      });
      const error = failure(result);
      expect(error.code).toBe(ErrorCode.ValidationFailed);
      expect(Object.keys(error.fieldErrors ?? {})).toEqual(['config.headerName']);
    });

    it('refuses a token with characters that cannot go into a header, and a scheme with a space', async () => {
      const badToken = failure(
        await stack.services.instances.createInstance(
          stack.admin,
          input({}, { token: 'a b\r\nc' }),
        ),
      );
      expect(Object.keys(badToken.fieldErrors ?? {})).toEqual(['secrets.token']);
      const badScheme = failure(
        await stack.services.instances.createInstance(
          stack.admin,
          input({ headerScheme: 'Bearer x' }),
        ),
      );
      expect(Object.keys(badScheme.fieldErrors ?? {})).toEqual(['config.headerScheme']);
    });

    it('applies the same rules when an instance is changed', async () => {
      const instance = await makeInstance();
      const result = await stack.services.instances.updateInstance(stack.admin, instance.id, {
        config: { baseUrl: fake.url, auth: 'token', headerName: 'Cookie' },
        reauthenticated: true,
      });
      expect(failure(result).code).toBe(ErrorCode.ValidationFailed);
      const [row] = await stack.t.db
        .select()
        .from(instancesTable)
        .where(eq(instancesTable.id, instance.id));
      expect(row!.config).toMatchObject({ headerName: 'Authorization' });
    });
  });

  describe('connection test', () => {
    it('reports the server’s facts, and an auth failure for a token it does not accept', async () => {
      const instance = await makeInstance();
      const sessionsBefore = fake.sessions.size;
      const healthy = value(await stack.services.instances.probeExisting(stack.admin, instance.id));
      expect(healthy).toMatchObject({
        ok: true,
        version: '1.2.3',
        facts: { auth: 'token', server_name: 'fake-remote-mcp', server_version: '1.2.3', tools: 3 },
      });
      // The probe closed the session it opened.
      expect(fake.sessions.size).toBe(sessionsBefore);

      fake.tokens.delete(FAKE_MCP_TOKEN);
      try {
        const broken = value(
          await stack.services.instances.probeExisting(stack.admin, instance.id),
        );
        expect(broken).toMatchObject({ ok: false, kind: 'auth' });
        const stored = value(await stack.services.instances.getInstance(stack.admin, instance.id));
        expect(stored.lastTest).toMatchObject({ ok: false });
        expect(stored.health).toBe('failing');
      } finally {
        fake.tokens.add(FAKE_MCP_TOKEN);
      }
    });
  });

  describe('user-owned servers', () => {
    const setPrivateTargets = async (allowed: boolean) =>
      value(
        await stack.services.settings.set(
          stack.admin,
          'user_instances.allow_private_targets',
          allowed,
          {
            reauthenticated: true,
          },
        ),
      );
    const ownInput = () => ({
      connectorType: 'remote-mcp',
      slug: 'my-remote',
      displayName: 'Mine',
      config: { baseUrl: fake.url, auth: 'token' },
      secrets: { token: FAKE_MCP_TOKEN },
      tls: fake.tls('custom_ca'),
      reauthenticated: false,
    });

    it('refuses a loopback server by default and works once private targets are allowed, only for the owner', async () => {
      const owner = await user('owner');
      const admin = await stack.mint(stack.admin, { name: 'admin laptop' });
      const stranger = await user('stranger');

      const mark = fake.requests.length;
      const refusals = [
        failure(await stack.services.userInstances.probe(owner.actor, ownInput())),
        failure(await stack.services.userInstances.create(owner.actor, ownInput())),
      ];
      for (const error of refusals) {
        expect(error.code).toBe(ErrorCode.ValidationFailed);
        expect(Object.keys(error.fieldErrors ?? {})).toEqual(['config.baseUrl']);
      }
      expect(fake.requests).toHaveLength(mark);

      await setPrivateTargets(true);
      try {
        const own = value(await stack.services.userInstances.create(owner.actor, ownInput()));
        expect(own.ownerUserId).toBe(owner.actor.userId);

        // The owner needs no grant; nobody else gets in, an administrator included.
        const called = await reply({
          bearer: owner.bearer,
          slug: own.slug,
          body: toolCall('echo', { text: 'mine' }),
        });
        expect(called.status).toBe(200);
        expect(JSON.parse(called.text).result.content[0].text).toBe('mine');
        for (const bearer of [admin.plaintext, stranger.bearer]) {
          for (const method of ['POST', 'GET'] as const) {
            const denied = await reply({ bearer, slug: own.slug, method, body: toolCall('echo') });
            const unknown = await reply({
              bearer,
              slug: 'my-remote-zzzzzzzz',
              method,
              body: toolCall('echo'),
            });
            expect(denied.status).toBe(404);
            expect(denied).toEqual(unknown);
          }
        }
        // Not even a grant can be made for anybody else.
        const grant = await stack.services.grants.createGrant(stack.admin, {
          instanceId: own.id,
          subject: { kind: 'user', userId: stack.admin.userId },
          scope: { kind: 'instance' },
          reauthenticated: true,
          confirmSlug: own.slug,
        });
        expect(failure(grant).code).toBe(ErrorCode.NotFound);

        // The owner's call is audited with the owner snapshot; administrators never see it.
        const rows = await eventually(async () => {
          const found = (await waitForAudit(stack.t, 1)).filter(
            (r) => r.instanceId === own.id && r.decision === 'allow',
          );
          return found.length > 0 ? found : undefined;
        });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          userId: owner.actor.userId,
          tokenId: owner.token.id,
          instanceOwnerId: owner.actor.userId,
          toolName: 'echo',
          risk: null,
          outcome: 'ok',
        });
        const seenByAdmin = value(
          await stack.services.auditLog.listToolCalls(stack.admin, {}, { limit: 500 }),
        );
        expect(seenByAdmin.items.some((item) => item.instanceId === own.id)).toBe(false);
        const seenByOwner = value(
          await stack.services.userInstances.listToolCalls(owner.actor, own.slug),
        );
        expect(seenByOwner.items.map((item) => item.toolName)).toEqual(['echo']);
        // The denied attempts of others look like calls to an unknown slug: no instance, no owner.
        const denials = (await waitForAudit(stack.t, 1)).filter(
          (r) => r.instanceSlug === own.slug && r.decision === 'deny',
        );
        expect(denials.length).toBeGreaterThan(0);
        for (const denial of denials) {
          expect(denial).toMatchObject({ instanceId: null, instanceOwnerId: null });
        }

        // The connection test of the owner works; switching private targets off cuts the server
        // off at once, in the test and in the gateway, without a request reaching the upstream.
        expect(value(await stack.services.userInstances.test(owner.actor, own.slug)).ok).toBe(true);
        await setPrivateTargets(false);
        const cut = fake.requests.length;
        expect(value(await stack.services.userInstances.test(owner.actor, own.slug))).toMatchObject(
          {
            ok: false,
            kind: 'network',
          },
        );
        const refused = await reply({
          bearer: owner.bearer,
          slug: own.slug,
          body: toolCall('echo'),
        });
        expect(refused.status).toBe(502);
        expect(fake.requests).toHaveLength(cut);
      } finally {
        await setPrivateTargets(false);
      }
    });

    it('applies the owner’s own caps, because a proxied server is all or nothing', async () => {
      const owner = await user('capped-owner');
      const elsewhere = await makeInstance();
      await setPrivateTargets(true);
      try {
        const own = value(await stack.services.userInstances.create(owner.actor, ownInput()));
        const reaches = async (bearer: string) =>
          (await reply({ bearer, slug: own.slug, body: rpc('tools/list') })).status;
        expect(await reaches(owner.bearer)).toBe(200);

        // A token capped at write, or limited to other instances, cannot use the server.
        const capped = await stack.mint(owner.actor, { maxRisk: 'write', name: 'write only' });
        const listed = await stack.mint(owner.actor, {
          instanceIds: [elsewhere.id],
          name: 'elsewhere only',
        });
        expect(await reaches(capped.plaintext)).toBe(404);
        expect(await reaches(listed.plaintext)).toBe(404);
        const explicit = await stack.mint(owner.actor, { instanceIds: [own.id], name: 'this one' });
        expect(await reaches(explicit.plaintext)).toBe(200);

        // Nor can anybody once the server's own risk cap is lowered, or it is switched off.
        const { userInstances } = stack.services;
        value(await userInstances.setMaxRisk(owner.actor, own.id, 'write'));
        expect(await reaches(owner.bearer)).toBe(404);
        value(await userInstances.setMaxRisk(owner.actor, own.id, 'destructive', true));
        expect(await reaches(owner.bearer)).toBe(200);
        value(await userInstances.setEnabled(owner.actor, own.id, false));
        expect(await reaches(owner.bearer)).toBe(404);
        value(await userInstances.setEnabled(owner.actor, own.id, true, true));
        expect(await reaches(owner.bearer)).toBe(200);
      } finally {
        await setPrivateTargets(false);
      }
    });
  });
});

describe.skipIf(!hasTestDatabase())(
  'remote MCP server, request budget (MySQL, fake upstream)',
  () => {
    let stack: Stack;
    let fake: FakeRemoteMcp;

    beforeAll(async () => {
      // Three requests per minute for a token: the limiter of `createServices`, wired by
      // `createGatewayDeps` into the gateway.
      stack = await createStack({
        requestRateLimits: { callsPerMinute: 3, writeCallsPerMinute: 3 },
      });
      fake = await startFakeRemoteMcp();
    });
    afterAll(async () => {
      await fake?.close();
      await stack?.close();
    });

    it('counts every request forwarded to a remote server per token, answers 429 beyond it and audits the refused call once', async () => {
      const created = value(
        await stack.services.instances.createInstance(stack.admin, {
          connectorType: 'remote-mcp',
          slug: 'budgeted',
          displayName: 'Budgeted',
          config: { baseUrl: fake.url, auth: 'token' },
          secrets: { token: FAKE_MCP_TOKEN },
          tls: fake.tls('custom_ca'),
          reauthenticated: false,
        }),
      );
      const person = await stack.person('budget');
      value(
        await stack.services.grants.createGrant(stack.admin, {
          instanceId: created.id,
          subject: { kind: 'user', userId: person.userId },
          scope: { kind: 'instance' },
          reauthenticated: true,
          confirmSlug: created.slug,
        }),
      );
      const { plaintext: bearer } = await stack.mint(person);
      const other = await stack.mint(person, { name: 'second token' });

      for (const method of ['POST', 'POST', 'DELETE'] as const) {
        const res = await mcp(stack, { bearer, slug: created.slug, method, body: rpc('ping') });
        expect(res.status).not.toBe(429);
        await res.text();
      }
      const upstream = fake.requests.length;
      expect(upstream).toBe(3);

      const refused = await mcp(stack, { bearer, slug: created.slug, body: toolCall('echo') });
      expect(refused.status).toBe(429);
      expect(refused.headers.get('retry-after')).toEqual(expect.any(String));
      expect(refused.headers.get('x-content-type-options')).toBe('nosniff');
      await refused.text();
      const batch = await mcp(stack, {
        bearer,
        slug: created.slug,
        body: [toolCall('echo'), toolCall('echo')],
      });
      expect(batch.status).toBe(429);
      await batch.text();
      expect(fake.requests).toHaveLength(upstream);

      // One row per refused request, even for a batch; the budget belongs to the token.
      const rows = await waitForAudit(stack.t, 2);
      expect(rows.filter((r) => r.outcome === 'not_executed')).toHaveLength(2);
      expect(rows.every((r) => r.denyReason === 'rate_limited' && r.risk === null)).toBe(true);
      const fresh = await mcp(stack, {
        bearer: other.plaintext,
        slug: created.slug,
        body: rpc('ping'),
      });
      expect(fresh.status).toBe(200);
      await fresh.text();
    });
  },
);
