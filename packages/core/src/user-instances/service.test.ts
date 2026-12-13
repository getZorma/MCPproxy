import type { HostResolver } from '@zorma/connector-sdk';
import {
  auditAdminEvents,
  auditToolCalls,
  gatewayMeta,
  grants,
  instanceToolOverrides,
  instances,
  users,
} from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { ErrorCode, newId, type GrantId, type InstanceId, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { systemActor, type Actor } from '../actor.ts';
import { DbAuditSink } from '../audit-log/db-audit-sink.ts';
import { AuditLogQueries } from '../audit-log/queries.ts';
import type { ToolCallEvent } from '../audit.ts';
import { syncConnectorCatalogue } from '../connectors/catalogue.ts';
import { createConnectorRegistry } from '../connectors/registry.ts';
import { createGrantService } from '../grants/service.ts';
import {
  TARGET_NOT_ALLOWED_MESSAGE,
  instanceSecretAad,
  type UserInstanceSettings,
} from '../instances/internal.ts';
import { createInstanceService, type InstanceService } from '../instances/service.ts';
import {
  FakeHasher,
  FakeSecretBox,
  FakeSessionRevoker,
  actorFor,
  addMember,
  createFakeConnector,
  seedGroup,
  seedUser,
} from '../testing.ts';
import { createUserService } from '../users/service.ts';
import { createUserInstanceService } from './service.ts';
import { USER_INSTANCE_TARGET_TYPE, type UserInstanceService } from './types.ts';

const TOKEN = 'tok-0123456789';
const TOKEN_2 = 'tok-rotated-9876';
const PUBLIC_URL = 'https://pve.public.test:8006';
const OTHER_PUBLIC_URL = 'https://other.public.test:8006';

/** Names the tests use; everything else does not resolve. */
const DNS: Record<string, string[]> = {
  'pve.public.test': ['93.184.216.34'],
  'other.public.test': ['2606:4700::1111'],
  'internal.test': ['10.0.0.5'],
  'loopback.test': ['127.0.0.1'],
  'metadata.test': ['169.254.169.254'],
  'mixed.test': ['93.184.216.34', '192.168.1.10'],
  'rebind.test': ['93.184.216.34'],
};

describe.skipIf(!hasTestDatabase())('user-owned instances (MySQL)', () => {
  let t: TestDatabase;
  const fake = createFakeConnector();
  const secretBox = new FakeSecretBox();
  let audit: DbAuditSink;
  let auditLog: AuditLogQueries;
  let svc: UserInstanceService;
  let adminSvc: InstanceService;
  let grantSvc: ReturnType<typeof createGrantService>;

  const settings: UserInstanceSettings = {
    enabled: true,
    maxPerUser: 10,
    allowPrivateTargets: false,
  };
  const dns: Record<string, string[]> = { ...DNS };
  const resolveHost: HostResolver = async (hostname) => {
    const addresses = dns[hostname];
    if (!addresses) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };

  let alice: Actor & { kind: 'user' };
  let bob: Actor & { kind: 'user' };
  let admin: Actor & { kind: 'user' };
  let seq = 0;

  async function person(name: string, role: 'admin' | 'user' = 'user') {
    const user = await seedUser(t.db, { username: `${name}-${++seq}`, role });
    return actorFor(user) as Actor & { kind: 'user' };
  }

  beforeAll(async () => {
    t = await createTestDatabase();
    await syncConnectorCatalogue(t.db, [fake.connector]);
    audit = new DbAuditSink(t.db);
    auditLog = new AuditLogQueries(t.db);
    const deps = {
      db: t.db,
      secretBox,
      audit,
      connectors: createConnectorRegistry([fake.connector]),
      probeTimeoutMs: 100,
      userInstanceSettings: async () => ({ ...settings }),
      resolveHost,
    };
    svc = createUserInstanceService(deps);
    adminSvc = createInstanceService(deps);
    grantSvc = createGrantService({ db: t.db, audit });
  });
  afterAll(async () => {
    await t?.drop();
  });
  beforeEach(async () => {
    Object.assign(settings, { enabled: true, maxPerUser: 10, allowPrivateTargets: false });
    for (const key of Object.keys(dns)) delete dns[key];
    Object.assign(dns, DNS);
    fake.state.behaviour = 'ok';
    fake.state.created.length = 0;
    alice = await person('alice');
    bob = await person('bob');
    admin = await person('root', 'admin');
  });

  const input = (overrides: Record<string, unknown> = {}) => ({
    connectorType: 'fake',
    displayName: 'Home lab',
    config: { baseUrl: PUBLIC_URL },
    secrets: { token: TOKEN },
    reauthenticated: false,
    ...overrides,
  });

  async function create(actor: Actor = alice, overrides: Record<string, unknown> = {}) {
    const result = await svc.create(actor, input(overrides));
    if (!result.ok) throw new Error(`create failed: ${JSON.stringify(result.error)}`);
    return result.value;
  }

  async function adminInstance(slug: string) {
    const result = await adminSvc.createInstance(admin, {
      ...input(),
      slug,
      config: { baseUrl: 'https://10.0.0.9:8006' },
    });
    if (!result.ok) throw new Error(`admin create failed: ${JSON.stringify(result.error)}`);
    return result.value;
  }

  async function failure(promise: Promise<{ ok: boolean; error?: unknown }>) {
    const result = await promise;
    expect(result.ok).toBe(false);
    return result.error as {
      code: string;
      message: string;
      fieldErrors?: Record<string, string[]>;
    };
  }

  const rowOf = async (id: string) =>
    (
      await t.db
        .select()
        .from(instances)
        .where(eq(instances.id, id as InstanceId))
    )[0];
  const epoch = async () =>
    (await t.db.select().from(gatewayMeta).where(eq(gatewayMeta.id, 1)))[0]!.policyEpoch;
  const eventsFor = (id: string) =>
    t.db.select().from(auditAdminEvents).where(eq(auditAdminEvents.targetId, id));

  /** Every operation on an existing instance, as `actor`, against `target`. */
  function everyOperation(actor: Actor, target: string) {
    return {
      get: () => svc.get(actor, target),
      update: () => svc.update(actor, target, { displayName: 'Taken over', reauthenticated: true }),
      updateUrl: () =>
        svc.update(actor, target, {
          config: { baseUrl: OTHER_PUBLIC_URL },
          secrets: { token: TOKEN_2 },
          reauthenticated: true,
        }),
      rotateSecrets: () =>
        svc.rotateSecrets(actor, target, { secrets: { token: TOKEN_2 }, reauthenticated: true }),
      setTls: () => svc.setTls(actor, target, { mode: 'insecure', reauthenticated: true }),
      disable: () => svc.setEnabled(actor, target, false, true),
      enable: () => svc.setEnabled(actor, target, true, true),
      setMaxRisk: () => svc.setMaxRisk(actor, target, 'read', true),
      delete: () => svc.delete(actor, target),
      test: () => svc.test(actor, target),
      listTools: () => svc.listTools(actor, target),
      setToolEnabled: () => svc.setToolEnabled(actor, target, 'fake_delete', false, true),
      setToolsEnabledByRisk: () =>
        svc.setToolsEnabledByRisk(actor, target, ['destructive'], false, true),
      listToolCalls: () => svc.listToolCalls(actor, target),
      listEvents: () => svc.listEvents(actor, target),
    };
  }

  /** Every admin-service operation on an existing instance. */
  function everyAdminOperation(actor: Actor, target: string) {
    return {
      getInstance: () => adminSvc.getInstance(actor, target),
      updateInstance: () =>
        adminSvc.updateInstance(actor, target, { displayName: 'Seized', reauthenticated: true }),
      rotateSecrets: () =>
        adminSvc.rotateSecrets(actor, target, {
          secrets: { token: TOKEN_2 },
          reauthenticated: true,
        }),
      setTls: () => adminSvc.setTls(actor, target, { mode: 'insecure', reauthenticated: true }),
      setEnabled: () => adminSvc.setEnabled(actor, target, false, true),
      setMaxRisk: () => adminSvc.setMaxRisk(actor, target, 'read', true),
      softDelete: () => adminSvc.softDelete(actor, target),
      probeExisting: () => adminSvc.probeExisting(actor, target),
      listInstanceTools: () => adminSvc.listInstanceTools(actor, target),
      setToolEnabled: () => adminSvc.setToolEnabled(actor, target, 'fake_delete', false, true),
      setToolsEnabled: () => adminSvc.setToolsEnabled(actor, target, ['fake_list'], false, true),
      setToolsEnabledByRisk: () =>
        adminSvc.setToolsEnabledByRisk(actor, target, ['destructive'], false, true),
    };
  }

  describe('create', () => {
    it('creates an instance owned by the actor with a generated slug', async () => {
      const before = await epoch();
      const dto = await create(alice, { slug: 'home-lab' });
      expect(dto.slug).toMatch(/^home-lab-[a-z2-9]{8}$/);
      expect(dto.ownerUserId).toBe(alice.userId);
      expect(dto).toMatchObject({ enabled: true, maxRisk: 'destructive', secretSet: true });
      expect(JSON.stringify(dto)).not.toContain(TOKEN);

      const row = (await rowOf(dto.id))!;
      expect(row.ownerUserId).toBe(alice.userId);
      expect(row.createdBy).toBe(alice.userId);
      const opened = await secretBox.open(
        { keyId: row.secretsKeyId!, ciphertext: row.secretsCiphertext! },
        instanceSecretAad(dto.id),
      );
      expect(JSON.parse(opened.toString('utf8'))).toEqual({ token: TOKEN });

      const events = await eventsFor(dto.id);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        action: 'user_instance.create',
        targetType: USER_INSTANCE_TARGET_TYPE,
        targetLabel: dto.slug,
        actorUserId: alice.userId,
      });
      expect(JSON.stringify(events[0]!.diff)).not.toContain(TOKEN);
      // Nothing about caches changes when an instance appears.
      expect(await epoch()).toBe(before);
    });

    it('never lets the user pick the full slug: two users with the same name do not collide', async () => {
      const first = await create(alice, { slug: 'proxmox' });
      const second = await create(bob, { slug: 'proxmox' });
      const third = await create(bob, { slug: 'proxmox' });
      const slugs = [first.slug, second.slug, third.slug];
      expect(new Set(slugs).size).toBe(3);
      for (const slug of slugs) expect(slug).toMatch(/^proxmox-[a-z2-9]{8}$/);
    });

    it('derives the prefix from the connector type and validates a given one', async () => {
      expect((await create(alice)).slug).toMatch(/^fake-[a-z2-9]{8}$/);
      expect((await create(alice, { slug: 'a'.repeat(39) })).slug).toHaveLength(48);
      for (const slug of ['a'.repeat(40), 'Home', 'home lab', '-home', 'home-', 'a--b', 'ä']) {
        const error = await failure(svc.create(alice, input({ slug })));
        expect(error.code).toBe(ErrorCode.ValidationFailed);
        expect(error.fieldErrors?.slug).toHaveLength(1);
      }
    });

    it('is refused for a system actor, and the admin service is refused for a user', async () => {
      const system = await failure(svc.create(systemActor('req-sys'), input()));
      expect(system.code).toBe(ErrorCode.Forbidden);
      const limits = await failure(svc.limits(systemActor('req-sys')));
      expect(limits.code).toBe(ErrorCode.Forbidden);
      const viaAdminService = await failure(
        adminSvc.createInstance(alice, { ...input(), slug: 'x-1' }),
      );
      expect(viaAdminService.code).toBe(ErrorCode.Forbidden);
    });

    it('works for an administrator like for anybody else (own instances only)', async () => {
      const dto = await create(admin, { slug: 'admins-own' });
      expect(dto.ownerUserId).toBe(admin.userId);
      // Owned, so not part of the admin-managed set, not even for its owner.
      expect((await failure(adminSvc.getInstance(admin, dto.id))).code).toBe(ErrorCode.NotFound);
      const own = await svc.get(admin, dto.slug);
      expect(own.ok && own.value.id).toBe(dto.id);
    });

    it('needs re-authentication for insecure TLS, like the admin flow', async () => {
      const refused = await failure(svc.create(alice, input({ tls: { mode: 'insecure' } })));
      expect(refused.code).toBe(ErrorCode.ReauthRequired);
      const dto = await create(alice, { tls: { mode: 'insecure' }, reauthenticated: true });
      expect(dto.tls.mode).toBe('insecure');
    });

    it('validates connector type, config and secrets', async () => {
      expect((await failure(svc.create(alice, input({ connectorType: 'nope' })))).code).toBe(
        ErrorCode.ValidationFailed,
      );
      const http = await failure(
        svc.create(alice, input({ config: { baseUrl: 'http://pve.public.test:8006' } })),
      );
      expect(http.fieldErrors?.['config.baseUrl']).toEqual(['Base URL must use https://']);
      const secret = await failure(svc.create(alice, input({ secrets: { token: 'x' } })));
      expect(Object.keys(secret.fieldErrors ?? {})).toEqual(['secrets.token']);
    });
  });

  describe('limits and the admin settings', () => {
    it('reports the settings and the number of live own instances', async () => {
      settings.maxPerUser = 3;
      expect(await svc.limits(alice)).toEqual({
        ok: true,
        value: { enabled: true, maxPerUser: 3, used: 0, allowPrivateTargets: false },
      });
      const first = await create(alice);
      await create(alice);
      await create(bob);
      await svc.delete(alice, first.id);
      const limits = await svc.limits(alice);
      expect(limits.ok && limits.value.used).toBe(1);
      settings.allowPrivateTargets = true;
      const widened = await svc.limits(alice);
      expect(widened.ok && widened.value.allowPrivateTargets).toBe(true);
    });

    it('enforces the personal limit, counting live instances only', async () => {
      settings.maxPerUser = 2;
      const first = await create(alice);
      await create(alice);
      const error = await failure(svc.create(alice, input()));
      expect(error.code).toBe(ErrorCode.Conflict);
      expect(error.message).toContain('limit of 2');
      // Somebody else's instances do not count, and a deleted one frees its place.
      await create(bob);
      await svc.delete(alice, first.id);
      await create(alice);
      expect((await failure(svc.create(alice, input()))).code).toBe(ErrorCode.Conflict);
    });

    it('cannot be raced past the limit by parallel requests', async () => {
      settings.maxPerUser = 2;
      const results = await Promise.all(
        Array.from({ length: 6 }, () => svc.create(alice, input())),
      );
      expect(results.filter((r) => r.ok)).toHaveLength(2);
      for (const result of results) {
        if (!result.ok) expect(result.error.code).toBe(ErrorCode.Conflict);
      }
      const limits = await svc.limits(alice);
      expect(limits.ok && limits.value.used).toBe(2);
    });

    it('blocks creating while switched off, and leaves existing instances usable', async () => {
      const existing = await create(alice);
      settings.enabled = false;

      const created = await failure(svc.create(alice, input()));
      expect(created.code).toBe(ErrorCode.Forbidden);
      const probed = await failure(svc.probe(alice, input()));
      expect(probed.code).toBe(ErrorCode.Forbidden);
      const limits = await svc.limits(alice);
      expect(limits.ok && limits.value).toMatchObject({ enabled: false, used: 1 });

      // Everything about the existing instance keeps working for its owner.
      const listed = await svc.list(alice);
      expect(listed.ok && listed.value.map((i) => i.id)).toEqual([existing.id]);
      expect(
        (await svc.update(alice, existing.id, { displayName: 'Renamed', reauthenticated: false }))
          .ok,
      ).toBe(true);
      expect((await svc.test(alice, existing.id)).ok).toBe(true);
      expect((await svc.setEnabled(alice, existing.id, false)).ok).toBe(true);
      expect((await svc.setEnabled(alice, existing.id, true, true)).ok).toBe(true);
      // The gateway still serves it.
      const view = await adminSvc.getGatewayView(existing.slug);
      expect(view).toMatchObject({ enabled: true, deleted: false, ownerUserId: alice.userId });
    });

    it('refuses a disabled owner', async () => {
      await t.db.update(users).set({ status: 'disabled' }).where(eq(users.id, alice.userId));
      const error = await failure(svc.create(alice, input()));
      expect(error.code).toBe(ErrorCode.Forbidden);
    });
  });

  describe('abuse limits', () => {
    it('limits a user’s connection tests and creations, never an administrator’s instances', async () => {
      const budget = new Map<string, number>();
      const calls: string[] = [];
      const limited = {
        db: t.db,
        secretBox,
        audit,
        connectors: createConnectorRegistry([fake.connector]),
        probeTimeoutMs: 100,
        userInstanceSettings: async () => ({ ...settings }),
        resolveHost,
        userRateLimit: async (userId: UserId, action: string) => {
          const key = `${userId}:${action}`;
          calls.push(key);
          const left = budget.get(key) ?? 0;
          budget.set(key, left - 1);
          return left > 0;
        },
      };
      const user = createUserInstanceService(limited);
      const managedSvc = createInstanceService(limited);

      // Creating: one unit of the creation budget, plus one connection-test unit for resolving
      // the host name (an IP literal needs no resolution and costs none).
      budget.set(`${alice.userId}:create`, 2);
      budget.set(`${alice.userId}:connection_test`, 1);
      const created = await user.create(alice, input());
      expect(created.ok).toBe(true);
      const unresolved = await failure(user.create(alice, input()));
      expect(unresolved.code).toBe(ErrorCode.RateLimited);
      expect(unresolved.message).toContain('connection tests');
      const literal = await user.create(
        alice,
        input({ config: { baseUrl: 'https://93.184.216.34:8006' } }),
      );
      expect(literal.ok).toBe(true);
      const third = await failure(
        user.create(alice, input({ config: { baseUrl: 'https://93.184.216.34:8006' } })),
      );
      expect(third.code).toBe(ErrorCode.RateLimited);
      expect(third.message).toContain('servers created');
      // Input that is refused without any lookup costs nothing.
      const spent = calls.length;
      await failure(user.create(alice, input({ config: { baseUrl: 'https://10.0.0.1' } })));
      await failure(user.create(alice, input({ secrets: { token: 'x' } })));
      await failure(user.create(alice, input({ slug: 'Not Valid' })));
      expect(calls.length).toBe(spent);

      const id = created.ok ? created.value.id : '';
      budget.set(`${alice.userId}:connection_test`, 4);
      fake.state.created.length = 0;
      expect((await user.probe(alice, input())).ok).toBe(true);
      expect((await user.test(alice, id)).ok).toBe(true);
      expect(
        (
          await user.rotateSecrets(alice, id, {
            secrets: { token: TOKEN_2 },
            reauthenticated: true,
          })
        ).ok,
      ).toBe(true);
      // A changed host name is resolved once more.
      expect(
        (
          await user.update(alice, id, {
            config: { baseUrl: OTHER_PUBLIC_URL },
            secrets: { token: TOKEN },
            reauthenticated: true,
          })
        ).ok,
      ).toBe(true);
      for (const attempt of [
        user.probe(alice, input()),
        user.test(alice, id),
        user.rotateSecrets(alice, id, { secrets: { token: TOKEN }, reauthenticated: true }),
        user.update(alice, id, {
          config: { baseUrl: PUBLIC_URL },
          secrets: { token: TOKEN },
          reauthenticated: true,
        }),
      ]) {
        expect((await failure(attempt)).code).toBe(ErrorCode.RateLimited);
      }
      // Three connections, not six.
      expect(fake.state.created).toHaveLength(3);

      // Another user has their own budget; administrators' instances are never limited.
      expect((await failure(user.probe(bob, input()))).code).toBe(ErrorCode.RateLimited);
      const before = calls.length;
      const managed = await managedSvc.createInstance(admin, { ...input(), slug: `lim-${++seq}` });
      expect(managed.ok).toBe(true);
      expect((await managedSvc.probeInstance(admin, input())).ok).toBe(true);
      expect((await managedSvc.probeExisting(admin, managed.ok ? managed.value.id : '')).ok).toBe(
        true,
      );
      expect((await managedSvc.probeForHealth(id as InstanceId)).ok).toBe(true);
      expect(calls.length).toBe(before);
    });
  });

  describe('isolation', () => {
    it('lists and returns only the actor’s own instances', async () => {
      const mine = await create(alice, { slug: 'mine' });
      const theirs = await create(bob, { slug: 'theirs' });
      const managed = await adminInstance(`managed-${++seq}`);

      const list = await svc.list(alice);
      expect(list.ok && list.value.map((i) => i.id)).toEqual([mine.id]);
      expect(list.ok && list.value[0]!.toolCounts).toEqual({ total: 4, enabled: 4, disabled: 0 });
      const byId = await svc.get(alice, mine.id);
      const bySlug = await svc.get(alice, mine.slug);
      expect(byId.ok && bySlug.ok && byId.value.id === bySlug.value.id).toBe(true);

      for (const target of [theirs.id, theirs.slug, managed.id, managed.slug]) {
        const error = await failure(svc.get(alice, target));
        expect(error).toEqual({ code: ErrorCode.NotFound, message: 'Instance not found' });
      }
    });

    it('answers every operation of another user exactly like an unknown instance', async () => {
      const theirs = await create(bob, { slug: 'theirs' });
      const before = (await rowOf(theirs.id))!;
      const unknownId = newId<InstanceId>();

      for (const actor of [alice, admin]) {
        for (const target of [theirs.id, theirs.slug]) {
          const foreign = everyOperation(actor, target);
          const unknown = everyOperation(actor, target === theirs.id ? unknownId : 'no-such-slug');
          for (const name of Object.keys(foreign) as (keyof typeof foreign)[]) {
            const got = await failure(foreign[name]());
            const expected = await failure(unknown[name]());
            expect({ name, ...got }).toEqual({ name, ...expected });
            expect(got.code).toBe(ErrorCode.NotFound);
          }
        }
      }
      // Nothing changed, nothing was audited, no connection was attempted.
      expect(await rowOf(theirs.id)).toEqual(before);
      expect(await eventsFor(theirs.id)).toHaveLength(1);
      expect(await t.db.select().from(instanceToolOverrides)).toEqual(
        expect.not.arrayContaining([expect.objectContaining({ instanceId: theirs.id })]),
      );
    });

    it('gives an administrator nothing through the admin instance service either', async () => {
      const theirs = await create(bob, { slug: 'theirs' });
      const managed = await adminInstance(`managed-${++seq}`);
      const before = (await rowOf(theirs.id))!;
      fake.state.created.length = 0;

      for (const actor of [admin, systemActor('req-sys')]) {
        for (const includeDeleted of [false, true]) {
          const list = await adminSvc.listInstances(actor, { includeDeleted });
          const ids = list.ok ? list.value.map((i) => i.id) : [];
          expect(ids).toContain(managed.id);
          expect(ids).not.toContain(theirs.id);
        }
        const unknownId = newId<InstanceId>();
        for (const target of [theirs.id, theirs.slug]) {
          const foreign = everyAdminOperation(actor, target);
          const unknown = everyAdminOperation(
            actor,
            target === theirs.id ? unknownId : 'no-such-slug',
          );
          for (const name of Object.keys(foreign) as (keyof typeof foreign)[]) {
            const got = await failure(foreign[name]());
            const expected = await failure(unknown[name]());
            expect({ name, ...got }).toEqual({ name, ...expected });
            expect(got.code).toBe(ErrorCode.NotFound);
          }
        }
      }
      expect(await rowOf(theirs.id)).toEqual(before);
      expect(fake.state.created).toHaveLength(0);
    });

    it('does not let a user manage an admin-managed instance through the user service', async () => {
      const managed = await adminInstance(`managed-${++seq}`);
      const before = (await rowOf(managed.id))!;
      for (const actor of [alice, admin]) {
        const operations = everyOperation(actor, managed.id);
        for (const name of Object.keys(operations) as (keyof typeof operations)[]) {
          expect((await failure(operations[name]())).code).toBe(ErrorCode.NotFound);
        }
      }
      expect(await rowOf(managed.id)).toEqual(before);
    });

    it('keeps admin-managed instances unrestricted and their audit trail unchanged', async () => {
      const managed = await adminInstance(`managed-${++seq}`);
      expect(managed.ownerUserId).toBeNull();
      const events = await eventsFor(managed.id);
      expect(events[0]).toMatchObject({ action: 'instance.create', targetType: 'instance' });
      // A private address, no target restriction on the connection.
      fake.state.created.length = 0;
      expect((await adminSvc.probeExisting(admin, managed.id)).ok).toBe(true);
      expect(fake.state.created[0]!.tls).toEqual({ mode: 'system' });
      const view = await adminSvc.getGatewayView(managed.slug);
      expect(view).toMatchObject({ ownerUserId: null, tls: { mode: 'system' } });
    });
  });

  describe('owner operations', () => {
    it('updates, rotates, switches and deletes with the admin flow’s re-authentication rules', async () => {
      const dto = await create(alice, { slug: 'mine' });
      const id = dto.slug; // every method takes the slug as well

      // Display name: no confirmation.
      const renamed = await svc.update(alice, id, {
        displayName: 'Rack 2',
        reauthenticated: false,
      });
      expect(renamed.ok && renamed.value.displayName).toBe('Rack 2');

      // Base URL: confirmation and the secret again.
      const urlChange = { config: { baseUrl: OTHER_PUBLIC_URL }, secrets: { token: TOKEN_2 } };
      expect(
        (await failure(svc.update(alice, id, { ...urlChange, reauthenticated: false }))).code,
      ).toBe(ErrorCode.ReauthRequired);
      const noSecret = await failure(
        svc.update(alice, id, { config: { baseUrl: OTHER_PUBLIC_URL }, reauthenticated: true }),
      );
      expect(noSecret.fieldErrors?.secrets).toHaveLength(1);
      const moved = await svc.update(alice, id, { ...urlChange, reauthenticated: true });
      expect(moved.ok && moved.value.config.baseUrl).toBe(OTHER_PUBLIC_URL);
      expect(moved.ok && moved.value.revision).toBe(dto.revision + 1);

      // Secret rotation: always confirmed, tested first.
      expect(
        (
          await failure(
            svc.rotateSecrets(alice, id, { secrets: { token: TOKEN }, reauthenticated: false }),
          )
        ).code,
      ).toBe(ErrorCode.ReauthRequired);
      fake.state.behaviour = 'auth_fail';
      const rejected = await failure(
        svc.rotateSecrets(alice, id, { secrets: { token: TOKEN }, reauthenticated: true }),
      );
      expect(rejected.code).toBe(ErrorCode.UpstreamError);
      expect(rejected.message).not.toContain(TOKEN);
      fake.state.behaviour = 'ok';
      expect(
        (await svc.rotateSecrets(alice, id, { secrets: { token: TOKEN }, reauthenticated: true }))
          .ok,
      ).toBe(true);

      // TLS trust: every change confirmed.
      expect(
        (await failure(svc.setTls(alice, id, { mode: 'insecure', reauthenticated: false }))).code,
      ).toBe(ErrorCode.ReauthRequired);
      const insecure = await svc.setTls(alice, id, { mode: 'insecure', reauthenticated: true });
      expect(insecure.ok && insecure.value.tls.mode).toBe('insecure');

      // Risk cap: lowering is free, raising is confirmed.
      expect((await svc.setMaxRisk(alice, id, 'read')).ok).toBe(true);
      expect((await failure(svc.setMaxRisk(alice, id, 'write'))).code).toBe(
        ErrorCode.ReauthRequired,
      );
      expect((await svc.setMaxRisk(alice, id, 'write', true)).ok).toBe(true);

      // Tools: switching off is free, switching a destructive tool on is confirmed.
      const tools = await svc.listTools(alice, id);
      expect(tools.ok && tools.value.map((tool) => tool.name)).toEqual([
        'fake_delete',
        'fake_list',
        'fake_purge',
        'fake_restart',
      ]);
      expect(await svc.setToolEnabled(alice, id, 'fake_delete', false)).toEqual({
        ok: true,
        value: { changed: ['fake_delete'] },
      });
      expect((await failure(svc.setToolEnabled(alice, id, 'fake_delete', true))).code).toBe(
        ErrorCode.ReauthRequired,
      );
      expect((await svc.setToolEnabled(alice, id, 'fake_delete', true, true)).ok).toBe(true);
      const bulk = await svc.setToolsEnabledByRisk(alice, id, ['destructive'], false);
      expect(bulk.ok && bulk.value.changed.sort()).toEqual(['fake_delete', 'fake_purge']);
      expect((await failure(svc.setToolEnabled(alice, id, 'no_such_tool', false))).code).toBe(
        ErrorCode.NotFound,
      );

      // Enabled: disabling is free, enabling is confirmed; both invalidate cached decisions.
      const before = await epoch();
      expect((await svc.setEnabled(alice, id, false)).ok).toBe(true);
      expect((await failure(svc.setEnabled(alice, id, true))).code).toBe(ErrorCode.ReauthRequired);
      expect((await svc.setEnabled(alice, id, true, true)).ok).toBe(true);
      expect(await epoch()).toBe(before + 2);

      // Every change is audited as a user-instance event of the owner.
      const actions = (await eventsFor(dto.id)).map((e) => e.action);
      expect(actions).toEqual([
        'user_instance.create',
        'user_instance.update',
        'user_instance.update',
        'user_instance.rotate_secrets',
        'user_instance.set_tls',
        'user_instance.set_max_risk',
        'user_instance.set_max_risk',
        'user_instance.tools_disable',
        'user_instance.tools_enable',
        'user_instance.tools_disable',
        'user_instance.disable',
        'user_instance.enable',
      ]);
      const all = JSON.stringify(await eventsFor(dto.id));
      expect(all).not.toContain(TOKEN);
      expect(all).not.toContain(TOKEN_2);
    });

    it('soft-deletes: secrets wiped, slug kept, no further changes', async () => {
      const dto = await create(alice, { slug: 'mine' });
      const deleted = await svc.delete(alice, dto.slug);
      expect(deleted.ok && deleted.value).toMatchObject({ enabled: false, secretSet: false });
      const row = (await rowOf(dto.id))!;
      expect(row.secretsCiphertext).toBeNull();
      expect(row.deletedAt).not.toBeNull();
      expect(row.ownerUserId).toBe(alice.userId);

      // Still the owner's (and only the owner's) to look at; nothing else works on it.
      const again = await svc.get(alice, dto.slug);
      expect(again.ok && again.value.deletedAt).not.toBeNull();
      expect((await failure(svc.get(bob, dto.slug))).code).toBe(ErrorCode.NotFound);
      const listed = await svc.list(alice);
      expect(listed.ok && listed.value).toEqual([]);
      const withDeleted = await svc.list(alice, { includeDeleted: true });
      expect(withDeleted.ok && withDeleted.value.map((i) => i.id)).toEqual([dto.id]);
      for (const op of [
        'update',
        'rotateSecrets',
        'setTls',
        'enable',
        'setMaxRisk',
        'delete',
        'test',
        'setToolEnabled',
      ] as const) {
        expect((await failure(everyOperation(alice, dto.id)[op]())).code).toBe(ErrorCode.NotFound);
      }
      // Deleted for administrators as well: not listed even with deleted ones.
      const adminList = await adminSvc.listInstances(admin, { includeDeleted: true });
      expect(adminList.ok && adminList.value.map((i) => i.id)).not.toContain(dto.id);
    });
  });

  describe('target addresses (SSRF)', () => {
    const blocked = [
      'https://127.0.0.1:8006',
      'https://localhost.localdomain.invalid:8006', // does not resolve
      'https://[::1]:8006',
      'https://10.0.0.5:8006',
      'https://172.16.3.4:8006',
      'https://192.168.1.1:8006',
      'https://169.254.169.254',
      'https://100.64.1.1:8006',
      'https://[fd00::1]:8006',
      'https://[fe80::1]:8006',
      'https://0.0.0.0:8006',
      'https://224.0.0.1:8006',
      'https://[::ffff:10.0.0.5]:8006',
      'https://2130706433:8006', // 127.0.0.1 as a number
      'https://0x7f.0.0.1:8006',
      'https://internal.test:8006',
      'https://loopback.test:8006',
      'https://metadata.test',
      'https://mixed.test:8006',
      'https://nxdomain.test:8006',
    ];

    it.each(blocked)('refuses to create with %s', async (baseUrl) => {
      const error = await failure(svc.create(alice, input({ config: { baseUrl } })));
      expect(error.code).toBe(ErrorCode.ValidationFailed);
      expect(error.fieldErrors).toEqual({ 'config.baseUrl': [TARGET_NOT_ALLOWED_MESSAGE] });
      const probe = await failure(svc.probe(alice, input({ config: { baseUrl } })));
      expect(probe.fieldErrors).toEqual({ 'config.baseUrl': [TARGET_NOT_ALLOWED_MESSAGE] });
    });

    it('says the same for a private target and for a name that does not resolve', async () => {
      const internal = await failure(
        svc.create(alice, input({ config: { baseUrl: 'https://internal.test:8006' } })),
      );
      const unknown = await failure(
        svc.create(alice, input({ config: { baseUrl: 'https://nxdomain.test:8006' } })),
      );
      expect(unknown).toEqual(internal);
      expect(fake.state.created).toHaveLength(0);
    });

    it('accepts public literals and names, and builds every connection under the public-only policy', async () => {
      for (const baseUrl of [
        PUBLIC_URL,
        OTHER_PUBLIC_URL,
        'https://93.184.216.34:8006',
        'https://[2606:4700::1111]',
      ]) {
        await create(alice, { config: { baseUrl } });
      }
      const dto = await create(alice, { tls: { mode: 'insecure' }, reauthenticated: true });
      fake.state.created.length = 0;

      expect((await svc.probe(alice, input({ tls: { mode: 'insecure' } }))).ok).toBe(true);
      expect((await svc.test(alice, dto.id)).ok).toBe(true);
      expect(
        (
          await svc.rotateSecrets(alice, dto.id, {
            secrets: { token: TOKEN_2 },
            reauthenticated: true,
          })
        ).ok,
      ).toBe(true);
      expect(fake.state.created.map((c) => c.tls)).toEqual([
        { mode: 'insecure', targets: 'public' },
        { mode: 'insecure', targets: 'public' },
        { mode: 'insecure', targets: 'public' },
      ]);
      const view = await adminSvc.getGatewayView(dto.slug);
      expect(view?.tls).toEqual({ mode: 'insecure', targets: 'public' });
    });

    it('checks a changed base URL on update, and leaves the instance untouched when refused', async () => {
      const dto = await create(alice);
      for (const baseUrl of [
        'https://10.0.0.5:8006',
        'https://internal.test:8006',
        'https://nxdomain.test',
      ]) {
        const error = await failure(
          svc.update(alice, dto.id, {
            config: { baseUrl },
            secrets: { token: TOKEN_2 },
            reauthenticated: true,
          }),
        );
        expect(error.fieldErrors).toEqual({ 'config.baseUrl': [TARGET_NOT_ALLOWED_MESSAGE] });
      }
      const row = (await rowOf(dto.id))!;
      expect(row.config).toEqual({ baseUrl: PUBLIC_URL, region: 'eu' });
      expect(row.revision).toBe(dto.revision);
      // Other config keys can change while the base URL stays.
      const same = await svc.update(alice, dto.id, {
        config: { baseUrl: PUBLIC_URL, region: 'us' },
        reauthenticated: false,
      });
      expect(same.ok && same.value.config).toEqual({ baseUrl: PUBLIC_URL, region: 'us' });
    });

    it('still passes the policy to the connection when the name later resolves elsewhere (rebinding)', async () => {
      const dto = await create(alice, { config: { baseUrl: 'https://rebind.test:8006' } });
      // The name now points at the loopback interface. The stored URL is not re-validated by
      // name here: the connection itself is built under `targets = 'public'`, and the transport
      // resolves, checks and pins the address (covered in @zorma/connector-sdk).
      dns['rebind.test'] = ['127.0.0.1'];
      fake.state.created.length = 0;
      await svc.test(alice, dto.id);
      expect(fake.state.created[0]!.tls).toEqual({ mode: 'system', targets: 'public' });
      expect((await adminSvc.getGatewayView(dto.slug))?.tls).toEqual({
        mode: 'system',
        targets: 'public',
      });
    });

    it('allows private targets only while the admin setting is on, and re-applies the policy when it goes off', async () => {
      settings.allowPrivateTargets = true;
      const dto = await create(alice, { config: { baseUrl: 'https://10.0.0.5:8006' } });
      fake.state.created.length = 0;
      expect((await svc.test(alice, dto.id)).ok).toBe(true);
      expect(fake.state.created[0]!.tls).toEqual({ mode: 'system' });
      expect((await adminSvc.getGatewayView(dto.slug))?.tls).toEqual({ mode: 'system' });

      settings.allowPrivateTargets = false;
      fake.state.created.length = 0;
      await svc.test(alice, dto.id);
      expect(fake.state.created[0]!.tls).toEqual({ mode: 'system', targets: 'public' });
      expect((await adminSvc.getGatewayView(dto.slug))?.tls).toEqual({
        mode: 'system',
        targets: 'public',
      });
      // And new private targets are refused again.
      const error = await failure(
        svc.create(alice, input({ config: { baseUrl: 'https://10.0.0.6:8006' } })),
      );
      expect(error.fieldErrors).toEqual({ 'config.baseUrl': [TARGET_NOT_ALLOWED_MESSAGE] });
    });

    it('never applies to administrators’ instances', async () => {
      const result = await adminSvc.createInstance(admin, {
        ...input(),
        slug: `private-${++seq}`,
        config: { baseUrl: 'https://127.0.0.1:8006' },
      });
      expect(result.ok).toBe(true);
      const probe = await adminSvc.probeInstance(admin, {
        connectorType: 'fake',
        config: { baseUrl: 'https://internal.test:8006' },
        secrets: { token: TOKEN },
      });
      expect(probe.ok).toBe(true);
    });
  });

  describe('grants', () => {
    it('refuses every kind of grant on a user-owned instance, as if it did not exist', async () => {
      const owned = await create(bob, { slug: 'theirs' });
      const group = await seedGroup(t.db, `ops-${++seq}`);
      await addMember(t.db, group, alice.userId);
      const subjects = [
        { kind: 'user' as const, userId: alice.userId },
        { kind: 'user' as const, userId: admin.userId },
        { kind: 'user' as const, userId: bob.userId },
        { kind: 'group' as const, groupId: group },
      ];
      const scopes = [
        { kind: 'instance' as const },
        { kind: 'risk' as const, maxRisk: 'read' as const },
        { kind: 'risk' as const, maxRisk: 'destructive' as const },
        { kind: 'tool' as const, toolName: 'fake_list' },
      ];
      for (const subject of subjects) {
        for (const scope of scopes) {
          const request = { instanceId: owned.id, subject, scope };
          const created = await failure(
            grantSvc.createGrant(admin, {
              ...request,
              reauthenticated: true,
              confirmSlug: owned.slug,
            }),
          );
          expect(created).toEqual({ code: ErrorCode.NotFound, message: 'Instance not found' });
          const preview = await failure(grantSvc.previewGrant(admin, request));
          expect(preview).toEqual({ code: ErrorCode.NotFound, message: 'Instance not found' });
        }
      }
      expect((await failure(grantSvc.listGrantsForInstance(admin, owned.id))).code).toBe(
        ErrorCode.NotFound,
      );
      expect(await t.db.select().from(grants).where(eq(grants.instanceId, owned.id))).toEqual([]);
    });

    it('never shows a grant row that references a user-owned instance', async () => {
      const owned = await create(bob, { slug: 'theirs' });
      // Written past the service (the database has no rule against it).
      await t.db
        .insert(grants)
        .values({ id: newId<GrantId>(), instanceId: owned.id, userId: alice.userId });
      const listed = await grantSvc.listGrantsForSubject(admin, {
        kind: 'user',
        userId: alice.userId,
      });
      expect(listed.ok && listed.value).toEqual([]);
      expect(JSON.stringify(listed)).not.toContain(owned.slug);
    });
  });

  describe('activity and the audit log', () => {
    function call(
      instance: { id: InstanceId; slug: string; ownerUserId: UserId | null },
      who: Actor & { kind: 'user' },
      overrides: Partial<ToolCallEvent> = {},
    ): ToolCallEvent {
      return {
        requestId: `req-${++seq}`,
        userId: who.userId,
        username: who.username,
        tokenId: null,
        sourceIp: '203.0.113.7',
        clientName: 'test-client',
        instanceId: instance.id,
        instanceSlug: instance.slug,
        instanceOwnerId: instance.ownerUserId,
        toolName: 'fake_list',
        risk: 'read',
        decision: 'allow',
        denyReason: null,
        matchedGrantIds: [],
        argsRedacted: { node: 'secret-host' },
        argsSha256: null,
        outcome: 'ok',
        upstreamStatus: 200,
        durationMs: 5,
        resultBytes: 10,
        ...overrides,
      };
    }

    it('shows tool calls on a user-owned instance to its owner only', async () => {
      const owned = await create(alice, { slug: 'mine' });
      const managed = await adminInstance(`managed-${++seq}`);
      await audit.recordToolCall(call(owned, alice));
      await audit.recordToolCall(
        call(owned, alice, {
          decision: 'deny',
          denyReason: 'tool_disabled',
          outcome: 'not_executed',
          toolName: 'fake_delete',
        }),
      );
      await audit.recordToolCall(call(managed, alice, { toolName: 'fake_restart' }));
      // Bob probing Alice's slug is recorded like any unknown slug: no instance, no owner.
      await audit.recordToolCall(
        call({ id: owned.id, slug: owned.slug, ownerUserId: null }, bob, {
          instanceId: null,
          decision: 'deny',
          denyReason: 'instance_unavailable',
          outcome: 'not_executed',
        }),
      );

      // Owner: both calls on the own instance, with the real deny reason.
      const mine = await svc.listToolCalls(alice, owned.slug);
      expect(
        mine.ok && mine.value.items.map((c) => [c.toolName, c.decision, c.denyReason]),
      ).toEqual([
        ['fake_delete', 'deny', 'tool_disabled'],
        ['fake_list', 'allow', null],
      ]);
      expect(mine.ok && mine.value.items[0]).not.toHaveProperty('instanceOwnerId');
      const filtered = await svc.listToolCalls(
        alice,
        owned.id,
        { decision: 'allow' },
        { limit: 1 },
      );
      expect(filtered.ok && filtered.value.items).toHaveLength(1);
      // The owner's general "my activity" view has them too.
      const ownView = await auditLog.listOwnToolCalls(alice.userId, { instanceId: owned.id });
      expect(ownView.ok && ownView.value.items).toHaveLength(2);

      // Nobody else.
      for (const actor of [bob, admin]) {
        expect((await failure(svc.listToolCalls(actor, owned.slug))).code).toBe(ErrorCode.NotFound);
        expect((await failure(svc.listToolCalls(actor, owned.id))).code).toBe(ErrorCode.NotFound);
      }

      // Administrators: every query of the audit log leaves those rows out.
      const everything = await auditLog.listToolCalls(admin, {}, { limit: 200 });
      const seen = everything.ok ? everything.value.items : [];
      expect(seen.some((c) => c.instanceId === owned.id)).toBe(false);
      expect(seen.filter((c) => c.userId === alice.userId).map((c) => c.toolName)).toEqual([
        'fake_restart',
      ]);
      expect(seen.filter((c) => c.userId === bob.userId)).toMatchObject([
        { instanceId: null, instanceSlug: owned.slug, denyReason: 'instance_unavailable' },
      ]);
      for (const filter of [
        { instanceId: owned.id },
        { userId: alice.userId, toolName: 'fake_list' },
      ]) {
        const byFilter = await auditLog.listToolCalls(admin, filter);
        expect(byFilter.ok && byFilter.value.items).toEqual([]);
      }
      expect(await auditLog.recentCallsForInstance(admin, owned.id)).toEqual({
        ok: true,
        value: [],
      });
      expect(await auditLog.countCallsSince(admin, owned.id, new Date(0))).toEqual({
        ok: true,
        value: 0,
      });
      const exported = auditLog.exportToolCallsCsv(admin, { userId: alice.userId });
      let csv = '';
      if (exported.ok) for await (const chunk of exported.value) csv += chunk;
      expect(csv).toContain('fake_restart');
      expect(csv).not.toContain(owned.id);
      expect(csv).not.toContain(owned.slug);
    });

    it('keeps the calls unreadable for administrators after the instance and its owner are gone', async () => {
      const owned = await create(alice, { slug: 'mine' });
      await audit.recordToolCall(call(owned, alice));
      await t.db.delete(instances).where(eq(instances.id, owned.id));
      await t.db.delete(users).where(eq(users.id, alice.userId));
      const stored = await t.db
        .select()
        .from(auditToolCalls)
        .where(eq(auditToolCalls.instanceId, owned.id));
      expect(stored).toHaveLength(1);
      const listed = await auditLog.listToolCalls(admin, { instanceId: owned.id });
      expect(listed.ok && listed.value.items).toEqual([]);
    });

    it('shows administrators that a user-instance event happened, but neither slug nor diff', async () => {
      const owned = await create(alice, { slug: 'private-name', displayName: 'Secret project' });
      await svc.setMaxRisk(alice, owned.id, 'read');

      const events = await auditLog.listAdminEvents(admin, { targetId: owned.id });
      expect(events.ok && events.value.items).toHaveLength(2);
      for (const event of events.ok ? events.value.items : []) {
        expect(event).toMatchObject({
          actorUserId: alice.userId,
          targetType: USER_INSTANCE_TARGET_TYPE,
          targetId: owned.id,
          targetLabel: null,
          diff: null,
        });
      }
      const exported = auditLog.exportAdminEventsCsv(admin, { actorUserId: alice.userId });
      let csv = '';
      if (exported.ok) for await (const chunk of exported.value) csv += chunk;
      expect(csv).toContain('user_instance.create');
      for (const secret of [owned.slug, 'private-name', 'Secret project', 'pve.public.test']) {
        expect(csv).not.toContain(secret);
      }

      // The owner reads the full events; another user gets nothing.
      const own = await svc.listEvents(alice, owned.slug);
      expect(own.ok && own.value.items.map((e) => e.action)).toEqual([
        'user_instance.set_max_risk',
        'user_instance.create',
      ]);
      expect(own.ok && own.value.items[1]).toMatchObject({ targetLabel: owned.slug });
      expect(JSON.stringify(own.ok && own.value.items[1]!.diff)).toContain('pve.public.test');
      expect((await failure(svc.listEvents(bob, owned.slug))).code).toBe(ErrorCode.NotFound);
      expect((await failure(svc.listEvents(admin, owned.id))).code).toBe(ErrorCode.NotFound);
    });

    it('shows an administrator the full events of their own instances', async () => {
      const owned = await create(admin, { slug: 'admins-own' });
      const events = await auditLog.listAdminEvents(admin, { targetId: owned.id });
      expect(events.ok && events.value.items[0]).toMatchObject({ targetLabel: owned.slug });
      expect(events.ok && events.value.items[0]!.diff).not.toBeNull();
      const other = await person('root2', 'admin');
      const foreign = await auditLog.listAdminEvents(other, { targetId: owned.id });
      expect(foreign.ok && foreign.value.items[0]).toMatchObject({ targetLabel: null, diff: null });
    });
  });

  describe('owner lifecycle', () => {
    it('removes the instances together with a deleted owner', async () => {
      const userSvc = createUserService({
        db: t.db,
        audit,
        hasher: new FakeHasher(),
        sessions: new FakeSessionRevoker(),
      });
      const first = await create(alice, { slug: 'mine' });
      const second = await create(alice, { slug: 'mine' });
      await svc.setToolEnabled(alice, first.id, 'fake_delete', false);
      const kept = await create(bob, { slug: 'theirs' });

      const deleted = await userSvc.deleteUser(admin, alice.userId, true);
      expect(deleted.ok).toBe(true);
      expect(await rowOf(first.id)).toBeUndefined();
      expect(await rowOf(second.id)).toBeUndefined();
      expect(await rowOf(kept.id)).toBeDefined();
      expect(
        await t.db
          .select()
          .from(instanceToolOverrides)
          .where(eq(instanceToolOverrides.instanceId, first.id)),
      ).toEqual([]);
      expect(await adminSvc.getGatewayView(first.slug)).toBeNull();

      const events = await auditLog.listAdminEvents(admin, {
        action: 'user.delete',
        targetId: alice.userId,
      });
      expect(events.ok && events.value.items[0]!.diff).toMatchObject({
        before: { deletedUserInstances: 2 },
      });
      expect(JSON.stringify(events)).not.toContain(first.slug);
    });

    it('removes them through the foreign key as well', async () => {
      const dto = await create(alice);
      await t.db.delete(users).where(eq(users.id, alice.userId));
      expect(await rowOf(dto.id)).toBeUndefined();
    });
  });
});
