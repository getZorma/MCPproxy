import {
  auditAdminEvents,
  createDb,
  createPool,
  grants,
  instances,
  settings as settingsTable,
  TransactionPoolMisuseError,
  userGroups,
  users,
  type Database,
} from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { getRuntime } from '@zorma/shared';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Actor } from '../actor.ts';
import type { AdminEvent, AuditExecutor, AuditSink, ToolCallEvent } from '../audit.ts';
import { createConnectorRegistry } from '../connectors/registry.ts';
import { createGrantService } from '../grants/service.ts';
import { createGroupService } from '../groups/service.ts';
import { createInstanceService } from '../instances/service.ts';
import { SettingsService } from '../settings/settings-service.ts';
import {
  FakeHasher,
  FakeSecretBox,
  FakeSessionRevoker,
  seedAdmin,
  seedCatalogue,
  seedInstance,
  seedUser,
} from '../testing.ts';
import { createUserService } from '../users/service.ts';
import { AuditWriteError, DbAuditSink } from './db-audit-sink.ts';

/** Holds every admin event until `n` of them are waiting, so `n` transactions overlap for sure. */
class BarrierSink implements AuditSink {
  readonly #inner: AuditSink;
  readonly #n: number;
  #arrived = 0;
  #release!: () => void;
  readonly #gate = new Promise<void>((resolve) => (this.#release = resolve));

  constructor(inner: AuditSink, n: number) {
    this.#inner = inner;
    this.#n = n;
  }
  recordToolCall(event: ToolCallEvent): Promise<void> {
    return this.#inner.recordToolCall(event);
  }
  async recordAdminEvent(event: AdminEvent, tx?: AuditExecutor): Promise<void> {
    if (++this.#arrived >= this.#n) this.#release();
    await this.#gate;
    await this.#inner.recordAdminEvent(event, tx);
  }
}

/** Writes the event, then fails: the caller's transaction must roll the event back too. */
class WriteThenFailSink implements AuditSink {
  readonly #inner: AuditSink;
  constructor(inner: AuditSink) {
    this.#inner = inner;
  }
  recordToolCall(event: ToolCallEvent): Promise<void> {
    return this.#inner.recordToolCall(event);
  }
  async recordAdminEvent(event: AdminEvent, tx?: AuditExecutor): Promise<void> {
    await this.#inner.recordAdminEvent(event, tx);
    throw new Error('failure after the audit write');
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

describe.skipIf(!hasTestDatabase())('admin events and the caller transaction (MySQL)', () => {
  let t: TestDatabase;
  let actor: Actor;

  beforeAll(async () => {
    t = await createTestDatabase();
    actor = (await seedAdmin(t.db)).actor;
    await seedCatalogue(t.db);
  });
  afterAll(async () => {
    await t?.drop();
  });

  const auditRows = (action: string, targetLabel?: string) =>
    t.db
      .select()
      .from(auditAdminEvents)
      .where(eq(auditAdminEvents.action, action))
      .then((rows) =>
        rows.filter((r) => targetLabel === undefined || r.targetLabel === targetLabel),
      );

  function services(db: Database, audit: AuditSink) {
    return {
      groups: createGroupService({ db, audit }),
      users: createUserService({
        db,
        audit,
        hasher: new FakeHasher(),
        sessions: new FakeSessionRevoker(),
      }),
      grants: createGrantService({ db, audit }),
      instances: createInstanceService({
        db,
        audit,
        secretBox: new FakeSecretBox(),
        connectors: createConnectorRegistry([]),
      }),
      settings: new SettingsService(db, audit, { cacheTtlMs: 0 }),
    };
  }

  it('N concurrent mutations on a pool of N connections complete', async () => {
    const n = 3;
    const pool = createPool(t.url, { connectionLimit: n });
    const db = createDb(pool);
    const { groups } = services(db, new BarrierSink(new DbAuditSink(db), n));
    let finished = false;
    try {
      const results = await withTimeout(
        Promise.all(
          Array.from({ length: n }, (_, i) => groups.createGroup(actor, { name: `pool-${i}` })),
        ),
        10_000,
        'concurrent group creations',
      );
      finished = true;
      expect(results.every((r) => r.ok)).toBe(true);
      const rows = await auditRows('group.create');
      expect(rows.filter((r) => r.targetLabel?.startsWith('pool-'))).toHaveLength(n);
    } finally {
      // A deadlocked pool never drains; do not wait for it then.
      if (finished) await pool.end();
      else void pool.end().catch(() => undefined);
    }
  });

  it('refuses an admin event without `tx` while a transaction is open', async () => {
    const sink = new DbAuditSink(t.db);
    const event = {
      actor,
      action: 'test.no_tx',
      targetType: 'test',
      targetId: null,
      targetLabel: null,
      diff: null,
    };
    await expect(t.db.transaction(() => sink.recordAdminEvent(event))).rejects.toBeInstanceOf(
      TransactionPoolMisuseError,
    );
    expect(sink.failedWrites).toBe(0);
    await t.db.transaction((tx) => sink.recordAdminEvent(event, tx));
    await sink.recordAdminEvent(event);
    expect(await auditRows('test.no_tx')).toHaveLength(2);
  });

  describe('a rolled-back transaction leaves no audit row', () => {
    const failing = () => services(t.db, new WriteThenFailSink(new DbAuditSink(t.db)));

    it('groups', async () => {
      await expect(failing().groups.createGroup(actor, { name: 'phantom-group' })).rejects.toThrow(
        'failure after the audit write',
      );
      expect(
        await t.db.select().from(userGroups).where(eq(userGroups.name, 'phantom-group')),
      ).toHaveLength(0);
      expect(await auditRows('group.create', 'phantom-group')).toHaveLength(0);
    });

    it('users', async () => {
      await expect(
        failing().users.createUser(actor, {
          username: 'phantom-user',
          role: 'user',
          kind: 'human',
        }),
      ).rejects.toThrow('failure after the audit write');
      expect(
        await t.db.select().from(users).where(eq(users.username, 'phantom-user')),
      ).toHaveLength(0);
      expect(await auditRows('user.create', 'phantom-user')).toHaveLength(0);
    });

    it('grants', async () => {
      const instanceId = await seedInstance(t.db, 'phantom-grant');
      const holder = await seedUser(t.db, { username: 'phantom-holder' });
      await expect(
        failing().grants.createGrant(actor, {
          instanceId,
          subject: { kind: 'user', userId: holder.id },
          scope: { kind: 'risk', maxRisk: 'read' },
          reauthenticated: false,
        }),
      ).rejects.toThrow('failure after the audit write');
      expect(
        await t.db.select().from(grants).where(eq(grants.instanceId, instanceId)),
      ).toHaveLength(0);
      expect(
        (await auditRows('grant.create')).filter((r) => r.targetLabel?.startsWith('phantom-grant')),
      ).toHaveLength(0);
    });

    it('instances', async () => {
      const instanceId = await seedInstance(t.db, 'phantom-instance');
      await expect(failing().instances.setMaxRisk(actor, instanceId, 'read')).rejects.toThrow(
        'failure after the audit write',
      );
      const [row] = await t.db.select().from(instances).where(eq(instances.id, instanceId));
      expect(row?.maxRisk).toBe('destructive');
      expect(await auditRows('instance.set_max_risk', 'phantom-instance')).toHaveLength(0);
    });

    it('settings', async () => {
      getRuntime().settingsCache?.delete(t.db);
      await expect(
        failing().settings.set(actor, 'token.default_lifetime_days', 60),
      ).rejects.toThrow('failure after the audit write');
      expect(
        await t.db
          .select()
          .from(settingsTable)
          .where(eq(settingsTable.name, 'token.default_lifetime_days')),
      ).toHaveLength(0);
      expect(await auditRows('settings.update', 'token.default_lifetime_days')).toHaveLength(0);
    });
  });

  it('a failing audit insert rolls the change back (real DbAuditSink)', async () => {
    const svc = services(t.db, new DbAuditSink(t.db, { logger: { error: () => undefined } }));
    await t.db.execute(sql`RENAME TABLE audit_admin_events TO audit_admin_events_off`);
    try {
      await expect(svc.groups.createGroup(actor, { name: 'unaudited' })).rejects.toBeInstanceOf(
        AuditWriteError,
      );
      await expect(svc.settings.set(actor, 'token.max_lifetime_days', 400)).rejects.toBeInstanceOf(
        AuditWriteError,
      );
    } finally {
      await t.db.execute(sql`RENAME TABLE audit_admin_events_off TO audit_admin_events`);
    }
    expect(
      await t.db.select().from(userGroups).where(eq(userGroups.name, 'unaudited')),
    ).toHaveLength(0);
    getRuntime().settingsCache?.delete(t.db);
    expect(await svc.settings.get('token.max_lifetime_days')).toBe(365);
  });
});
