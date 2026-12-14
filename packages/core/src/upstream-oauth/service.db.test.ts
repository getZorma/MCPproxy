import {
  defineConnector,
  isUpstreamAuthorizationRequired,
  isUpstreamError,
  type ClientRuntime,
  type ProbeResult,
  type UpstreamTokenBinding,
} from '@zorma/connector-sdk';
import {
  auditAdminEvents,
  instanceOauth,
  instanceOauthFlows,
  instances,
  type Database,
} from '@zorma/db';
import { createTestCertificates } from '@zorma/connector-sdk/testing';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { ErrorCode, type InstanceId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Actor } from '../actor.ts';
import { DbAuditSink } from '../audit-log/db-audit-sink.ts';
import { syncConnectorCatalogue } from '../connectors/catalogue.ts';
import { createConnectorRegistry } from '../connectors/registry.ts';
import type { UserInstanceSettings } from '../instances/internal.ts';
import { createInstanceService, type InstanceService } from '../instances/service.ts';
import { FakeHasher, FakeSecretBox, FakeSessionRevoker, actorFor, seedUser } from '../testing.ts';
import { createUserInstanceService } from '../user-instances/service.ts';
import type { UserInstanceService } from '../user-instances/types.ts';
import { createUserService } from '../users/service.ts';
import { createUpstreamOAuthService } from './service.ts';
import { stateHash } from './protocol/pkce.ts';
import {
  startFakeOAuthServer,
  type FakeOAuthOptions,
  type FakeOAuthServer,
} from './testing/fake-oauth.ts';
import type { UpstreamOAuthService } from './types.ts';

const PUBLIC_BASE_URL = 'https://gateway.example.test';
const REDIRECT_URI = `${PUBLIC_BASE_URL}/oauth/upstream/callback`;

/**
 * A stand-in for the `remote-mcp` connector with the same config and secret fields, so these
 * tests do not depend on the proxy implementation. Its connection test asks the runtime's token
 * source for a token, which shows what the instance services hand to stored instances.
 */
function createRemoteMcpStandIn() {
  const runtimes: (ClientRuntime | undefined)[] = [];
  const connector = defineConnector({
    type: 'remote-mcp',
    displayName: 'Remote MCP (test)',
    version: '1.0.0',
    passthrough: true,
    configSchema: z.object({
      baseUrl: z.url(),
      auth: z.enum(['token', 'oauth']).default('token'),
      oauthClientId: z.string().default(''),
      oauthScopes: z.string().default(''),
    }),
    secretSchema: z.object({
      token: z.string().optional(),
      oauthClientSecret: z.string().optional(),
    }),
    checkInput: (cfg, secrets) =>
      cfg.auth === 'token' && !secrets.token ? { 'secrets.token': ['Enter the token'] } : null,
    async createClient(_cfg, _secrets, _tls, runtime) {
      runtimes.push(runtime);
      return { runtime };
    },
    async testConnection(client: { runtime: ClientRuntime | undefined }): Promise<ProbeResult> {
      const source = client.runtime?.accessTokens;
      if (!source) return { ok: false, kind: 'auth', message: 'no token source' };
      try {
        await source.accessToken();
        return { ok: true };
      } catch (error) {
        return { ok: false, kind: 'auth', message: (error as Error).message };
      }
    },
    tools: [],
  });
  return { connector, runtimes };
}

describe.skipIf(!hasTestDatabase())('upstream OAuth service (MySQL)', () => {
  let t: TestDatabase;
  const remote = createRemoteMcpStandIn();
  const secretBox = new FakeSecretBox();
  let audit: DbAuditSink;
  let oauth: UpstreamOAuthService;
  let adminSvc: InstanceService;
  let ownSvc: UserInstanceService;
  let fake: FakeOAuthServer;
  let clock = Date.parse('2026-12-01T10:00:00Z');
  const settings: UserInstanceSettings = {
    enabled: true,
    maxPerUser: 10,
    allowPrivateTargets: true,
  };
  const rateHits: string[] = [];
  /** Binding of every token source the instance services asked for (connection tests). */
  const probeBindings: (UpstreamTokenBinding | undefined)[] = [];
  let rateAllowed = true;

  let admin: Actor & { kind: 'user' };
  let admin2: Actor & { kind: 'user' };
  let alice: Actor & { kind: 'user' };
  let bob: Actor & { kind: 'user' };
  let seq = 0;

  async function person(name: string, role: 'admin' | 'user' = 'user') {
    const user = await seedUser(t.db, { username: `${name}-${++seq}`, role });
    return actorFor(user) as Actor & { kind: 'user' };
  }

  beforeAll(async () => {
    t = await createTestDatabase();
    await syncConnectorCatalogue(t.db, [remote.connector]);
    audit = new DbAuditSink(t.db);
    const common = {
      db: t.db,
      secretBox,
      audit,
      userInstanceSettings: async () => ({ ...settings }),
      userRateLimit: async (userId: string, action: string) => {
        rateHits.push(`${action}:${userId}`);
        return rateAllowed;
      },
    };
    oauth = createUpstreamOAuthService({
      ...common,
      publicBaseUrl: PUBLIC_BASE_URL,
      now: () => new Date(clock),
    });
    const instanceDeps = {
      ...common,
      connectors: createConnectorRegistry([remote.connector]),
      probeTimeoutMs: 5_000,
      accessTokens: (id: InstanceId, binding?: UpstreamTokenBinding) => {
        probeBindings.push(binding);
        return oauth.tokenSource(id, binding);
      },
    };
    adminSvc = createInstanceService(instanceDeps);
    ownSvc = createUserInstanceService(instanceDeps);
  });
  afterAll(async () => {
    await t?.drop();
  });

  async function startFake(options: FakeOAuthOptions = {}) {
    await fake?.stop();
    fake = await startFakeOAuthServer(options);
    return fake;
  }

  beforeEach(async () => {
    clock = Date.parse('2026-12-01T10:00:00Z');
    Object.assign(settings, { allowPrivateTargets: true });
    rateHits.length = 0;
    rateAllowed = true;
    await startFake();
    admin = await person('root', 'admin');
    admin2 = await person('root2', 'admin');
    alice = await person('alice');
    bob = await person('bob');
  });
  afterEach(async () => {
    await fake?.stop();
  });

  const oauthConfig = (overrides: Record<string, unknown> = {}) => ({
    baseUrl: fake.mcpUrl,
    auth: 'oauth',
    oauthClientId: '',
    oauthScopes: '',
    ...overrides,
  });

  async function adminInstance(
    config: Record<string, unknown> = {},
    secrets: Record<string, unknown> = {},
  ) {
    const result = await adminSvc.createInstance(admin, {
      connectorType: 'remote-mcp',
      slug: `remote-${++seq}`,
      displayName: 'Remote',
      config: oauthConfig(config),
      secrets,
      tls: { mode: 'custom_ca', caPem: fake.caPem },
      reauthenticated: true,
    });
    if (!result.ok) throw new Error(`create failed: ${JSON.stringify(result.error)}`);
    return result.value;
  }

  async function ownInstance(owner: Actor = alice, config: Record<string, unknown> = {}) {
    const result = await ownSvc.create(owner, {
      connectorType: 'remote-mcp',
      displayName: 'Mine',
      config: oauthConfig(config),
      secrets: {},
      tls: { mode: 'custom_ca', caPem: fake.caPem },
      reauthenticated: true,
    });
    if (!result.ok) throw new Error(`create failed: ${JSON.stringify(result.error)}`);
    return result.value;
  }

  async function begin(actor: Actor, id: string) {
    const result = await oauth.begin(actor, id, { reauthenticated: true });
    if (!result.ok) throw new Error(`begin failed: ${JSON.stringify(result.error)}`);
    return result.value.authorizationUrl;
  }

  /** begin → the user approves at the fake → callback; returns the completion. */
  async function authorize(actor: Actor, id: string) {
    const approved = fake.approve(await begin(actor, id));
    const done = await oauth.complete(actor, approved);
    if (!done.ok) throw new Error(`complete failed: ${JSON.stringify(done.error)}`);
    return done.value;
  }

  const oauthRow = async (id: string) =>
    (
      await t.db
        .select()
        .from(instanceOauth)
        .where(eq(instanceOauth.instanceId, id as InstanceId))
    )[0];
  const flowsOf = (id: string) =>
    t.db
      .select()
      .from(instanceOauthFlows)
      .where(eq(instanceOauthFlows.instanceId, id as InstanceId));
  const instanceRow = async (id: string) =>
    (
      await t.db
        .select()
        .from(instances)
        .where(eq(instances.id, id as InstanceId))
    )[0]!;
  const eventsFor = (id: string) =>
    t.db.select().from(auditAdminEvents).where(eq(auditAdminEvents.targetId, id));
  /** The plaintext most recently sealed with `aad`. */
  const sealedWith = (aad: string) =>
    [...secretBox.sealed].reverse().find((entry) => entry.aad === aad)?.plaintext;

  async function thrown(promise: Promise<unknown>): Promise<unknown> {
    return promise.then(
      () => {
        throw new Error('expected a failure');
      },
      (error: unknown) => error,
    );
  }

  describe('authorization flow', () => {
    it('authorizes an admin-managed instance with a dynamically registered client', async () => {
      const dto = await adminInstance();
      const url = new URL(await begin(admin, dto.id));
      expect(`${url.origin}${url.pathname}`).toBe(`${fake.issuer}/authorize`);
      expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(url.searchParams.get('resource')).toBe(fake.mcpUrl);
      expect(fake.registrations).toHaveLength(1);

      const [flow] = await flowsOf(dto.id);
      const state = url.searchParams.get('state')!;
      expect(flow!.stateHash.equals(stateHash(state))).toBe(true);
      expect(flow!.stateHash.toString('utf8')).not.toContain(state);
      expect(flow!.instanceRevision).toBe(dto.revision);
      expect(flow!.expiresAt.getTime() - clock).toBe(10 * 60_000);
      const verifier = (JSON.parse(sealedWith(`oauth-flow:${flow!.id}`)!) as { verifier: string })
        .verifier;
      expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(flow!.verifierCiphertext.toString('utf8')).not.toContain(verifier);
      expect(JSON.stringify(flow!.context)).not.toContain(verifier);

      const approved = fake.approve(url.href);
      const done = await oauth.complete(admin, approved);
      expect(done).toEqual({
        ok: true,
        value: { slug: dto.slug, owned: false, outcome: 'authorized' },
      });

      const row = await oauthRow(dto.id);
      expect(row).toMatchObject({
        status: 'authorized',
        authorizedBy: admin.userId,
        lastError: null,
        metadata: {
          issuer: fake.issuer,
          clientSource: 'registered',
          tokenEndpoint: `${fake.issuer}/token`,
          redirectUri: REDIRECT_URI,
          resource: fake.mcpUrl,
          // The endpoint the authorization was completed for.
          baseUrl: fake.mcpUrl,
        },
      });
      expect(row!.accessExpiresAt!.getTime()).toBe(clock + 3600_000);
      const sealed = JSON.parse(sealedWith(`instance-oauth:${dto.id}`)!) as Record<string, string>;
      expect(fake.isAccessToken(sealed.accessToken!)).toBe(true);
      expect(sealed.refreshToken).toMatch(/^rt-/);
      expect(row!.secretsCiphertext!.toString('utf8')).not.toContain(sealed.accessToken);

      // The instance itself is untouched: tokens are not instance secrets.
      const instance = await instanceRow(dto.id);
      expect(instance.revision).toBe(dto.revision);

      const [event] = (await eventsFor(dto.id)).filter((e) => e.action.includes('oauth'));
      expect(event).toMatchObject({ action: 'instance.oauth_authorize', targetType: 'instance' });
      expect(JSON.stringify(event!.diff)).not.toContain(sealed.accessToken);
      expect(JSON.stringify(event!.diff)).not.toContain(sealed.refreshToken);
      expect(event!.diff).toMatchObject({
        after: { issuer: fake.issuer, clientSource: 'registered' },
      });

      const status = await oauth.getStatus(admin, dto.id);
      expect(status).toEqual({
        ok: true,
        value: expect.objectContaining({
          status: 'authorized',
          issuer: fake.issuer,
          clientSource: 'registered',
          authorizedBy: { id: admin.userId, username: admin.username },
          hasRefreshToken: true,
          lastError: null,
        }),
      });
      expect(JSON.stringify(status)).not.toContain(sealed.accessToken);

      // Tokens are handed to the upstream as they are.
      expect(await oauth.tokenSource(dto.id).accessToken()).toBe(sealed.accessToken);
    });

    it('reuses the registered client for a later authorization', async () => {
      const dto = await adminInstance();
      await authorize(admin, dto.id);
      await authorize(admin, dto.id);
      expect(fake.registrations).toHaveLength(1);
    });

    it('uses a configured confidential client with the secret from the instance secrets', async () => {
      await startFake({
        clients: [
          { clientId: 'gw-client', clientSecret: 'cs-123456', authMethod: 'client_secret_basic' },
        ],
        registration: false,
      });
      const dto = await adminInstance(
        { oauthClientId: 'gw-client', oauthScopes: 'mcp:read' },
        {
          oauthClientSecret: 'cs-123456',
        },
      );
      const url = new URL(await begin(admin, dto.id));
      expect(url.searchParams.get('scope')).toBe('mcp:read');
      const done = await oauth.complete(admin, fake.approve(url.href));
      expect(done.ok && done.value.outcome).toBe('authorized');
      const row = await oauthRow(dto.id);
      expect(row!.metadata).toMatchObject({
        clientId: 'gw-client',
        clientSource: 'configured',
        scope: 'mcp:read',
      });
      expect(row!.metadata.redirectUri).toBeUndefined();
      // The configured secret stays in the instance secrets only.
      expect(sealedWith(`instance-oauth:${dto.id}`)).not.toContain('cs-123456');
      const flow = (await flowsOf(dto.id))[0]!;
      expect(sealedWith(`oauth-flow:${flow.id}`)).not.toContain('cs-123456');
    });

    describe('a configured client pins the authorization server', () => {
      const client = {
        clientId: 'gw-client',
        clientSecret: 'cs-123456',
        authMethod: 'client_secret_basic',
      } as const;
      let rogue: FakeOAuthServer;

      async function pinned() {
        const certificates = createTestCertificates({ hosts: ['127.0.0.1', 'localhost'] });
        await startFake({ certificates, clients: [client], registration: false });
        rogue = await startFakeOAuthServer({ certificates, clients: [client] });
        const dto = await adminInstance(
          { oauthClientId: 'gw-client' },
          { oauthClientSecret: 'cs-123456' },
        );
        await authorize(admin, dto.id);
        return dto;
      }
      afterEach(async () => {
        await rogue?.stop();
      });

      it('refuses a new authorization when the server now names another authorization server', async () => {
        const dto = await pinned();
        const before = await oauthRow(dto.id);
        const flowsBefore = (await flowsOf(dto.id)).length;
        fake.options.resourceOverrides = { authorization_servers: [rogue.issuer] };
        const refused = await oauth.begin(admin, dto.id, { reauthenticated: true });
        expect(refused).toEqual({
          ok: false,
          error: {
            code: ErrorCode.Conflict,
            message: expect.stringMatching(/different authorization server.*disconnect/is),
          },
        });
        // Nothing was started, nothing was sent to the new server, the authorization is as it was.
        expect(await flowsOf(dto.id)).toHaveLength(flowsBefore);
        expect(rogue.requests.filter((r) => r.path.includes('token'))).toHaveLength(0);
        const after = await oauthRow(dto.id);
        expect(after).toMatchObject({ status: 'authorized', version: before!.version });
        expect(after!.metadata.issuer).toBe(fake.issuer);
      });

      it('refuses it also while the authorization needs renewing', async () => {
        const dto = await pinned();
        await t.db
          .update(instanceOauth)
          .set({ status: 'reauthorization_required' })
          .where(eq(instanceOauth.instanceId, dto.id as InstanceId));
        fake.options.resourceOverrides = { authorization_servers: [rogue.issuer] };
        const refused = await oauth.begin(admin, dto.id, { reauthenticated: true });
        expect(!refused.ok && refused.error.code).toBe(ErrorCode.Conflict);
      });

      it('accepts the new authorization server once the authorization has been disconnected', async () => {
        const dto = await pinned();
        fake.options.resourceOverrides = { authorization_servers: [rogue.issuer] };
        expect((await oauth.begin(admin, dto.id, { reauthenticated: true })).ok).toBe(false);
        await oauth.disconnect(admin, dto.id);
        const url = new URL(await begin(admin, dto.id));
        expect(url.origin).toBe(new URL(rogue.issuer).origin);
        const done = await oauth.complete(admin, rogue.approve(url.href));
        expect(done.ok && done.value.outcome).toBe('authorized');
        expect((await oauthRow(dto.id))!.metadata.issuer).toBe(rogue.issuer);
      });

      it('lets the same authorization server authorize again, and does not pin a registered client', async () => {
        const dto = await pinned();
        await authorize(admin, dto.id);
        expect((await oauthRow(dto.id))!.metadata.issuer).toBe(fake.issuer);

        // A dynamically registered client has no administrator-entered secret to lose.
        const certificates = createTestCertificates({ hosts: ['127.0.0.1', 'localhost'] });
        await startFake({ certificates });
        const registered = await adminInstance();
        await authorize(admin, registered.id);
        const other = await startFakeOAuthServer({ certificates });
        try {
          fake.options.resourceOverrides = { authorization_servers: [other.issuer] };
          const result = await oauth.begin(admin, registered.id, { reauthenticated: true });
          expect(result.ok).toBe(true);
          expect(other.registrations).toHaveLength(1);
        } finally {
          await other.stop();
        }
      });
    });

    it('asks for a client id when the server offers no registration', async () => {
      await startFake({ registration: false });
      const dto = await adminInstance();
      const result = await oauth.begin(admin, dto.id, { reauthenticated: true });
      expect(result.ok).toBe(false);
      expect(!result.ok && result.error).toMatchObject({
        code: ErrorCode.ValidationFailed,
        fieldErrors: { 'config.oauthClientId': [expect.any(String)] },
      });
      expect(await flowsOf(dto.id)).toHaveLength(0);
    });

    it('needs re-authentication to begin', async () => {
      const dto = await adminInstance();
      const result = await oauth.begin(admin, dto.id, { reauthenticated: false });
      expect(!result.ok && result.error.code).toBe(ErrorCode.ReauthRequired);
      expect(fake.requests).toHaveLength(0);
    });

    it('refuses an instance that does not use OAuth', async () => {
      const result = await adminSvc.createInstance(admin, {
        connectorType: 'remote-mcp',
        slug: `token-${++seq}`,
        displayName: 'Token',
        config: { baseUrl: fake.mcpUrl, auth: 'token' },
        secrets: { token: 'tok-123' },
        reauthenticated: true,
      });
      if (!result.ok) throw new Error('create failed');
      for (const call of [
        oauth.getStatus(admin, result.value.id),
        oauth.begin(admin, result.value.id, { reauthenticated: true }),
      ]) {
        const r = await call;
        expect(!r.ok && r.error.code).toBe(ErrorCode.ValidationFailed);
      }
    });

    it('refuses to finish a request of another user without consuming it', async () => {
      const dto = await adminInstance();
      const approved = fake.approve(await begin(admin, dto.id));
      const stolen = await oauth.complete(admin2, approved);
      expect(stolen).toEqual({
        ok: false,
        error: { code: ErrorCode.NotFound, message: expect.any(String) },
      });
      expect(await oauthRow(dto.id)).toBeUndefined();
      // The rightful user can still finish it.
      const done = await oauth.complete(admin, approved);
      expect(done.ok && done.value.outcome).toBe('authorized');
    });

    it('refuses a replayed state, also when replayed concurrently', async () => {
      const dto = await adminInstance();
      const approved = fake.approve(await begin(admin, dto.id));
      const [a, b] = await Promise.all([
        oauth.complete(admin, approved),
        oauth.complete(admin, approved),
      ]);
      const outcomes = [a, b].map((r) => (r.ok ? r.value.outcome : r.error.code)).sort();
      expect(outcomes).toEqual(['authorized', 'failed']);
      const again = await oauth.complete(admin, approved);
      expect(again.ok && again.value.outcome).toBe('failed');
      // One code exchange only.
      expect(fake.count(fake.tokenPath)).toBe(1);
    });

    it('refuses an expired request', async () => {
      const dto = await adminInstance();
      const approved = fake.approve(await begin(admin, dto.id));
      clock += 10 * 60_000 + 1;
      const done = await oauth.complete(admin, approved);
      expect(done.ok && done.value).toMatchObject({ outcome: 'failed', slug: dto.slug });
      expect(fake.count(fake.tokenPath)).toBe(0);
    });

    it('refuses to finish after the instance changed', async () => {
      const dto = await adminInstance();
      const approved = fake.approve(await begin(admin, dto.id));
      const changed = await adminSvc.updateInstance(admin, dto.id, {
        config: oauthConfig({ oauthScopes: 'mcp:write' }),
        reauthenticated: true,
      });
      expect(changed.ok).toBe(true);
      const done = await oauth.complete(admin, approved);
      expect(done.ok && done.value.outcome).toBe('failed');
      expect(fake.count(fake.tokenPath)).toBe(0);
      expect(await oauthRow(dto.id)).toBeUndefined();
    });

    it('reports a denied authorization and stores nothing', async () => {
      const dto = await adminInstance();
      const approved = fake.approve(await begin(admin, dto.id));
      const done = await oauth.complete(admin, {
        state: approved.state,
        error: 'access_denied',
      });
      expect(done).toEqual({
        ok: true,
        value: { slug: dto.slug, owned: false, outcome: 'denied' },
      });
      expect(await oauthRow(dto.id)).toBeUndefined();
    });

    it('checks the iss parameter (RFC 9207)', async () => {
      await startFake({ issParameter: true });
      const dto = await adminInstance();
      const wrong = fake.approve(await begin(admin, dto.id));
      const r1 = await oauth.complete(admin, { ...wrong, iss: 'https://evil.example.test' });
      expect(r1.ok && r1.value.outcome).toBe('failed');
      const missing = fake.approve(await begin(admin, dto.id));
      const r2 = await oauth.complete(admin, { code: missing.code, state: missing.state });
      expect(r2.ok && r2.value.outcome).toBe('failed');
      expect(fake.count(fake.tokenPath)).toBe(0);
      const right = fake.approve(await begin(admin, dto.id));
      const r3 = await oauth.complete(admin, right);
      expect(r3.ok && r3.value.outcome).toBe('authorized');
    });

    it('answers unknown states with the generic failure', async () => {
      for (const state of [undefined, '', 'x'.repeat(600), 'unknown-state']) {
        const result = await oauth.complete(admin, { state, code: 'c' });
        expect(!result.ok && result.error.code).toBe(ErrorCode.NotFound);
      }
    });

    it('applies the target-address policy to user-owned instances and counts begin', async () => {
      Object.assign(settings, { allowPrivateTargets: true });
      const dto = await ownInstance(alice);
      Object.assign(settings, { allowPrivateTargets: false });
      const result = await oauth.begin(alice, dto.id, { reauthenticated: true });
      expect(!result.ok && result.error.code).toBe(ErrorCode.UpstreamError);
      expect(fake.requests).toHaveLength(0);
      expect(rateHits).toContain(`connection_test:${alice.userId}`);

      rateAllowed = false;
      const limited = await oauth.begin(alice, dto.id, { reauthenticated: true });
      expect(!limited.ok && limited.error.code).toBe(ErrorCode.RateLimited);
    });

    it('authorizes a user-owned instance for its owner, audited as user_instance', async () => {
      const dto = await ownInstance(alice);
      const done = await authorize(alice, dto.slug);
      expect(done).toEqual({ slug: dto.slug, owned: true, outcome: 'authorized' });
      const events = (await eventsFor(dto.id)).filter((e) => e.action.includes('oauth'));
      expect(events.map((e) => [e.action, e.targetType])).toEqual([
        ['user_instance.oauth_authorize', 'user_instance'],
      ]);
    });
  });

  describe('access control', () => {
    it('lets only an administrator manage an admin-managed instance', async () => {
      const dto = await adminInstance();
      for (const actor of [alice, bob]) {
        for (const call of [
          oauth.getStatus(actor, dto.id),
          oauth.begin(actor, dto.id, { reauthenticated: true }),
          oauth.disconnect(actor, dto.id),
          oauth.getStatus(actor, dto.slug),
        ]) {
          const result = await call;
          expect(!result.ok && result.error.code).toBe(ErrorCode.NotFound);
        }
      }
      expect((await oauth.getStatus(admin2, dto.id)).ok).toBe(true);
    });

    it('lets only the owner manage a user-owned instance, administrators included', async () => {
      const dto = await ownInstance(alice);
      for (const actor of [admin, bob]) {
        for (const call of [
          oauth.getStatus(actor, dto.id),
          oauth.getStatus(actor, dto.slug),
          oauth.begin(actor, dto.id, { reauthenticated: true }),
          oauth.disconnect(actor, dto.id),
        ]) {
          const result = await call;
          expect(!result.ok && result.error.code).toBe(ErrorCode.NotFound);
        }
      }
      expect(fake.requests).toHaveLength(0);
      // A request the owner started cannot be finished by an administrator either.
      const approved = fake.approve(await begin(alice, dto.id));
      const r = await oauth.complete(admin, approved);
      expect(!r.ok && r.error.code).toBe(ErrorCode.NotFound);
    });
  });

  describe('token source', () => {
    async function authorized(options: FakeOAuthOptions = {}) {
      if (Object.keys(options).length > 0) await startFake(options);
      const dto = await adminInstance();
      await authorize(admin, dto.id);
      const tokens = () =>
        JSON.parse(sealedWith(`instance-oauth:${dto.id}`)!) as Record<string, string>;
      return { dto, source: oauth.tokenSource(dto.id), tokens };
    }

    it('says not_authorized before the first authorization', async () => {
      const dto = await adminInstance();
      const error = await thrown(oauth.tokenSource(dto.id).accessToken());
      expect(isUpstreamAuthorizationRequired(error) && error.state).toBe('not_authorized');
    });

    it('refreshes an expiring token, persists the rotation and leaves the instance alone', async () => {
      const { dto, source, tokens } = await authorized();
      const first = tokens();
      const before = await instanceRow(dto.id);
      const row = await oauthRow(dto.id);
      clock += 3600_000 - 30_000;
      const renewed = await source.accessToken();
      expect(renewed).not.toBe(first.accessToken);
      expect(fake.isAccessToken(renewed)).toBe(true);
      expect(fake.refreshCount).toBe(1);
      expect(tokens().refreshToken).not.toBe(first.refreshToken);
      const after = await oauthRow(dto.id);
      expect(after!.version).toBe(row!.version + 1);
      expect(after!.lastRefreshAt!.getTime()).toBe(clock);
      const instance = await instanceRow(dto.id);
      expect(instance.revision).toBe(before.revision);
      expect(instance.secretsRotatedAt).toEqual(before.secretsRotatedAt);
      // The renewed token is served from now on without another refresh.
      expect(await source.accessToken()).toBe(renewed);
      expect(fake.refreshCount).toBe(1);
    });

    it('refreshes when the upstream rejected the current token, once for parallel callers', async () => {
      const { source, tokens } = await authorized();
      const rejected = tokens().accessToken!;
      fake.behaviour.tokenDelayMs = 150;
      const results = await Promise.all(
        Array.from({ length: 6 }, () => source.accessToken({ rejected })),
      );
      expect(new Set(results).size).toBe(1);
      expect(results[0]).not.toBe(rejected);
      expect(fake.refreshCount).toBe(1);
      // A late caller with the old rejected token gets the new one, no second refresh.
      expect(await source.accessToken({ rejected })).toBe(results[0]);
      expect(fake.refreshCount).toBe(1);
    });

    it('keeps the refresh token when the server does not rotate it', async () => {
      const { source, tokens } = await authorized({ rotateRefreshTokens: false });
      const first = tokens();
      await source.accessToken({ rejected: first.accessToken });
      expect(tokens().refreshToken).toBe(first.refreshToken);
    });

    it('treats a token without expiry as valid until the upstream rejects it', async () => {
      const { dto, source, tokens } = await authorized({ expiresIn: null });
      expect((await oauthRow(dto.id))!.accessExpiresAt).toBeNull();
      clock += 365 * 24 * 3600_000;
      expect(await source.accessToken()).toBe(tokens().accessToken);
      expect(fake.refreshCount).toBe(0);
    });

    it('requires a new authorization when the refresh token is refused', async () => {
      const { dto, source, tokens } = await authorized();
      fake.revokeRefreshTokens();
      const error = await thrown(source.accessToken({ rejected: tokens().accessToken }));
      expect(isUpstreamAuthorizationRequired(error) && error.state).toBe(
        'reauthorization_required',
      );
      const row = await oauthRow(dto.id);
      expect(row!.status).toBe('reauthorization_required');
      expect(row!.lastError).toContain('invalid_grant');
      // The tokens are gone; the registered client stays for the next authorization.
      expect(row!.secretsCiphertext).toBeNull();
      expect(row!.metadata.clientSource).toBe('registered');
      const again = await thrown(source.accessToken());
      expect(isUpstreamAuthorizationRequired(again) && again.state).toBe(
        'reauthorization_required',
      );
      const status = await oauth.getStatus(admin, dto.id);
      expect(status.ok && status.value).toMatchObject({
        status: 'reauthorization_required',
        hasRefreshToken: false,
        accessExpiresAt: null,
      });

      await authorize(admin, dto.id);
      expect(fake.registrations).toHaveLength(1);
      expect((await oauthRow(dto.id))!.status).toBe('authorized');
    });

    it('requires a new authorization when there is no refresh token', async () => {
      const { dto, source, tokens } = await authorized({ refreshTokens: false });
      const error = await thrown(source.accessToken({ rejected: tokens().accessToken }));
      expect(isUpstreamAuthorizationRequired(error) && error.state).toBe(
        'reauthorization_required',
      );
      expect((await oauthRow(dto.id))!.status).toBe('reauthorization_required');
    });

    it('keeps the authorization through a temporary outage of the authorization server', async () => {
      const { dto, source, tokens } = await authorized();
      const first = tokens();
      const version = (await oauthRow(dto.id))!.version;
      fake.behaviour.refreshFailure = { status: 503 };
      const error = await thrown(source.accessToken({ rejected: first.accessToken }));
      expect(isUpstreamError(error)).toBe(true);
      const row = await oauthRow(dto.id);
      expect(row!.status).toBe('authorized');
      expect(row!.version).toBe(version);
      expect(row!.lastError).toContain('503');
      // Still valid and not rejected: an expiring token is used for its last seconds.
      clock += 3600_000 - 30_000;
      expect(await source.accessToken()).toBe(first.accessToken);
      fake.behaviour.refreshFailure = null;
      expect(await source.accessToken({ rejected: first.accessToken })).not.toBe(first.accessToken);
    });

    it('is handed to connection tests of stored instances, bound to the base URL they test', async () => {
      const { dto } = await authorized();
      remote.runtimes.length = 0;
      probeBindings.length = 0;
      const probe = await adminSvc.probeExisting(admin, dto.id);
      expect(probe.ok && probe.value.ok).toBe(true);
      expect(remote.runtimes[0]?.accessTokens).toBeDefined();
      expect(probeBindings).toEqual([{ baseUrl: fake.mcpUrl }]);
    });

    describe('bound to the endpoint the authorization was issued for', () => {
      let other: FakeOAuthServer;
      afterEach(async () => {
        await other?.stop();
      });

      /** A and B share a CA; the instance is authorized at A, then moved to B and authorized there. */
      async function movedToAnotherServer() {
        const certificates = createTestCertificates({ hosts: ['127.0.0.1', 'localhost'] });
        await startFake({ certificates });
        other = await startFakeOAuthServer({ certificates });
        const dto = await adminInstance();
        await authorize(admin, dto.id);
        const oldRevision = oauth.tokenSource(dto.id, { baseUrl: fake.mcpUrl });
        const tokenForA = await oldRevision.accessToken();

        const moved = await adminSvc.updateInstance(admin, dto.id, {
          config: oauthConfig({ baseUrl: other.mcpUrl }),
          secrets: {},
          reauthenticated: true,
        });
        expect(moved.ok).toBe(true);
        const done = await oauth.complete(admin, other.approve(await begin(admin, dto.id)));
        expect(done.ok && done.value.outcome).toBe('authorized');
        return { dto, oldRevision, tokenForA };
      }

      it('hands the new server’s token to a client for the new URL, and nothing to one for the old URL', async () => {
        const { dto, oldRevision, tokenForA } = await movedToAnotherServer();
        const row = await oauthRow(dto.id);
        expect(row!.metadata.baseUrl).toBe(other.mcpUrl);

        const current = await oauth.tokenSource(dto.id, { baseUrl: other.mcpUrl }).accessToken();
        expect(other.isAccessToken(current)).toBe(true);
        expect(current).not.toBe(tokenForA);

        // The client of the old revision (bound to A) gets nothing: not at the first call, not as
        // the retry after a late 401.
        for (const options of [undefined, { rejected: tokenForA }, { rejected: current }]) {
          const error = await thrown(oldRevision.accessToken(options));
          expect(isUpstreamAuthorizationRequired(error) && error.state).toBe('not_authorized');
        }
        const text = JSON.stringify(await thrown(oldRevision.accessToken({ rejected: current })));
        expect(text).not.toContain(current);
      });

      it('never refreshes for a source bound to the wrong endpoint', async () => {
        const { dto, oldRevision } = await movedToAnotherServer();
        const tokensBefore = sealedWith(`instance-oauth:${dto.id}`);
        const rowBefore = await oauthRow(dto.id);
        clock += 3600_000 + 1;
        const error = await thrown(oldRevision.accessToken());
        expect(isUpstreamAuthorizationRequired(error) && error.state).toBe('not_authorized');
        expect(other.refreshCount).toBe(0);
        expect(fake.refreshCount).toBe(0);
        const rowAfter = await oauthRow(dto.id);
        expect(rowAfter).toMatchObject({ status: 'authorized', version: rowBefore!.version });
        expect(sealedWith(`instance-oauth:${dto.id}`)).toBe(tokensBefore);
        // The right client still refreshes.
        const renewed = await oauth.tokenSource(dto.id, { baseUrl: other.mcpUrl }).accessToken();
        expect(other.isAccessToken(renewed)).toBe(true);
        expect(other.refreshCount).toBe(1);
      });

      it('does not let a client for the old URL join a refresh of the new one', async () => {
        const { dto, oldRevision } = await movedToAnotherServer();
        clock += 3600_000 + 1;
        other.behaviour.tokenDelayMs = 150;
        const right = oauth.tokenSource(dto.id, { baseUrl: other.mcpUrl }).accessToken();
        await new Promise((resolve) => setTimeout(resolve, 30));
        const wrong = thrown(oldRevision.accessToken());
        const [token, error] = await Promise.all([right, wrong]);
        expect(other.isAccessToken(token)).toBe(true);
        expect(isUpstreamAuthorizationRequired(error)).toBe(true);
        expect(other.refreshCount).toBe(1);
      });

      it('does not check an authorization stored before the base URL was recorded, or a source without a binding', async () => {
        const dto = await adminInstance();
        await authorize(admin, dto.id);
        const row = await oauthRow(dto.id);
        const { baseUrl: _recorded, ...legacy } = row!.metadata;
        await t.db
          .update(instanceOauth)
          .set({ metadata: legacy })
          .where(eq(instanceOauth.instanceId, dto.id as InstanceId));
        const token = await oauth
          .tokenSource(dto.id, { baseUrl: 'https://anything.example/mcp' })
          .accessToken();
        expect(fake.isAccessToken(token)).toBe(true);
        expect(await oauth.tokenSource(dto.id).accessToken()).toBe(token);
        // A source without a binding is not checked against a recorded URL either.
        await authorize(admin, dto.id);
        expect(fake.isAccessToken(await oauth.tokenSource(dto.id).accessToken())).toBe(true);
      });
    });
  });

  describe('disconnect', () => {
    it('removes the authorization at once, revokes it upstream and is audited', async () => {
      const dto = await adminInstance();
      await authorize(admin, dto.id);
      const refreshToken = (
        JSON.parse(sealedWith(`instance-oauth:${dto.id}`)!) as Record<string, string>
      ).refreshToken;
      const pending = await begin(admin, dto.id);
      expect(pending).toBeTruthy();
      expect(await oauth.disconnect(admin, dto.id)).toEqual({
        ok: true,
        value: { disconnected: true },
      });
      expect(await oauthRow(dto.id)).toBeUndefined();
      expect(await flowsOf(dto.id)).toHaveLength(0);
      expect(fake.revoked).toEqual([refreshToken]);
      const error = await thrown(oauth.tokenSource(dto.id).accessToken());
      expect(isUpstreamAuthorizationRequired(error) && error.state).toBe('not_authorized');
      const actions = (await eventsFor(dto.id)).map((e) => e.action);
      expect(actions).toContain('instance.oauth_disconnect');
      expect(await oauth.disconnect(admin, dto.id)).toEqual({
        ok: true,
        value: { disconnected: false },
      });
    });
  });

  describe('instance hooks', () => {
    async function authorizedWithPendingFlow(dto: { id: string }) {
      await authorize(admin, dto.id);
      await begin(admin, dto.id);
      expect(await oauthRow(dto.id)).toBeDefined();
      expect((await flowsOf(dto.id)).length).toBeGreaterThan(0);
    }
    async function expectWiped(id: string) {
      expect(await oauthRow(id)).toBeUndefined();
      expect(await flowsOf(id)).toHaveLength(0);
    }

    it('wipes the authorization when the base URL changes', async () => {
      const dto = await adminInstance();
      await authorizedWithPendingFlow(dto);
      const r = await adminSvc.updateInstance(admin, dto.id, {
        config: oauthConfig({ baseUrl: `${fake.origin}/other` }),
        secrets: {},
        reauthenticated: true,
      });
      expect(r.ok).toBe(true);
      await expectWiped(dto.id);
    });

    it('wipes the authorization when the auth mode or the client id changes', async () => {
      const a = await adminInstance();
      await authorizedWithPendingFlow(a);
      const toToken = await adminSvc.updateInstance(admin, a.id, {
        config: { baseUrl: fake.mcpUrl, auth: 'token' },
        secrets: { token: 'tok-123' },
        reauthenticated: true,
      });
      expect(toToken.ok).toBe(true);
      await expectWiped(a.id);

      const b = await adminInstance();
      await authorizedWithPendingFlow(b);
      const client = await adminSvc.updateInstance(admin, b.id, {
        config: oauthConfig({ oauthClientId: 'other-client' }),
        reauthenticated: true,
      });
      expect(client.ok).toBe(true);
      await expectWiped(b.id);
    });

    it('wipes the authorization when the secret is rotated, without a connection test', async () => {
      const dto = await adminInstance();
      await authorizedWithPendingFlow(dto);
      remote.runtimes.length = 0;
      const r = await adminSvc.rotateSecrets(admin, dto.id, {
        secrets: { oauthClientSecret: 'new-secret' },
        reauthenticated: true,
      });
      expect(r.ok).toBe(true);
      expect(remote.runtimes).toHaveLength(0);
      await expectWiped(dto.id);
    });

    it('wipes the authorization on soft delete and with the owner account', async () => {
      const dto = await adminInstance();
      await authorizedWithPendingFlow(dto);
      expect((await adminSvc.softDelete(admin, dto.id)).ok).toBe(true);
      await expectWiped(dto.id);

      const own = await ownInstance(alice);
      await authorize(alice, own.id);
      await begin(alice, own.id);
      const users = createUserService({
        db: t.db,
        audit,
        hasher: new FakeHasher(),
        sessions: new FakeSessionRevoker(),
      });
      expect((await users.deleteUser(admin, alice.userId, true)).ok).toBe(true);
      await expectWiped(own.id);
    });

    it('keeps the authorization for unrelated changes, and nulls a deleted authorizer', async () => {
      const dto = await adminInstance();
      await authorize(admin2, dto.id);
      const renamed = await adminSvc.updateInstance(admin, dto.id, {
        displayName: 'Renamed',
        reauthenticated: false,
      });
      expect(renamed.ok).toBe(true);
      const scopes = await adminSvc.updateInstance(admin, dto.id, {
        config: oauthConfig({ oauthScopes: 'mcp:read' }),
        reauthenticated: false,
      });
      expect(scopes.ok).toBe(true);
      const tls = await adminSvc.setTls(admin, dto.id, {
        mode: 'custom_ca',
        caPem: fake.caPem,
        reauthenticated: false,
      });
      expect(tls.ok).toBe(true);
      expect((await oauthRow(dto.id))!.status).toBe('authorized');

      const users = createUserService({
        db: t.db,
        audit,
        hasher: new FakeHasher(),
        sessions: new FakeSessionRevoker(),
      });
      expect((await users.deleteUser(admin, admin2.userId, true)).ok).toBe(true);
      const row = await oauthRow(dto.id);
      expect(row!.status).toBe('authorized');
      expect(row!.authorizedBy).toBeNull();
    });

    it("applies the connector's cross-field rules on create, update and rotation", async () => {
      const created = await adminSvc.createInstance(admin, {
        connectorType: 'remote-mcp',
        slug: `bad-${++seq}`,
        displayName: 'Bad',
        config: { baseUrl: fake.mcpUrl, auth: 'token' },
        secrets: {},
        reauthenticated: true,
      });
      expect(!created.ok && created.error.fieldErrors).toEqual({
        'secrets.token': ['Enter the token'],
      });
      const probed = await adminSvc.probeInstance(admin, {
        connectorType: 'remote-mcp',
        config: { baseUrl: fake.mcpUrl, auth: 'token' },
        secrets: {},
      });
      expect(!probed.ok && probed.error.code).toBe(ErrorCode.ValidationFailed);

      const dto = await adminInstance();
      const toToken = await adminSvc.updateInstance(admin, dto.id, {
        config: { baseUrl: fake.mcpUrl, auth: 'token' },
        reauthenticated: true,
      });
      expect(!toToken.ok && toToken.error.fieldErrors).toEqual({
        'secrets.token': ['Enter the token'],
      });
      const secretsWithoutReauth = await adminSvc.updateInstance(admin, dto.id, {
        config: { baseUrl: fake.mcpUrl, auth: 'token' },
        secrets: { token: 'tok-123' },
        reauthenticated: false,
      });
      expect(!secretsWithoutReauth.ok && secretsWithoutReauth.error.code).toBe(
        ErrorCode.ReauthRequired,
      );

      const tokenInstance = await adminSvc.createInstance(admin, {
        connectorType: 'remote-mcp',
        slug: `tok-${++seq}`,
        displayName: 'Tok',
        config: { baseUrl: fake.mcpUrl, auth: 'token' },
        secrets: { token: 'tok-123' },
        reauthenticated: true,
      });
      if (!tokenInstance.ok) throw new Error('create failed');
      const rotated = await adminSvc.rotateSecrets(admin, tokenInstance.value.id, {
        secrets: {},
        reauthenticated: true,
      });
      expect(!rotated.ok && rotated.error.fieldErrors).toEqual({
        'secrets.token': ['Enter the token'],
      });
    });
  });

  it('purges expired and consumed authorization requests', async () => {
    const dto = await adminInstance();
    const approved = fake.approve(await begin(admin, dto.id));
    await oauth.complete(admin, approved);
    await begin(admin, dto.id);
    await begin(admin, dto.id);
    expect(await flowsOf(dto.id)).toHaveLength(3);
    // (Other tests share the database, so the counts are checked per instance.)
    expect(await oauth.purgeExpiredFlows()).toBeGreaterThanOrEqual(1);
    expect(await flowsOf(dto.id)).toHaveLength(2);
    clock += 10 * 60_000;
    expect(await oauth.purgeExpiredFlows()).toBeGreaterThanOrEqual(2);
    expect(await flowsOf(dto.id)).toHaveLength(0);
  });

  it('never lets one instance read the sealed tokens of another (AAD binding)', async () => {
    const a = await adminInstance();
    const b = await adminInstance();
    await authorize(admin, a.id);
    const rowA = await oauthRow(a.id);
    await authorize(admin, b.id);
    // Put A's ciphertext into B's row: B's token source must refuse it.
    await (t.db as Database)
      .update(instanceOauth)
      .set({ secretsCiphertext: rowA!.secretsCiphertext, secretsKeyId: rowA!.secretsKeyId })
      .where(eq(instanceOauth.instanceId, b.id as InstanceId));
    const error = await thrown(oauth.tokenSource(b.id as InstanceId).accessToken());
    expect(isUpstreamAuthorizationRequired(error)).toBe(true);
  });
});
