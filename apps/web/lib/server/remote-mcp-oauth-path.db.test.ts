/**
 * A remote MCP server that signs in with OAuth 2 (`auth = 'oauth'`) through the real stack:
 * MySQL, the services of the composition root (including the upstream OAuth service and the token
 * source it hands to the gateway), the wired gateway and the fake authorization server, which is
 * also the protected MCP endpoint, from `@zorma/core/testing`. The browser step of the flow is
 * played by `FakeOAuthServer.approve`. Static tokens have their own file.
 *
 * The OAuth service has no injectable clock in the composition root, so "time passes" is done by
 * moving the stored access token expiry into the past, which is the only thing the service
 * looks at.
 */
import { createTestCertificates, type TestCertificates } from '@zorma/connector-sdk/testing';
import { type InstanceDto } from '@zorma/core';
import {
  startFakeOAuthServer,
  type FakeOAuthOptions,
  type FakeOAuthServer,
} from '@zorma/core/testing';
import { instanceOauth, instanceOauthFlows, instances as instancesTable } from '@zorma/db';
import { hasTestDatabase } from '@zorma/db/testing';
import { ErrorCode, type InstanceId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createStack,
  eventually,
  failure,
  mcp,
  settled,
  toolCall,
  value,
  waitForAudit,
  type Stack,
} from './remote-mcp-path-kit';
import type { UserActor } from './services';

describe.skipIf(!hasTestDatabase())(
  'remote MCP server, OAuth mode (MySQL, fake authorization server)',
  () => {
    let stack: Stack;
    let certificates: TestCertificates;
    let fake: FakeOAuthServer;
    const extra: FakeOAuthServer[] = [];
    let seq = 0;

    async function startFake(options: FakeOAuthOptions = {}) {
      const server = await startFakeOAuthServer({ certificates, ...options });
      extra.push(server);
      return server;
    }

    const oauthRow = async (id: InstanceId) =>
      (await stack.t.db.select().from(instanceOauth).where(eq(instanceOauth.instanceId, id)))[0];
    const flowRows = (id: InstanceId) =>
      stack.t.db.select().from(instanceOauthFlows).where(eq(instanceOauthFlows.instanceId, id));
    const instanceRow = async (id: InstanceId) =>
      (await stack.t.db.select().from(instancesTable).where(eq(instancesTable.id, id)))[0]!;

    /** An OAuth instance on `server` (admin-managed unless `owner` is given). */
    async function makeInstance(
      options: {
        server?: FakeOAuthServer;
        config?: Record<string, unknown>;
        secrets?: Record<string, unknown>;
        owner?: UserActor;
      } = {},
    ): Promise<InstanceDto> {
      const server = options.server ?? fake;
      const base = {
        connectorType: 'remote-mcp',
        slug: `oauth-${++seq}`,
        displayName: 'Remote with OAuth',
        config: { baseUrl: server.mcpUrl, auth: 'oauth', ...options.config },
        secrets: options.secrets ?? {},
        tls: server.tls(),
        reauthenticated: true,
      };
      return value(
        options.owner
          ? await stack.services.userInstances.create(options.owner, base)
          : await stack.services.instances.createInstance(stack.admin, base),
      );
    }

    /** begin → the user approves at the authorization server → the callback. */
    async function authorize(actor: UserActor, instance: InstanceDto, server = fake) {
      const { authorizationUrl } = value(
        await stack.services.upstreamOAuth.begin(actor, instance.id, { reauthenticated: true }),
      );
      return value(
        await stack.services.upstreamOAuth.complete(actor, server.approve(authorizationUrl)),
      );
    }

    /** A user with a token and, for an admin-managed instance, the whole instance granted. */
    async function holder(name: string, instance: InstanceDto | null) {
      const actor = await stack.person(name);
      const token = await stack.mint(actor);
      if (instance && instance.ownerUserId === null) {
        value(
          await stack.services.grants.createGrant(stack.admin, {
            instanceId: instance.id,
            subject: { kind: 'user', userId: actor.userId },
            scope: { kind: 'instance' },
            reauthenticated: true,
            confirmSlug: instance.slug,
          }),
        );
      }
      return { actor, bearer: token.plaintext };
    }

    // The body is always read to the end: the audit row of a proxied call is written then.
    const call = async (bearer: string, slug: string) =>
      settled(await mcp(stack, { bearer, slug, body: toolCall('anything') }));
    const reply = call;

    /**
     * Requests with a bearer token that the fake's MCP endpoint saw (the unauthenticated request
     * of the discovery at the start of an authorization is not one of them).
     */
    const mcpRequests = (server = fake) =>
      server.requests
        .filter((r) => r.path === server.options.mcpPath && r.headers.authorization !== undefined)
        .map((r) => ({
          bearer: String(r.headers.authorization ?? '').replace(/^Bearer /, ''),
          headers: r.headers,
        }));

    /** Moves the stored access token's expiry into the past (the clock cannot be injected here). */
    const expireStoredToken = (id: InstanceId) =>
      stack.t.db
        .update(instanceOauth)
        .set({ accessExpiresAt: new Date(Date.now() - 10_000) })
        .where(eq(instanceOauth.instanceId, id));

    beforeAll(async () => {
      stack = await createStack();
      certificates = createTestCertificates({ hosts: ['127.0.0.1', 'localhost'] });
    });
    afterAll(async () => {
      await stack?.close();
    });
    beforeEach(async () => {
      fake = await startFake();
    });
    afterEach(async () => {
      for (const server of extra.splice(0)) await server.stop();
    });

    describe('authorization and the first request', () => {
      it('answers 503 until the server is authorized, then sends the access token the fake issued', async () => {
        const instance = await makeInstance();
        const u = await holder('oauth-user', instance);

        // Nothing authorized yet: the gateway does not even try the upstream.
        const early = await reply(u.bearer, instance.slug);
        expect(early.status).toBe(503);
        expect(early.text).toContain('authorize');
        expect(mcpRequests()).toHaveLength(0);
        const probed = value(
          await stack.services.instances.probeExisting(stack.admin, instance.id),
        );
        expect(probed).toMatchObject({ ok: false, kind: 'auth' });
        expect(
          value(await stack.services.upstreamOAuth.getStatus(stack.admin, instance.id)).status,
        ).toBe('not_authorized');
        const audited = await eventually(async () => {
          const rows = (await waitForAudit(stack.t, 1)).filter((r) => r.instanceId === instance.id);
          return rows.length > 0 ? rows : undefined;
        });
        expect(audited[0]).toMatchObject({
          toolName: 'anything',
          decision: 'allow',
          outcome: 'upstream_error',
        });

        // Starting an authorization is a sensitive action.
        expect(
          failure(
            await stack.services.upstreamOAuth.begin(stack.admin, instance.id, {
              reauthenticated: false,
            }),
          ).code,
        ).toBe(ErrorCode.ReauthRequired);

        const done = await authorize(stack.admin, instance);
        expect(done).toEqual({ slug: instance.slug, owned: false, outcome: 'authorized' });
        expect(
          value(await stack.services.upstreamOAuth.getStatus(stack.admin, instance.id)),
        ).toMatchObject({ status: 'authorized', hasRefreshToken: true });

        const ok = await call(u.bearer, instance.slug);
        expect(ok.status).toBe(200);
        expect(JSON.parse(ok.text)).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
        const [request] = mcpRequests();
        const issued = request!.bearer;
        expect(fake.isAccessToken(issued)).toBe(true);
        expect(issued).not.toBe(u.bearer);
        expect(JSON.stringify(request!.headers)).not.toContain(u.bearer);
        expect(
          value(await stack.services.instances.probeExisting(stack.admin, instance.id)).ok,
        ).toBe(true);

        // The tokens are sealed in the row; neither column nor metadata shows them.
        const row = (await oauthRow(instance.id))!;
        expect(row.status).toBe('authorized');
        expect(Buffer.from(row.secretsCiphertext!).includes(Buffer.from(issued))).toBe(false);
        expect(JSON.stringify(row)).not.toContain(issued);
        expect(row.secretsCiphertext!.length).toBeGreaterThan(issued.length);
        // And the pending request is used up.
        expect((await flowRows(instance.id)).every((flow) => flow.consumedAt !== null)).toBe(true);
      });
    });

    describe('expiry and renewal', () => {
      it('renews an expired token once for any number of parallel requests', async () => {
        const instance = await makeInstance();
        const u = await holder('expiring', instance);
        await authorize(stack.admin, instance);
        expect((await call(u.bearer, instance.slug)).status).toBe(200);
        const first = mcpRequests().at(-1)!.bearer;
        const revision = (await instanceRow(instance.id)).revision;

        await expireStoredToken(instance.id);
        fake.behaviour.tokenDelayMs = 250;
        const replies = await Promise.all(
          Array.from({ length: 6 }, () => reply(u.bearer, instance.slug)),
        );
        expect(replies.map((r) => r.status)).toEqual(Array(6).fill(200));
        expect(fake.refreshCount).toBe(1);
        expect(fake.count(fake.tokenPath, 'POST')).toBe(2); // the code exchange and one refresh
        const after = mcpRequests()
          .slice(1)
          .map((r) => r.bearer);
        expect(after).toHaveLength(6);
        expect(new Set(after).size).toBe(1);
        expect(after[0]).not.toBe(first);
        expect(fake.isAccessToken(after[0]!)).toBe(true);
        // A refresh is not a change of the instance, so no client is rebuilt for it.
        expect((await instanceRow(instance.id)).revision).toBe(revision);

        // Served from the stored token from now on.
        expect((await call(u.bearer, instance.slug)).status).toBe(200);
        expect(fake.refreshCount).toBe(1);
      });

      it('renews once and retries when the upstream rejects a token that looked valid', async () => {
        const instance = await makeInstance();
        const u = await holder('rejected-token', instance);
        await authorize(stack.admin, instance);
        expect((await call(u.bearer, instance.slug)).status).toBe(200);
        const first = mcpRequests().at(-1)!.bearer;

        fake.expireAccessTokens();
        fake.behaviour.tokenDelayMs = 250;
        const mark = fake.requests.length;
        const replies = await Promise.all(
          Array.from({ length: 5 }, () => reply(u.bearer, instance.slug)),
        );
        // The clients see the successful answer, not the 401.
        expect(replies.map((r) => r.status)).toEqual(Array(5).fill(200));
        expect(replies.every((r) => JSON.parse(r.text).result !== undefined)).toBe(true);
        expect(fake.refreshCount).toBe(1);
        const seen = fake.requests
          .slice(mark)
          .filter((r) => r.path === '/mcp' && r.headers.authorization !== undefined);
        const bearers = seen.map((r) => String(r.headers.authorization).replace(/^Bearer /, ''));
        // Five rejected attempts with the old token, five retries with the single new one.
        expect(bearers.filter((b) => b === first)).toHaveLength(5);
        const renewed = new Set(bearers.filter((b) => b !== first));
        expect(renewed.size).toBe(1);
        expect(bearers).toHaveLength(10);
      });

      it('keeps the authorization through a temporary outage of the authorization server and answers 502', async () => {
        const instance = await makeInstance();
        const u = await holder('outage', instance);
        await authorize(stack.admin, instance);
        fake.expireAccessTokens();
        fake.behaviour.refreshFailure = { status: 503 };
        const down = await reply(u.bearer, instance.slug);
        expect(down.status).toBe(502);
        expect((await oauthRow(instance.id))!.status).toBe('authorized');
        fake.behaviour.refreshFailure = null;
        expect((await call(u.bearer, instance.slug)).status).toBe(200);
      });
    });

    describe('a refused refresh', () => {
      it('answers 503, asks for a new authorization and leaves the instance revision alone', async () => {
        const instance = await makeInstance();
        const u = await holder('refused', instance);
        await authorize(stack.admin, instance);
        expect((await call(u.bearer, instance.slug)).status).toBe(200);
        const revision = (await instanceRow(instance.id)).revision;

        fake.revokeRefreshTokens();
        fake.expireAccessTokens();
        const refused = await reply(u.bearer, instance.slug);
        expect(refused.status).toBe(503);
        expect(refused.text).toContain('authorize');
        expect(refused.text).not.toMatch(/invalid_grant|at-|rt-/);
        const status = value(
          await stack.services.upstreamOAuth.getStatus(stack.admin, instance.id),
        );
        expect(status).toMatchObject({
          status: 'reauthorization_required',
          hasRefreshToken: false,
        });
        expect(status.lastError).toContain('invalid_grant');
        expect((await instanceRow(instance.id)).revision).toBe(revision);

        // From now on no request leaves for the upstream.
        const mark = fake.requests.length;
        expect((await call(u.bearer, instance.slug)).status).toBe(503);
        expect(fake.requests).toHaveLength(mark);
        expect(
          value(await stack.services.instances.probeExisting(stack.admin, instance.id)),
        ).toMatchObject({
          ok: false,
          kind: 'auth',
        });
        const rows = await eventually(async () => {
          const found = (await waitForAudit(stack.t, 1)).filter(
            (r) => r.instanceId === instance.id,
          );
          return found.length >= 3 ? found : undefined;
        });
        expect(rows.slice(-2).every((r) => r.outcome === 'upstream_error')).toBe(true);

        // Authorizing again restores the service, with the client registered the first time.
        await authorize(stack.admin, instance);
        expect(fake.registrations).toHaveLength(1);
        expect((await call(u.bearer, instance.slug)).status).toBe(200);
        expect(
          value(await stack.services.upstreamOAuth.getStatus(stack.admin, instance.id)).status,
        ).toBe('authorized');
      });
    });

    describe('changes that end an authorization', () => {
      it('never sends a token issued for the old server to a new base URL', async () => {
        const instance = await makeInstance();
        const u = await holder('mover', instance);
        await authorize(stack.admin, instance);
        expect((await call(u.bearer, instance.slug)).status).toBe(200);
        const oldToken = mcpRequests().at(-1)!.bearer;
        await stack.services.upstreamOAuth.begin(stack.admin, instance.id, {
          reauthenticated: true,
        });
        expect(await flowRows(instance.id)).not.toHaveLength(0);

        const second = await startFake();
        value(
          await stack.services.instances.updateInstance(stack.admin, instance.id, {
            config: { baseUrl: second.mcpUrl, auth: 'oauth' },
            secrets: {},
            reauthenticated: true,
          }),
        );
        expect(await oauthRow(instance.id)).toBeUndefined();
        expect(await flowRows(instance.id)).toHaveLength(0);
        // The tls setting still trusts the first server's CA; both fakes share one.
        const denied = await reply(u.bearer, instance.slug);
        expect(denied.status).toBe(503);
        expect(mcpRequests(second)).toHaveLength(0);
        expect(JSON.stringify(second.requests.map((r) => r.headers))).not.toContain(oldToken);

        await authorize(stack.admin, instance, second);
        expect((await call(u.bearer, instance.slug)).status).toBe(200);
        const arrived = mcpRequests(second);
        expect(arrived).toHaveLength(1);
        expect(second.isAccessToken(arrived[0]!.bearer)).toBe(true);
        expect(JSON.stringify(second.requests.map((r) => r.headers))).not.toContain(oldToken);
      });

      it('drops the authorization when the authentication switches to a static token, and sends only that', async () => {
        const instance = await makeInstance();
        const u = await holder('switcher', instance);
        await authorize(stack.admin, instance);
        expect((await call(u.bearer, instance.slug)).status).toBe(200);
        const oauthToken = mcpRequests().at(-1)!.bearer;

        value(
          await stack.services.instances.updateInstance(stack.admin, instance.id, {
            config: { baseUrl: fake.mcpUrl, auth: 'token' },
            secrets: { token: 'static-token-for-the-switch' },
            reauthenticated: true,
          }),
        );
        expect(await oauthRow(instance.id)).toBeUndefined();
        const mark = fake.requests.length;
        // The authorization server's MCP endpoint does not know the static token: 502, not 401.
        expect((await call(u.bearer, instance.slug)).status).toBe(502);
        const sent = fake.requests.slice(mark).filter((r) => r.path === '/mcp');
        expect(sent).toHaveLength(1);
        expect(sent[0]!.headers.authorization).toBe('Bearer static-token-for-the-switch');
        expect(JSON.stringify(sent[0]!.headers)).not.toContain(oauthToken);
      });

      it('drops the authorization when the client secret is rotated', async () => {
        const preRegistered = await startFake({
          clients: [
            {
              clientId: 'gateway-client',
              clientSecret: 'first-secret',
              authMethod: 'client_secret_basic',
            },
          ],
          registration: false,
        });
        const instance = await makeInstance({
          server: preRegistered,
          config: { oauthClientId: 'gateway-client' },
          secrets: { oauthClientSecret: 'first-secret' },
        });
        const u = await holder('rotating-secret', instance);
        await authorize(stack.admin, instance, preRegistered);
        expect((await call(u.bearer, instance.slug)).status).toBe(200);

        value(
          await stack.services.instances.rotateSecrets(stack.admin, instance.id, {
            secrets: { oauthClientSecret: 'second-secret' },
            reauthenticated: true,
          }),
        );
        expect(await oauthRow(instance.id)).toBeUndefined();
        expect((await call(u.bearer, instance.slug)).status).toBe(503);
      });
    });

    describe('disconnect and deletion', () => {
      it('stops serving after a disconnect, and a deletion removes every OAuth row', async () => {
        const instance = await makeInstance();
        const u = await holder('disconnected', instance);
        await authorize(stack.admin, instance);
        expect((await call(u.bearer, instance.slug)).status).toBe(200);
        const stored = (await oauthRow(instance.id))!;

        expect(
          value(await stack.services.upstreamOAuth.disconnect(stack.admin, instance.id)),
        ).toEqual({
          disconnected: true,
        });
        expect(await oauthRow(instance.id)).toBeUndefined();
        const mark = fake.requests.length;
        expect((await call(u.bearer, instance.slug)).status).toBe(503);
        expect(fake.requests).toHaveLength(mark);
        // The server was told to forget the refresh token, which was never readable in the row.
        expect(fake.revoked).toHaveLength(1);
        expect(Buffer.from(stored.secretsCiphertext!).includes(Buffer.from(fake.revoked[0]!))).toBe(
          false,
        );

        await authorize(stack.admin, instance);
        expect((await call(u.bearer, instance.slug)).status).toBe(200);
        // A pending request goes with the rest.
        await stack.services.upstreamOAuth.begin(stack.admin, instance.id, {
          reauthenticated: true,
        });
        expect(await flowRows(instance.id)).not.toHaveLength(0);
        value(await stack.services.instances.softDelete(stack.admin, instance.id));
        expect(await oauthRow(instance.id)).toBeUndefined();
        expect(await flowRows(instance.id)).toHaveLength(0);
        expect((await call(u.bearer, instance.slug)).status).toBe(404);
      });
    });

    describe('who may authorize what', () => {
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

      it('keeps admin-managed and user-owned instances apart, and a started request with its user', async () => {
        await setPrivateTargets(true);
        try {
          const managed = await makeInstance();
          const alice = await holder('alice-oauth', managed);
          const bob = await holder('bob-oauth', null);
          const own = await makeInstance({ owner: alice.actor });
          const { upstreamOAuth } = stack.services;

          // An ordinary user has nothing to do with an admin-managed instance.
          for (const target of [managed.id, managed.slug]) {
            expect(failure(await upstreamOAuth.getStatus(alice.actor, target)).code).toBe(
              ErrorCode.NotFound,
            );
            expect(
              failure(await upstreamOAuth.begin(alice.actor, target, { reauthenticated: true }))
                .code,
            ).toBe(ErrorCode.NotFound);
            expect(failure(await upstreamOAuth.disconnect(alice.actor, target)).code).toBe(
              ErrorCode.NotFound,
            );
          }
          // Neither do administrators and other users have to do with a user-owned one.
          for (const outsider of [stack.admin, bob.actor]) {
            for (const target of [own.id, own.slug]) {
              expect(failure(await upstreamOAuth.getStatus(outsider, target)).code).toBe(
                ErrorCode.NotFound,
              );
              expect(
                failure(await upstreamOAuth.begin(outsider, target, { reauthenticated: true }))
                  .code,
              ).toBe(ErrorCode.NotFound);
              expect(failure(await upstreamOAuth.disconnect(outsider, target)).code).toBe(
                ErrorCode.NotFound,
              );
            }
          }

          // A state started by one user cannot be finished by another, and a failed attempt does
          // not use it up.
          const { authorizationUrl } = value(
            await upstreamOAuth.begin(alice.actor, own.id, { reauthenticated: true }),
          );
          const approved = fake.approve(authorizationUrl);
          for (const thief of [bob.actor, stack.admin]) {
            expect(failure(await upstreamOAuth.complete(thief, approved)).code).toBe(
              ErrorCode.NotFound,
            );
          }
          expect(await oauthRow(own.id)).toBeUndefined();
          expect(value(await upstreamOAuth.complete(alice.actor, approved))).toEqual({
            slug: own.slug,
            owned: true,
            outcome: 'authorized',
          });
          // The same goes the other way round: the owner cannot finish an administrator's request.
          const adminFlow = value(
            await upstreamOAuth.begin(stack.admin, managed.id, { reauthenticated: true }),
          );
          expect(
            failure(
              await upstreamOAuth.complete(alice.actor, fake.approve(adminFlow.authorizationUrl)),
            ).code,
          ).toBe(ErrorCode.NotFound);

          // At the gateway: the owner reaches their server without a grant and with the token the
          // fake issued; the administrator's token gets the uniform 404.
          const used = await call(alice.bearer, own.slug);
          expect(used.status).toBe(200);
          const adminToken = await stack.mint(stack.admin, { name: 'admin laptop' });
          const foreign = await reply(adminToken.plaintext, own.slug);
          const unknown = await reply(adminToken.plaintext, 'oauth-never-issued');
          expect(foreign).toEqual(unknown);
          expect(foreign.status).toBe(404);
          // The audit row of the owner's call is the owner's alone.
          const rows = await eventually(async () => {
            const found = (await waitForAudit(stack.t, 1)).filter((r) => r.instanceId === own.id);
            return found.length > 0 ? found : undefined;
          });
          expect(rows[0]).toMatchObject({ instanceOwnerId: alice.actor.userId, outcome: 'ok' });
          const seenByAdmin = value(
            await stack.services.auditLog.listToolCalls(stack.admin, {}, { limit: 500 }),
          );
          expect(seenByAdmin.items.some((item) => item.instanceId === own.id)).toBe(false);

          // Deleting the owner's account takes the authorization with the instance.
          value(await stack.services.userInstances.delete(alice.actor, own.slug));
          expect(await oauthRow(own.id)).toBeUndefined();
        } finally {
          await setPrivateTargets(false);
        }
      });

      it('stops contacting a private address when that is switched off, for an authorization and for a renewal', async () => {
        await setPrivateTargets(true);
        const u = await holder('policy-flip', null);
        let own: InstanceDto;
        try {
          own = await makeInstance({ owner: u.actor });
          await authorize(u.actor, own);
          expect((await call(u.bearer, own.slug)).status).toBe(200);

          await setPrivateTargets(false);
          const mark = fake.requests.length;
          // The gateway does not connect, with a token that is still good ...
          expect((await call(u.bearer, own.slug)).status).toBe(502);
          // ... nor renews one that is not.
          await expireStoredToken(own.id);
          expect((await call(u.bearer, own.slug)).status).toBe(502);
          // Nor does a new authorization start.
          const refused = await stack.services.upstreamOAuth.begin(u.actor, own.id, {
            reauthenticated: true,
          });
          expect(refused.ok).toBe(false);
          expect(fake.requests).toHaveLength(mark);
          // The authorization itself is untouched, so the server works again as soon as it may.
          expect((await oauthRow(own.id))!.status).toBe('authorized');

          await setPrivateTargets(true);
          expect((await call(u.bearer, own.slug)).status).toBe(200);
          expect(fake.refreshCount).toBe(1);
        } finally {
          await setPrivateTargets(false);
        }
      });
    });
  },
);
