/**
 * Upstream OAuth through the composition root: real MySQL, the services as `createServices`
 * wires them, the real `remote-mcp` connector definition and the fake authorization server from
 * `@zorma/core/testing`. Shows the wiring (redirect URI from `PUBLIC_BASE_URL`, the token source
 * the gateway gets, the instance service hooks); the protocol and service rules have their own
 * tests in `@zorma/core`.
 */
import { randomBytes } from 'node:crypto';
import { createSecretBox, createTokenUsageTracker } from '@zorma/auth';
import { isUpstreamAuthorizationRequired, noopLogger } from '@zorma/connector-sdk';
import { syncConnectorCatalogue } from '@zorma/core';
import { startFakeOAuthServer, type FakeOAuthServer } from '@zorma/core/testing';
import { instanceOauth } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { parseConfig, type InstanceId, type Result, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGatewayDeps } from './gateway-deps';
import { createServices, type Services, type UserActor } from './services';

const PUBLIC_BASE_URL = 'https://mcp.example.test';
const PASSWORD = 'correct horse battery staple 42';

function value<T, E>(result: Result<T, E>): T {
  if (!result.ok) throw new Error(`unexpected failure: ${JSON.stringify(result.error)}`);
  return result.value;
}

describe.skipIf(!hasTestDatabase())(
  'upstream OAuth wiring (MySQL, fake authorization server)',
  () => {
    let t: TestDatabase;
    let fake: FakeOAuthServer;
    let services: Services;
    let admin: UserActor;

    beforeAll(async () => {
      t = await createTestDatabase();
      fake = await startFakeOAuthServer();
      services = createServices({
        config: parseConfig({
          DATABASE_URL: t.url,
          PUBLIC_BASE_URL,
          MASTER_KEY_FILE: '/not/used/in/this/test',
          TRUSTED_PROXY_HOPS: '1',
        }),
        db: t.db,
        pool: t.pool,
        secretBox: createSecretBox({ current: randomBytes(32) }),
        tokenUsage: createTokenUsageTracker(),
        policyCacheTtlMs: 0,
      });
      await syncConnectorCatalogue(t.db, services.connectors.list());
      const code = value(await services.setup.issueCode()).code;
      const created = value(await services.setup.createFirstAdmin(code, 'root', PASSWORD, null));
      admin = {
        kind: 'user',
        userId: created.userId as UserId,
        username: 'root',
        role: 'admin',
        ip: '203.0.113.9',
        requestId: 'wiring',
      };
    });

    afterAll(async () => {
      await fake?.stop();
      await t?.drop();
    });

    it('authorizes a remote MCP server and hands its token to the gateway', async () => {
      const instance = value(
        await services.instances.createInstance(admin, {
          connectorType: 'remote-mcp',
          slug: 'remote-oauth',
          displayName: 'Remote',
          config: { baseUrl: fake.mcpUrl, auth: 'oauth' },
          secrets: {},
          tls: { mode: 'custom_ca', caPem: fake.caPem },
          reauthenticated: true,
        }),
      );
      const id = instance.id as InstanceId;
      const accessTokens = createGatewayDeps(services, { log: noopLogger }).accessTokens!;
      const before = await accessTokens(id)
        .accessToken()
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(isUpstreamAuthorizationRequired(before) && before.state).toBe('not_authorized');

      const { authorizationUrl } = value(
        await services.upstreamOAuth.begin(admin, id, { reauthenticated: true }),
      );
      expect(new URL(authorizationUrl).searchParams.get('redirect_uri')).toBe(
        `${PUBLIC_BASE_URL}/oauth/upstream/callback`,
      );
      const done = value(
        await services.upstreamOAuth.complete(admin, fake.approve(authorizationUrl)),
      );
      expect(done).toEqual({ slug: 'remote-oauth', owned: false, outcome: 'authorized' });

      const token = await accessTokens(id).accessToken();
      expect(fake.isAccessToken(token)).toBe(true);

      // A new base URL takes the authorization with it, in the same transaction.
      value(
        await services.instances.updateInstance(admin, id, {
          config: { baseUrl: `${fake.origin}/elsewhere`, auth: 'oauth' },
          secrets: {},
          reauthenticated: true,
        }),
      );
      expect(
        await t.db.select().from(instanceOauth).where(eq(instanceOauth.instanceId, id)),
      ).toEqual([]);
      const after = await accessTokens(id)
        .accessToken()
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(isUpstreamAuthorizationRequired(after) && after.state).toBe('not_authorized');
    });
  },
);
