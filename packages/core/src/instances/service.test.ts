import { connectorTypes, gatewayMeta, instanceToolOverrides, instances, users } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { ErrorCode, newId, type InstanceId, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { systemActor, type Actor } from '../actor.ts';
import { MemoryAuditSink } from '../audit.ts';
import { syncConnectorCatalogue } from '../connectors/catalogue.ts';
import { createConnectorRegistry } from '../connectors/registry.ts';
import {
  createFakeConnector,
  createFakeEndpointConnector,
  FakeSecretBox,
  TEST_CA_PEM,
} from '../testing.ts';
import { instanceSecretAad } from './internal.ts';
import { createInstanceService, type InstanceService } from './service.ts';

const TOKEN = 'tok-0123456789';
const TOKEN_2 = 'tok-rotated-9876';
const URL_A = 'https://pve-a.example.test:8006';
const URL_B = 'https://pve-b.example.test:8006';

describe.skipIf(!hasTestDatabase())('instance service (MySQL)', () => {
  let t: TestDatabase;
  let admin: Actor;
  let plainUser: Actor;
  const fake = createFakeConnector();
  const hostFake = createFakeEndpointConnector();
  const secretBox = new FakeSecretBox();
  const audit = new MemoryAuditSink();
  let svc: InstanceService;
  let slugCounter = 0;

  const user = (role: 'admin' | 'user', id = newId<UserId>()): Actor => ({
    kind: 'user',
    userId: id,
    username: role === 'admin' ? 'root' : 'bob',
    role,
    ip: '203.0.113.9',
    requestId: 'req-test',
  });

  beforeAll(async () => {
    t = await createTestDatabase();
    admin = user('admin');
    plainUser = user('user');
    if (admin.kind === 'user') {
      await t.db.insert(users).values({ id: admin.userId, username: 'root', role: 'admin' });
    }
    await syncConnectorCatalogue(t.db, [fake.connector, hostFake]);
    svc = createInstanceService({
      db: t.db,
      secretBox,
      audit,
      connectors: createConnectorRegistry([fake.connector, hostFake]),
      probeTimeoutMs: 100,
    });
  });
  afterAll(async () => {
    await t?.drop();
  });
  beforeEach(() => {
    fake.state.behaviour = 'ok';
    fake.state.created.length = 0;
    fake.state.disposed = 0;
    audit.adminEvents.length = 0;
  });

  const nextSlug = () => `inst-${++slugCounter}`;
  const epoch = async () =>
    (await t.db.select().from(gatewayMeta).where(eq(gatewayMeta.id, 1)))[0]!.policyEpoch;
  const rowOf = async (id: string) =>
    (
      await t.db
        .select()
        .from(instances)
        .where(eq(instances.id, id as InstanceId))
    )[0]!;

  async function create(overrides: Partial<Parameters<typeof svc.createInstance>[1]> = {}) {
    const result = await svc.createInstance(admin, {
      connectorType: 'fake',
      slug: nextSlug(),
      displayName: 'Lab cluster',
      config: { baseUrl: URL_A },
      secrets: { token: TOKEN },
      reauthenticated: false,
      ...overrides,
    });
    if (!result.ok) throw new Error(`create failed: ${JSON.stringify(result.error)}`);
    audit.adminEvents.length = 0;
    return result.value;
  }

  function expectNoSecrets(value: unknown) {
    const text = JSON.stringify(value);
    for (const secret of [TOKEN, TOKEN_2, 'tok-']) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/ciphertext/i);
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

  describe('createInstance', () => {
    it('stores the instance, seals the secret with the instance id as AAD and audits', async () => {
      const slug = nextSlug();
      const result = await svc.createInstance(admin, {
        connectorType: 'fake',
        slug,
        displayName: '  Lab cluster ',
        config: { baseUrl: URL_A, retries: 2 },
        secrets: { token: TOKEN },
        maxRisk: 'write',
        reauthenticated: false,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const dto = result.value;

      expect(dto).toMatchObject({
        slug,
        connectorType: 'fake',
        connectorDisplayName: 'Fake system',
        displayName: 'Lab cluster',
        config: { baseUrl: URL_A, region: 'eu', retries: 2 },
        enabled: true,
        maxRisk: 'write',
        revision: 1,
        secretSet: true,
        health: 'unknown',
        lastTest: null,
        deletedAt: null,
        tls: { mode: 'system', caPem: null, fingerprintSha256: null },
      });
      expect(dto.secretsRotatedAt).toBeInstanceOf(Date);
      expectNoSecrets(dto);

      const row = await rowOf(dto.id);
      expect(row.createdBy).toBe(admin.kind === 'user' ? admin.userId : null);
      const opened = await secretBox.open(
        { keyId: row.secretsKeyId!, ciphertext: row.secretsCiphertext! },
        instanceSecretAad(dto.id),
      );
      expect(JSON.parse(opened.toString())).toEqual({ token: TOKEN });
      expect(row.secretsCiphertext!.toString()).not.toContain(TOKEN);

      expect(audit.adminEvents).toHaveLength(1);
      expect(audit.adminEvents[0]).toMatchObject({
        actor: admin,
        action: 'instance.create',
        targetType: 'instance',
        targetId: dto.id,
        targetLabel: slug,
      });
      expectNoSecrets(audit.adminEvents);
    });

    it('lets a system actor create instances (createdBy stays empty)', async () => {
      const result = await svc.createInstance(systemActor('boot'), {
        connectorType: 'fake',
        slug: nextSlug(),
        displayName: 'Seeded',
        config: { baseUrl: URL_A },
        secrets: { token: TOKEN },
        reauthenticated: false,
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect((await rowOf(result.value.id)).createdBy).toBeNull();
    });

    it('validates its input without writing anything', async () => {
      const before = (await t.db.select().from(instances)).length;
      const base = {
        connectorType: 'fake',
        slug: nextSlug(),
        displayName: 'x',
        config: { baseUrl: URL_A },
        secrets: { token: TOKEN },
        reauthenticated: false,
      };
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ connectorType: 'nope' }, 'connectorType'],
        [{ slug: 'Bad_Slug' }, 'slug'],
        [{ slug: 'ab' }, 'slug'],
        [{ slug: 'new' }, 'slug'],
        [{ displayName: '   ' }, 'displayName'],
        [{ config: { baseUrl: 'http://pve.example.test' } }, 'config.baseUrl'],
        [{ config: { baseUrl: 'https://user:pw@pve.example.test' } }, 'config.baseUrl'],
        [{ config: { baseUrl: 'not a url' } }, 'config.baseUrl'],
        [{ config: { baseUrl: URL_A, retries: 99 } }, 'config.retries'],
        [{ secrets: { token: 'short' } }, 'secrets.token'],
        [{ secrets: {} }, 'secrets.token'],
      ];
      for (const [patch, field] of cases) {
        const error = await failure(svc.createInstance(admin, { ...base, ...patch }));
        expect(error.code, field).toBe(ErrorCode.ValidationFailed);
        expect(error.fieldErrors?.[field], field).toBeDefined();
      }
      expect((await t.db.select().from(instances)).length).toBe(before);
      expect(audit.adminEvents).toHaveLength(0);
      expect(secretBox.sealed.some((s) => s.plaintext.includes('short'))).toBe(false);
    });

    it('rejects a taken slug with a conflict', async () => {
      const first = await create();
      const error = await failure(
        svc.createInstance(admin, {
          connectorType: 'fake',
          slug: first.slug,
          displayName: 'dup',
          config: { baseUrl: URL_A },
          secrets: { token: TOKEN },
          reauthenticated: false,
        }),
      );
      expect(error.code).toBe(ErrorCode.Conflict);
      expect(audit.adminEvents).toHaveLength(0);
    });

    it('needs fresh re-authentication for insecure TLS', async () => {
      const input = {
        connectorType: 'fake',
        slug: nextSlug(),
        displayName: 'x',
        config: { baseUrl: URL_A },
        secrets: { token: TOKEN },
        tls: { mode: 'insecure' as const },
      };
      expect(
        (await failure(svc.createInstance(admin, { ...input, reauthenticated: false }))).code,
      ).toBe(ErrorCode.ReauthRequired);
      const ok = await svc.createInstance(admin, { ...input, reauthenticated: true });
      expect(ok.ok && ok.value.tls.mode).toBe('insecure');
    });

    it('rolls back when the audit sink fails', async () => {
      const failing = createInstanceService({
        db: t.db,
        secretBox,
        audit: {
          recordToolCall: async () => {},
          recordAdminEvent: async () => {
            throw new Error('audit down');
          },
        },
        connectors: createConnectorRegistry([fake.connector]),
      });
      const slug = nextSlug();
      await expect(
        failing.createInstance(admin, {
          connectorType: 'fake',
          slug,
          displayName: 'x',
          config: { baseUrl: URL_A },
          secrets: { token: TOKEN },
          reauthenticated: false,
        }),
      ).rejects.toThrow('audit down');
      expect(await t.db.select().from(instances).where(eq(instances.slug, slug))).toHaveLength(0);
    });

    it('fails clearly when the catalogue was never synced', async () => {
      const other = createFakeConnector('unsynced');
      const s = createInstanceService({
        db: t.db,
        secretBox,
        audit,
        connectors: createConnectorRegistry([other.connector]),
      });
      const error = await failure(
        s.createInstance(admin, {
          connectorType: 'unsynced',
          slug: nextSlug(),
          displayName: 'x',
          config: { baseUrl: URL_A },
          secrets: { token: TOKEN },
          reauthenticated: false,
        }),
      );
      expect(error.code).toBe(ErrorCode.Internal);
    });
  });

  describe('slugs', () => {
    it('suggests the next free slug, skipping used and soft-deleted ones', async () => {
      const a = await create({ slug: 'fake-1' });
      const suggestion = async () => {
        const r = await svc.suggestSlug(admin, 'fake');
        return r.ok ? r.value : r.error.message;
      };
      expect(await suggestion()).toBe('fake-2');
      await create({ slug: 'fake-3' });
      expect(await suggestion()).toBe('fake-2');
      await create({ slug: 'fake-2' });
      expect(await suggestion()).toBe('fake-4');
      await svc.softDelete(admin, a.id);
      await svc.softDelete(admin, await rowIdOf('fake-3'));
      expect(await suggestion()).toBe('fake-4');
      expect((await svc.suggestSlug(admin, 'nope')).ok).toBe(false);
    });

    async function rowIdOf(slug: string) {
      return (await t.db.select().from(instances).where(eq(instances.slug, slug)))[0]!.id;
    }

    it('never reuses the slug of a soft-deleted instance', async () => {
      const dto = await create();
      expect((await svc.softDelete(admin, dto.id)).ok).toBe(true);
      const error = await failure(
        svc.createInstance(admin, {
          connectorType: 'fake',
          slug: dto.slug,
          displayName: 'again',
          config: { baseUrl: URL_A },
          secrets: { token: TOKEN },
          reauthenticated: false,
        }),
      );
      expect(error.code).toBe(ErrorCode.Conflict);
    });
  });

  describe('probes', () => {
    const input = {
      connectorType: 'fake',
      config: { baseUrl: URL_A },
      secrets: { token: TOKEN },
    };

    it('tests a connection before anything exists, with the given TLS settings', async () => {
      const before = (await t.db.select().from(instances)).length;
      const result = await svc.probeInstance(admin, {
        ...input,
        tls: { mode: 'pinned', fingerprintSha256: 'AB'.repeat(32) },
      });
      expect(result).toEqual({ ok: true, value: { ok: true, version: '9.9' } });
      expect(fake.state.created[0]).toMatchObject({
        config: { baseUrl: URL_A, region: 'eu' },
        secrets: { token: TOKEN },
        tls: { mode: 'pinned', fingerprintSha256: 'ab'.repeat(32) },
      });
      expect(fake.state.disposed).toBe(1);
      expect((await t.db.select().from(instances)).length).toBe(before);
    });

    it('reports failures as results, redacted, and always disposes the client', async () => {
      fake.state.behaviour = 'auth_fail';
      const auth = await svc.probeInstance(admin, input);
      expect(auth).toEqual({
        ok: true,
        value: { ok: false, kind: 'auth', message: 'Rejected token ***' },
      });
      fake.state.behaviour = 'throw';
      const thrown = await svc.probeInstance(admin, input);
      expect(thrown.ok && thrown.value).toMatchObject({ ok: false, kind: 'unexpected' });
      fake.state.behaviour = 'tls_fail';
      const tls = await svc.probeInstance(admin, input);
      expect(tls.ok && tls.value).toMatchObject({
        ok: false,
        kind: 'tls',
        observedFingerprintSha256: 'ab'.repeat(32),
      });
      fake.state.behaviour = 'hang';
      const hang = await svc.probeInstance(admin, input);
      expect(hang.ok && hang.value).toMatchObject({ ok: false, kind: 'timeout' });
      expect(fake.state.disposed).toBe(4);
      expectNoSecrets([auth, thrown, tls, hang]);
    });

    it('refuses invalid input and plain http without contacting the upstream', async () => {
      const http = await failure(
        svc.probeInstance(admin, { ...input, config: { baseUrl: 'http://pve.example.test' } }),
      );
      expect(http.fieldErrors?.['config.baseUrl']).toBeDefined();
      expect(
        (await failure(svc.probeInstance(admin, { ...input, secrets: { token: 'x' } })))
          .fieldErrors,
      ).toHaveProperty(['secrets.token']);
      expect(
        (await failure(svc.probeInstance(admin, { ...input, connectorType: 'zzz' }))).code,
      ).toBe(ErrorCode.ValidationFailed);
      expect(
        (
          await failure(
            svc.probeInstance(admin, { ...input, tls: { mode: 'custom_ca', caPem: 'junk' } }),
          )
        ).fieldErrors,
      ).toHaveProperty('caPem');
      expect(fake.state.created).toHaveLength(0);
    });

    it('probeExisting uses stored secrets and updates only last_test_*', async () => {
      const dto = await create();
      const before = await rowOf(dto.id);
      const ok = await svc.probeExisting(admin, dto.id);
      expect(ok).toEqual({ ok: true, value: { ok: true, version: '9.9' } });
      expect(fake.state.created[0]?.secrets).toEqual({ token: TOKEN });
      const afterOk = await rowOf(dto.id);
      expect(afterOk.lastTestOk).toBe(true);
      expect(afterOk.lastTestAt).toBeInstanceOf(Date);
      expect(afterOk.lastTestError).toBeNull();

      fake.state.behaviour = 'auth_fail';
      await svc.probeExisting(admin, dto.id);
      const afterFail = await rowOf(dto.id);
      expect(afterFail.lastTestOk).toBe(false);
      expect(afterFail.lastTestError).toBe('Rejected token ***');

      const { lastTestAt, lastTestOk, lastTestError, updatedAt, ...rest } = afterFail;
      const {
        lastTestAt: a,
        lastTestOk: b,
        lastTestError: c,
        updatedAt: d,
        ...restBefore
      } = before;
      void [lastTestAt, lastTestOk, lastTestError, updatedAt, a, b, c, d];
      expect(rest).toEqual(restBefore);
      expect(audit.adminEvents).toHaveLength(0);

      const view = await svc.getInstance(admin, dto.id);
      expect(view.ok && view.value.health).toBe('failing');
      expect(fake.state.disposed).toBe(2);
    });

    it('probeExisting records the certificate a failed TLS check saw, until it passes or TLS changes', async () => {
      const dto = await create();
      const observed = async () =>
        (await rowOf(dto.id)).tlsObservedFingerprintSha256?.toString('hex') ?? null;

      fake.state.behaviour = 'tls_fail';
      await svc.probeExisting(admin, dto.id);
      // The settings page offers it, e.g. to re-pin a renewed certificate.
      expect(await observed()).toBe('ab'.repeat(32));
      const view = await svc.getInstance(admin, dto.id);
      expect(view.ok && view.value.tls.observedFingerprintSha256).toBe('ab'.repeat(32));

      fake.state.behaviour = 'ok';
      await svc.probeExisting(admin, dto.id);
      expect(await observed()).toBeNull();

      fake.state.behaviour = 'tls_fail';
      await svc.probeExisting(admin, dto.id);
      await svc.setTls(admin, dto.id, {
        mode: 'pinned',
        fingerprintSha256: 'ab'.repeat(32),
        reauthenticated: true,
      });
      expect(await observed()).toBeNull();
    });

    it('probeExisting refuses deleted or unknown instances', async () => {
      const dto = await create();
      await svc.softDelete(admin, dto.id);
      expect((await failure(svc.probeExisting(admin, dto.id))).code).toBe(ErrorCode.NotFound);
      expect((await failure(svc.probeExisting(admin, newId()))).code).toBe(ErrorCode.NotFound);
      expect((await failure(svc.probeExisting(admin, 'not-an-id'))).code).toBe(ErrorCode.NotFound);
    });
  });

  describe('updateInstance', () => {
    it('renames without touching the revision', async () => {
      const dto = await create();
      const result = await svc.updateInstance(admin, dto.id, {
        displayName: 'Renamed',
        reauthenticated: false,
      });
      expect(result.ok && result.value).toMatchObject({ displayName: 'Renamed', revision: 1 });
      expect(audit.adminEvents).toHaveLength(1);
      expect(audit.adminEvents[0]).toMatchObject({
        action: 'instance.update',
        diff: { before: { displayName: 'Lab cluster' }, after: { displayName: 'Renamed' } },
      });
    });

    it('bumps the revision on config changes and audits only the changed keys', async () => {
      const dto = await create();
      const result = await svc.updateInstance(admin, dto.id, {
        config: { baseUrl: URL_A, retries: 3 },
        reauthenticated: false,
      });
      expect(result.ok && result.value).toMatchObject({
        revision: 2,
        config: { baseUrl: URL_A, region: 'eu', retries: 3 },
      });
      expect(audit.adminEvents[0]?.diff).toEqual({
        before: { config: {} },
        after: { config: { retries: 3 } },
      });
    });

    it('does nothing (no bump, no audit) when nothing changes', async () => {
      const dto = await create();
      const result = await svc.updateInstance(admin, dto.id, {
        displayName: dto.displayName,
        config: dto.config,
        reauthenticated: false,
      });
      expect(result.ok && result.value.revision).toBe(1);
      expect(audit.adminEvents).toHaveLength(0);
    });

    it('requires re-authentication and a re-entered secret to change the base URL', async () => {
      const dto = await create();
      await svc.probeExisting(admin, dto.id);
      const change = { config: { baseUrl: URL_B } };

      expect(
        (await failure(svc.updateInstance(admin, dto.id, { ...change, reauthenticated: false })))
          .code,
      ).toBe(ErrorCode.ReauthRequired);
      const noSecret = await failure(
        svc.updateInstance(admin, dto.id, { ...change, reauthenticated: true }),
      );
      expect(noSecret.fieldErrors).toHaveProperty('secrets');
      const badSecret = await failure(
        svc.updateInstance(admin, dto.id, {
          ...change,
          secrets: { token: 'x' },
          reauthenticated: true,
        }),
      );
      expect(badSecret.fieldErrors).toHaveProperty(['secrets.token']);
      expect((await rowOf(dto.id)).config).toEqual({ baseUrl: URL_A, region: 'eu' });
      expect(audit.adminEvents).toHaveLength(0);

      const ok = await svc.updateInstance(admin, dto.id, {
        ...change,
        secrets: { token: TOKEN_2 },
        reauthenticated: true,
      });
      expect(ok.ok && ok.value).toMatchObject({
        revision: 2,
        config: { baseUrl: URL_B },
        health: 'unknown',
      });
      const row = await rowOf(dto.id);
      const opened = await secretBox.open(
        { keyId: row.secretsKeyId!, ciphertext: row.secretsCiphertext! },
        instanceSecretAad(dto.id),
      );
      expect(JSON.parse(opened.toString())).toEqual({ token: TOKEN_2 });
      expect(audit.adminEvents).toHaveLength(1);
      expectNoSecrets(audit.adminEvents);
    });

    it('refuses secrets that do not accompany a base URL change', async () => {
      const dto = await create();
      const error = await failure(
        svc.updateInstance(admin, dto.id, { secrets: { token: TOKEN_2 }, reauthenticated: true }),
      );
      expect(error.fieldErrors).toHaveProperty('secrets');
    });

    it('refuses http base URLs', async () => {
      const dto = await create();
      const error = await failure(
        svc.updateInstance(admin, dto.id, {
          config: { baseUrl: 'http://pve.example.test' },
          secrets: { token: TOKEN_2 },
          reauthenticated: true,
        }),
      );
      expect(error.fieldErrors).toHaveProperty(['config.baseUrl']);
    });
  });

  describe('updateInstance with host and port as endpoint keys', () => {
    const PASSWORD = 'pw-0123456789';
    const PASSWORD_2 = 'pw-rotated-9876';

    async function createHost() {
      const result = await svc.createInstance(admin, {
        connectorType: 'fake-endpoint',
        slug: nextSlug(),
        displayName: 'Mailbox',
        config: { host: 'mail-a.example.test', port: 993, label: 'work' },
        secrets: { password: PASSWORD },
        reauthenticated: false,
      });
      if (!result.ok) throw new Error(`create failed: ${JSON.stringify(result.error)}`);
      audit.adminEvents.length = 0;
      return result.value;
    }

    it.each([
      ['host', { host: 'mail-b.example.test', port: 993, label: 'work' }],
      ['port', { host: 'mail-a.example.test', port: 143, label: 'work' }],
    ])(
      'requires re-authentication and re-entered secrets to change the %s',
      async (_key, config) => {
        const dto = await createHost();

        const noReauth = await failure(
          svc.updateInstance(admin, dto.id, {
            config,
            secrets: { password: PASSWORD_2 },
            reauthenticated: false,
          }),
        );
        expect(noReauth.code).toBe(ErrorCode.ReauthRequired);
        expect(noReauth.message).toContain('change the server address');

        const noSecret = await failure(
          svc.updateInstance(admin, dto.id, { config, reauthenticated: true }),
        );
        expect(noSecret.fieldErrors?.secrets?.[0]).toBe(
          'Re-enter the secret when changing the server address',
        );
        expect((await rowOf(dto.id)).config).toEqual({
          host: 'mail-a.example.test',
          port: 993,
          label: 'work',
        });
        expect(audit.adminEvents).toHaveLength(0);

        const ok = await svc.updateInstance(admin, dto.id, {
          config,
          secrets: { password: PASSWORD_2 },
          reauthenticated: true,
        });
        expect(ok.ok && ok.value).toMatchObject({ revision: 2, config });
        const row = await rowOf(dto.id);
        const opened = await secretBox.open(
          { keyId: row.secretsKeyId!, ciphertext: row.secretsCiphertext! },
          instanceSecretAad(dto.id),
        );
        expect(JSON.parse(opened.toString())).toEqual({ password: PASSWORD_2 });
      },
    );

    it('needs neither re-authentication nor secrets to change a key that is not an endpoint', async () => {
      const dto = await createHost();
      const result = await svc.updateInstance(admin, dto.id, {
        config: { host: 'mail-a.example.test', port: 993, label: 'private' },
        reauthenticated: false,
      });
      expect(result.ok && result.value).toMatchObject({
        revision: 2,
        config: { host: 'mail-a.example.test', port: 993, label: 'private' },
      });
    });

    describe('a connector that reports a loosening', () => {
      async function createLimited() {
        const result = await svc.createInstance(admin, {
          connectorType: 'fake-endpoint',
          slug: nextSlug(),
          displayName: 'Mailbox',
          config: { host: 'mail-a.example.test', port: 993, limit: 'a.example' },
          secrets: { password: PASSWORD },
          reauthenticated: false,
        });
        if (!result.ok) throw new Error(`create failed: ${JSON.stringify(result.error)}`);
        audit.adminEvents.length = 0;
        return result.value;
      }
      const loosened = { host: 'mail-a.example.test', port: 993 };

      it('requires re-authentication, but not the secrets, to loosen', async () => {
        const dto = await createLimited();
        const refused = await failure(
          svc.updateInstance(admin, dto.id, { config: loosened, reauthenticated: false }),
        );
        expect(refused.code).toBe(ErrorCode.ReauthRequired);
        expect(refused.message).toContain('remove the limit');
        expect((await rowOf(dto.id)).config).toMatchObject({ limit: 'a.example' });
        expect(audit.adminEvents).toHaveLength(0);

        const ok = await svc.updateInstance(admin, dto.id, {
          config: loosened,
          reauthenticated: true,
        });
        expect(ok.ok && ok.value).toMatchObject({ revision: 2, config: loosened });
        expect(audit.adminEvents).toHaveLength(1);
      });

      it('lets a change that does not loosen through without re-authentication', async () => {
        const dto = await createLimited();
        const ok = await svc.updateInstance(admin, dto.id, {
          config: { host: 'mail-a.example.test', port: 993, limit: 'b.example', label: 'x' },
          reauthenticated: false,
        });
        expect(ok.ok && ok.value).toMatchObject({ revision: 2 });
      });

      it('asks for re-authentication when a connector fails to judge the change', async () => {
        const dto = await createLimited();
        const original = hostFake.configLoosening;
        hostFake.configLoosening = () => {
          throw new Error('boom');
        };
        try {
          const refused = await failure(
            svc.updateInstance(admin, dto.id, {
              config: { host: 'mail-a.example.test', port: 993, limit: 'b.example' },
              reauthenticated: false,
            }),
          );
          expect(refused.code).toBe(ErrorCode.ReauthRequired);
        } finally {
          hostFake.configLoosening = original;
        }
      });
    });

    it('refuses secrets that do not accompany an endpoint change', async () => {
      const dto = await createHost();
      const sameEndpoint = await failure(
        svc.updateInstance(admin, dto.id, {
          config: { host: 'mail-a.example.test', port: 993, label: 'private' },
          secrets: { password: PASSWORD_2 },
          reauthenticated: true,
        }),
      );
      expect(sameEndpoint.fieldErrors).toHaveProperty('secrets');
      const noConfig = await failure(
        svc.updateInstance(admin, dto.id, {
          secrets: { password: PASSWORD_2 },
          reauthenticated: true,
        }),
      );
      expect(noConfig.fieldErrors).toHaveProperty('secrets');
    });
  });

  describe('rotateSecrets', () => {
    it('needs re-authentication', async () => {
      const dto = await create();
      const error = await failure(
        svc.rotateSecrets(admin, dto.id, { secrets: { token: TOKEN_2 }, reauthenticated: false }),
      );
      expect(error.code).toBe(ErrorCode.ReauthRequired);
      expect(fake.state.created).toHaveLength(0);
    });

    it('keeps the old secret when the new one fails the probe', async () => {
      const dto = await create();
      const before = await rowOf(dto.id);
      fake.state.behaviour = 'auth_fail';
      const error = (await failure(
        svc.rotateSecrets(admin, dto.id, { secrets: { token: TOKEN_2 }, reauthenticated: true }),
      )) as { code: string; probe?: { kind: string; message: string } };
      expect(error.code).toBe(ErrorCode.UpstreamError);
      expect(error.probe).toMatchObject({ kind: 'auth' });
      expectNoSecrets(error);
      const after = await rowOf(dto.id);
      expect(after.secretsCiphertext).toEqual(before.secretsCiphertext);
      expect(after.revision).toBe(1);
      expect(audit.adminEvents).toHaveLength(0);
      expect(fake.state.disposed).toBe(1);

      fake.state.behaviour = 'hang';
      const timeout = await failure(
        svc.rotateSecrets(admin, dto.id, { secrets: { token: TOKEN_2 }, reauthenticated: true }),
      );
      expect(timeout.code).toBe(ErrorCode.UpstreamTimeout);
    });

    it('validates the new secret against the connector schema', async () => {
      const dto = await create();
      const error = await failure(
        svc.rotateSecrets(admin, dto.id, { secrets: { token: 'x' }, reauthenticated: true }),
      );
      expect(error.fieldErrors).toHaveProperty(['secrets.token']);
      expect(fake.state.created).toHaveLength(0);
    });

    it('swaps the secret atomically after a successful probe, with the stored TLS settings', async () => {
      const dto = await create({ tls: { mode: 'pinned', fingerprintSha256: 'cd'.repeat(32) } });
      const before = await rowOf(dto.id);
      const result = await svc.rotateSecrets(admin, dto.id, {
        secrets: { token: TOKEN_2 },
        reauthenticated: true,
      });
      expect(result.ok && result.value).toMatchObject({
        revision: 2,
        health: 'ok',
        secretSet: true,
      });
      expect(fake.state.created[0]).toMatchObject({
        secrets: { token: TOKEN_2 },
        tls: { mode: 'pinned', fingerprintSha256: 'cd'.repeat(32) },
      });
      const row = await rowOf(dto.id);
      expect(row.secretsCiphertext).not.toEqual(before.secretsCiphertext);
      const opened = await secretBox.open(
        { keyId: row.secretsKeyId!, ciphertext: row.secretsCiphertext! },
        instanceSecretAad(dto.id),
      );
      expect(JSON.parse(opened.toString())).toEqual({ token: TOKEN_2 });
      expect(audit.adminEvents).toHaveLength(1);
      expect(audit.adminEvents[0]).toMatchObject({ action: 'instance.rotate_secrets' });
      expectNoSecrets(audit.adminEvents);
    });

    it('does not apply a rotation whose instance changed during the probe', async () => {
      const dto = await create();
      const original = fake.connector.testConnection;
      fake.connector.testConnection = async (client, signal) => {
        await svc.updateInstance(admin, dto.id, {
          config: { baseUrl: URL_A, retries: 1 },
          reauthenticated: false,
        });
        return original(client, signal);
      };
      // The concurrent change is a database write inside the probe; the suite's 100 ms probe
      // timeout is too tight for it on a busy machine.
      const patient = createInstanceService({
        db: t.db,
        secretBox,
        audit,
        connectors: createConnectorRegistry([fake.connector]),
        probeTimeoutMs: 10_000,
      });
      try {
        const error = await failure(
          patient.rotateSecrets(admin, dto.id, {
            secrets: { token: TOKEN_2 },
            reauthenticated: true,
          }),
        );
        expect(error.code).toBe(ErrorCode.Conflict);
      } finally {
        fake.connector.testConnection = original;
      }
      expect((await rowOf(dto.id)).revision).toBe(2);
    });
  });

  describe('setTls', () => {
    it('stores custom CA / pinned settings, bumps the revision and audits without the PEM', async () => {
      const dto = await create();
      const pinned = await svc.setTls(admin, dto.id, {
        mode: 'pinned',
        fingerprintSha256: 'AB:CD:'.repeat(1) + 'ef'.repeat(30),
        reauthenticated: true,
      });
      expect(pinned.ok && pinned.value).toMatchObject({
        revision: 2,
        tls: { mode: 'pinned', fingerprintSha256: `abcd${'ef'.repeat(30)}` },
      });
      const again = await svc.setTls(admin, dto.id, {
        mode: 'pinned',
        fingerprintSha256: `abcd${'ef'.repeat(30)}`,
        reauthenticated: false,
      });
      expect(again.ok && again.value.revision).toBe(2);
      expect(audit.adminEvents).toHaveLength(1);

      const system = await svc.setTls(admin, dto.id, { mode: 'system', reauthenticated: true });
      expect(system.ok && system.value).toMatchObject({
        revision: 3,
        tls: { mode: 'system', fingerprintSha256: null, caPem: null },
      });
      expect(audit.adminEvents[1]?.diff).toMatchObject({
        before: { mode: 'pinned', fingerprintSha256: `abcd${'ef'.repeat(30)}` },
        after: { mode: 'system', fingerprintSha256: null },
      });
    });

    it('requires re-authentication for every change of the trust anchor', async () => {
      const dto = await create();
      const fingerprint = 'ab'.repeat(32);
      // Unchanged: nothing to confirm.
      expect((await svc.setTls(admin, dto.id, { mode: 'system', reauthenticated: false })).ok).toBe(
        true,
      );
      const changes = [
        { mode: 'pinned', fingerprintSha256: fingerprint },
        { mode: 'custom_ca', caPem: TEST_CA_PEM },
      ] as const;
      for (const change of changes) {
        expect(
          (await failure(svc.setTls(admin, dto.id, { ...change, reauthenticated: false }))).code,
        ).toBe(ErrorCode.ReauthRequired);
        expect((await rowOf(dto.id)).tlsMode).toBe('system');
      }
      expect(audit.adminEvents).toHaveLength(0);

      // Swapping one pinned fingerprint for another, or going back to system trust, too.
      expect(
        (
          await svc.setTls(admin, dto.id, {
            mode: 'pinned',
            fingerprintSha256: fingerprint,
            reauthenticated: true,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await failure(
            svc.setTls(admin, dto.id, {
              mode: 'pinned',
              fingerprintSha256: 'cd'.repeat(32),
              reauthenticated: false,
            }),
          )
        ).code,
      ).toBe(ErrorCode.ReauthRequired);
      expect(
        (await failure(svc.setTls(admin, dto.id, { mode: 'system', reauthenticated: false }))).code,
      ).toBe(ErrorCode.ReauthRequired);
      expect((await rowOf(dto.id)).tlsFingerprintSha256?.toString('hex')).toBe(fingerprint);
    });

    it('requires re-authentication for insecure and rejects invalid settings', async () => {
      const dto = await create();
      expect(
        (await failure(svc.setTls(admin, dto.id, { mode: 'insecure', reauthenticated: false })))
          .code,
      ).toBe(ErrorCode.ReauthRequired);
      expect((await rowOf(dto.id)).tlsMode).toBe('system');
      const ok = await svc.setTls(admin, dto.id, { mode: 'insecure', reauthenticated: true });
      expect(ok.ok && ok.value.tls.mode).toBe('insecure');
      expect(
        (await failure(svc.setTls(admin, dto.id, { mode: 'pinned', reauthenticated: true })))
          .fieldErrors,
      ).toHaveProperty('fingerprintSha256');
      expect(
        (await failure(svc.setTls(admin, dto.id, { mode: 'custom_ca', reauthenticated: true })))
          .fieldErrors,
      ).toHaveProperty('caPem');
    });
  });

  describe('enabled and max risk', () => {
    it('bump the policy epoch only when the value changes', async () => {
      const dto = await create();
      const e0 = await epoch();

      expect((await svc.setEnabled(admin, dto.id, false)).ok).toBe(true);
      expect(await epoch()).toBe(e0 + 1);
      expect((await rowOf(dto.id)).enabled).toBe(false);
      expect(audit.adminEvents.at(-1)).toMatchObject({
        action: 'instance.disable',
        diff: { before: { enabled: true }, after: { enabled: false } },
      });
      await svc.setEnabled(admin, dto.id, false);
      expect(await epoch()).toBe(e0 + 1);
      // Enabling again brings the grants back: it needs a fresh re-authentication.
      expect((await failure(svc.setEnabled(admin, dto.id, true))).code).toBe(
        ErrorCode.ReauthRequired,
      );
      expect((await rowOf(dto.id)).enabled).toBe(false);
      expect(await epoch()).toBe(e0 + 1);
      await svc.setEnabled(admin, dto.id, true, true);
      expect(await epoch()).toBe(e0 + 2);

      const r = await svc.setMaxRisk(admin, dto.id, 'read');
      expect(r.ok && r.value.maxRisk).toBe('read');
      expect(await epoch()).toBe(e0 + 3);
      await svc.setMaxRisk(admin, dto.id, 'read');
      expect(await epoch()).toBe(e0 + 3);
      expect(audit.adminEvents.at(-1)).toMatchObject({ action: 'instance.set_max_risk' });
      expect((await failure(svc.setMaxRisk(admin, dto.id, 'bogus' as never))).code).toBe(
        ErrorCode.ValidationFailed,
      );
      expect((await rowOf(dto.id)).revision).toBe(1);
    });

    it('needs re-authentication to raise the risk cap, not to lower it', async () => {
      const dto = await create();
      // Lowering is the emergency path: free.
      expect((await svc.setMaxRisk(admin, dto.id, 'write')).ok).toBe(true);
      expect((await svc.setMaxRisk(admin, dto.id, 'read')).ok).toBe(true);
      const e0 = await epoch();
      const events = audit.adminEvents.length;

      for (const higher of ['write', 'destructive'] as const) {
        expect((await failure(svc.setMaxRisk(admin, dto.id, higher))).code).toBe(
          ErrorCode.ReauthRequired,
        );
      }
      expect((await rowOf(dto.id)).maxRisk).toBe('read');
      expect(await epoch()).toBe(e0);
      expect(audit.adminEvents).toHaveLength(events);

      const raised = await svc.setMaxRisk(admin, dto.id, 'destructive', true);
      expect(raised.ok && raised.value.maxRisk).toBe('destructive');
      // An unchanged value needs nothing.
      expect((await svc.setMaxRisk(admin, dto.id, 'destructive')).ok).toBe(true);
    });
  });

  describe('tools', () => {
    it('lists the catalogue joined with the per-instance switch', async () => {
      const dto = await create();
      await svc.setToolEnabled(admin, dto.id, 'fake_restart', false);
      const tools = await svc.listInstanceTools(admin, dto.id);
      expect(tools.ok && tools.value).toEqual([
        {
          name: 'fake_delete',
          title: 'Delete thing',
          description: 'Deletes a thing',
          risk: 'destructive',
          enabled: true,
        },
        {
          name: 'fake_list',
          title: 'List things',
          description: 'Lists things',
          risk: 'read',
          enabled: true,
        },
        {
          name: 'fake_purge',
          title: 'Purge things',
          description: 'Purges everything',
          risk: 'destructive',
          enabled: true,
        },
        {
          name: 'fake_restart',
          title: 'Restart thing',
          description: 'Restarts a thing',
          risk: 'write',
          enabled: false,
        },
      ]);
    });

    it('switches single tools, bumps the epoch once per change and audits', async () => {
      const dto = await create();
      const e0 = await epoch();
      const off = await svc.setToolEnabled(admin, dto.id, 'fake_list', false);
      expect(off).toEqual({ ok: true, value: { changed: ['fake_list'] } });
      expect(await epoch()).toBe(e0 + 1);
      expect(audit.adminEvents.at(-1)).toMatchObject({
        action: 'instance.tools_disable',
        diff: { tools: ['fake_list'] },
      });
      const again = await svc.setToolEnabled(admin, dto.id, 'fake_list', false);
      expect(again).toEqual({ ok: true, value: { changed: [] } });
      expect(await epoch()).toBe(e0 + 1);

      const on = await svc.setToolEnabled(admin, dto.id, 'fake_list', true);
      expect(on).toEqual({ ok: true, value: { changed: ['fake_list'] } });
      expect(await epoch()).toBe(e0 + 2);
      expect(
        await t.db
          .select()
          .from(instanceToolOverrides)
          .where(eq(instanceToolOverrides.instanceId, dto.id)),
      ).toHaveLength(0);
      expect((await rowOf(dto.id)).revision).toBe(1);
    });

    it('needs re-authentication to switch write or destructive tools on, not read tools or off', async () => {
      const dto = await create();
      const all = ['fake_list', 'fake_restart', 'fake_delete'];
      expect((await svc.setToolsEnabled(admin, dto.id, all, false)).ok).toBe(true);
      const e0 = await epoch();
      const events = audit.adminEvents.length;

      for (const name of ['fake_restart', 'fake_delete']) {
        expect((await failure(svc.setToolEnabled(admin, dto.id, name, true))).code).toBe(
          ErrorCode.ReauthRequired,
        );
      }
      // A mixed switch is all or nothing.
      expect((await failure(svc.setToolsEnabled(admin, dto.id, all, true))).code).toBe(
        ErrorCode.ReauthRequired,
      );
      expect((await failure(svc.setToolsEnabledByRisk(admin, dto.id, ['write'], true))).code).toBe(
        ErrorCode.ReauthRequired,
      );
      expect(await epoch()).toBe(e0);
      expect(audit.adminEvents).toHaveLength(events);

      // Read tools come back without it; the others with it.
      expect(await svc.setToolEnabled(admin, dto.id, 'fake_list', true)).toEqual({
        ok: true,
        value: { changed: ['fake_list'] },
      });
      const back = await svc.setToolsEnabled(admin, dto.id, all, true, true);
      expect(back.ok && back.value.changed.sort()).toEqual(['fake_delete', 'fake_restart']);
    });

    it('rejects unknown tools and applies nothing', async () => {
      const dto = await create();
      const e0 = await epoch();
      const error = await failure(
        svc.setToolsEnabled(admin, dto.id, ['fake_list', 'nope_tool'], false),
      );
      expect(error.code).toBe(ErrorCode.NotFound);
      expect(await epoch()).toBe(e0);
      const tools = await svc.listInstanceTools(admin, dto.id);
      expect(tools.ok && tools.value.every((x) => x.enabled)).toBe(true);
    });

    it('switches all tools of given risk levels in bulk', async () => {
      const dto = await create();
      const result = await svc.setToolsEnabledByRisk(admin, dto.id, ['destructive'], false);
      expect(result.ok && result.value.changed.sort()).toEqual(['fake_delete', 'fake_purge']);
      const tools = await svc.listInstanceTools(admin, dto.id);
      expect(
        tools.ok &&
          tools.value
            .filter((t) => !t.enabled)
            .map((t) => t.name)
            .sort(),
      ).toEqual(['fake_delete', 'fake_purge']);
      // Switching destructive tools back on needs a fresh re-authentication.
      expect(
        (await failure(svc.setToolsEnabledByRisk(admin, dto.id, ['destructive'], true))).code,
      ).toBe(ErrorCode.ReauthRequired);
      const re = await svc.setToolsEnabledByRisk(admin, dto.id, ['destructive'], true, true);
      expect(re.ok && re.value.changed).toHaveLength(2);
      expect((await failure(svc.setToolsEnabledByRisk(admin, dto.id, [], false))).code).toBe(
        ErrorCode.ValidationFailed,
      );
    });

    it('ignores tools that were removed from the catalogue', async () => {
      const dto = await create();
      const gone = createFakeConnector();
      gone.connector.tools.pop(); // fake_purge disappears
      await syncConnectorCatalogue(t.db, [gone.connector]);
      try {
        const tools = await svc.listInstanceTools(admin, dto.id);
        expect(tools.ok && tools.value.map((x) => x.name)).not.toContain('fake_purge');
        expect((await failure(svc.setToolEnabled(admin, dto.id, 'fake_purge', false))).code).toBe(
          ErrorCode.NotFound,
        );
      } finally {
        await syncConnectorCatalogue(t.db, [fake.connector]);
      }
    });
  });

  describe('reads', () => {
    it('lists instances with tool counts and health, hiding deleted ones by default', async () => {
      const a = await create();
      const b = await create();
      await svc.setToolsEnabledByRisk(admin, a.id, ['destructive'], false);
      await svc.probeExisting(admin, a.id);
      await svc.softDelete(admin, b.id);

      const list = await svc.listInstances(admin);
      expect(list.ok).toBe(true);
      if (!list.ok) return;
      const found = list.value.find((i) => i.id === a.id);
      expect(found).toMatchObject({
        slug: a.slug,
        health: 'ok',
        toolCounts: { total: 4, enabled: 2, disabled: 2 },
      });
      expect(list.value.some((i) => i.id === b.id)).toBe(false);
      expectNoSecrets(list.value);

      const all = await svc.listInstances(admin, { includeDeleted: true });
      expect(all.ok && all.value.some((i) => i.id === b.id)).toBe(true);
    });

    it('gets an instance by id or slug without secrets', async () => {
      const dto = await create();
      const byId = await svc.getInstance(admin, dto.id.toUpperCase());
      const bySlug = await svc.getInstance(admin, dto.slug);
      expect(byId.ok && byId.value).toEqual(dto);
      expect(bySlug.ok && bySlug.value).toEqual(dto);
      expectNoSecrets(dto);
      expect(Object.keys(dto)).not.toContain('secrets');
      expect((await failure(svc.getInstance(admin, 'missing-slug'))).code).toBe(ErrorCode.NotFound);
    });

    it('serves the gateway view', async () => {
      const dto = await create({ tls: { mode: 'pinned', fingerprintSha256: 'ab'.repeat(32) } });
      const view = await svc.getGatewayView(dto.slug);
      expect(view).toMatchObject({
        id: dto.id,
        slug: dto.slug,
        connectorType: 'fake',
        enabled: true,
        deleted: false,
        revision: 1,
        maxRisk: 'destructive',
        config: { baseUrl: URL_A, region: 'eu' },
        tls: { mode: 'pinned', fingerprintSha256: 'ab'.repeat(32) },
      });
      // Tool switches are authorization state; the policy engine owns them, not the view.
      expect(view).not.toHaveProperty('disabledTools');
      const opened = await secretBox.open(view!.sealedSecrets!, instanceSecretAad(dto.id));
      expect(JSON.parse(opened.toString())).toEqual({ token: TOKEN });
      expect(await svc.getGatewayView('no-such-slug')).toBeNull();
    });
  });

  describe('softDelete', () => {
    it('wipes secrets, keeps the row and slug, bumps revision and epoch', async () => {
      const dto = await create();
      const e0 = await epoch();
      const result = await svc.softDelete(admin, dto.id);
      expect(result.ok && result.value).toMatchObject({
        slug: dto.slug,
        enabled: false,
        secretSet: false,
        secretsRotatedAt: null,
        revision: 2,
      });
      expect(result.ok && result.value.deletedAt).toBeInstanceOf(Date);
      expect(await epoch()).toBe(e0 + 1);

      const row = await rowOf(dto.id);
      expect(row.secretsCiphertext).toBeNull();
      expect(row.secretsKeyId).toBeNull();
      expect(row.slug).toBe(dto.slug);
      expect(audit.adminEvents).toHaveLength(1);
      expect(audit.adminEvents[0]).toMatchObject({
        action: 'instance.delete',
        targetLabel: dto.slug,
      });

      const view = await svc.getGatewayView(dto.slug);
      expect(view).toMatchObject({
        deleted: true,
        enabled: false,
        sealedSecrets: null,
        revision: 2,
      });
    });

    it('turns every later mutation into not-found', async () => {
      const dto = await create();
      await svc.softDelete(admin, dto.id);
      const attempts = [
        svc.softDelete(admin, dto.id),
        svc.setEnabled(admin, dto.id, true),
        svc.setMaxRisk(admin, dto.id, 'read'),
        svc.setTls(admin, dto.id, { mode: 'system', reauthenticated: true }),
        svc.updateInstance(admin, dto.id, { displayName: 'x', reauthenticated: true }),
        svc.rotateSecrets(admin, dto.id, { secrets: { token: TOKEN_2 }, reauthenticated: true }),
        svc.setToolEnabled(admin, dto.id, 'fake_list', false),
      ];
      for (const attempt of attempts)
        expect((await failure(attempt)).code).toBe(ErrorCode.NotFound);
    });
  });

  describe('authorization', () => {
    it('refuses every operation for non-admin users without side effects', async () => {
      const dto = await create();
      const e0 = await epoch();
      const before = await rowOf(dto.id);
      const users_ = (await t.db.select().from(instances)).length;
      const calls: Array<Promise<{ ok: boolean; error?: unknown }>> = [
        svc.createInstance(plainUser, {
          connectorType: 'fake',
          slug: nextSlug(),
          displayName: 'x',
          config: { baseUrl: URL_A },
          secrets: { token: TOKEN },
          reauthenticated: true,
        }),
        svc.updateInstance(plainUser, dto.id, { displayName: 'hax', reauthenticated: true }),
        svc.rotateSecrets(plainUser, dto.id, {
          secrets: { token: TOKEN_2 },
          reauthenticated: true,
        }),
        svc.setTls(plainUser, dto.id, { mode: 'insecure', reauthenticated: true }),
        svc.setEnabled(plainUser, dto.id, false),
        svc.setMaxRisk(plainUser, dto.id, 'read'),
        svc.softDelete(plainUser, dto.id),
        svc.setToolEnabled(plainUser, dto.id, 'fake_list', false),
        svc.setToolsEnabled(plainUser, dto.id, ['fake_list'], false),
        svc.setToolsEnabledByRisk(plainUser, dto.id, ['destructive'], false),
        svc.probeInstance(plainUser, {
          connectorType: 'fake',
          config: { baseUrl: URL_A },
          secrets: { token: TOKEN },
        }),
        svc.probeExisting(plainUser, dto.id),
        svc.suggestSlug(plainUser, 'fake'),
        svc.listInstances(plainUser),
        svc.getInstance(plainUser, dto.id),
        svc.listInstanceTools(plainUser, dto.id),
      ];
      for (const call of calls) expect((await failure(call)).code).toBe(ErrorCode.Forbidden);

      expect(await rowOf(dto.id)).toEqual(before);
      expect(await epoch()).toBe(e0);
      expect((await t.db.select().from(instances)).length).toBe(users_);
      expect(audit.adminEvents).toHaveLength(0);
      expect(fake.state.created).toHaveLength(0);
    });
  });

  it('keeps the connector type row in place', async () => {
    expect(
      await t.db.select().from(connectorTypes).where(eq(connectorTypes.id, 'fake')),
    ).toHaveLength(1);
  });
});
