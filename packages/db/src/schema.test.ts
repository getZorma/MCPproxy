import { newId, type GroupId, type InstanceId, type UserId } from '@zorma/shared';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  auditToolCalls,
  connectorTypes,
  gatewayMeta,
  grants,
  instances,
  userGroups,
  users,
} from './schema/index.ts';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './testing.ts';

/** Drizzle wraps driver errors; the MySQL error code sits on the cause. */
async function mysqlErrorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    const e = error as { code?: string; cause?: { code?: string } };
    return e.cause?.code ?? e.code ?? 'UNKNOWN';
  }
  throw new Error('Expected the statement to fail');
}

describe.skipIf(!hasTestDatabase())('database schema (MySQL)', () => {
  let t: TestDatabase;
  const userId = newId<UserId>();
  const groupId = newId<GroupId>();
  const instanceId = newId<InstanceId>();

  beforeAll(async () => {
    t = await createTestDatabase();
    await t.db
      .insert(connectorTypes)
      .values({ id: 'proxmox', displayName: 'Proxmox VE', version: '0.1.0' });
    await t.db.insert(users).values({ id: userId, username: 'alice' });
    await t.db.insert(userGroups).values({ id: groupId, name: 'operators' });
    await t.db.insert(instances).values(instanceRow(instanceId, 'pve-main'));
  });

  afterAll(async () => {
    await t?.drop();
  });

  function instanceRow(id: InstanceId, slug: string) {
    return {
      id,
      slug,
      connectorTypeId: 'proxmox',
      displayName: slug,
      config: { baseUrl: 'https://pve.example.com:8006' },
      secretsCiphertext: Buffer.from('ciphertext'),
      secretsKeyId: 'k1',
    };
  }

  it('applies migrations from scratch and seeds gateway_meta', async () => {
    const meta = await t.db.select().from(gatewayMeta);
    expect(meta).toEqual([{ id: 1, policyEpoch: 1 }]);
  });

  it('sets the session variables on pooled connections', async () => {
    const [rows] = await t.pool.query(
      'SELECT @@session.time_zone AS tz, @@session.transaction_isolation AS iso, @@session.sql_mode AS mode',
    );
    expect(rows).toEqual([
      {
        tz: '+00:00',
        iso: 'READ-COMMITTED',
        mode: 'ONLY_FULL_GROUP_BY,STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION',
      },
    ]);
  });

  it('round-trips UUIDs, buffers and DATETIME(3) in UTC', async () => {
    const [row] = await t.db.select().from(instances).where(eq(instances.id, instanceId));
    expect(row?.id).toBe(instanceId);
    expect(row?.secretsCiphertext).toEqual(Buffer.from('ciphertext'));
    expect(row?.createdAt).toBeInstanceOf(Date);
    expect(Math.abs(row!.createdAt.getTime() - Date.now())).toBeLessThan(60_000);

    const when = new Date('2030-01-02T03:04:05.678Z');
    await t.db.update(instances).set({ lastTestAt: when }).where(eq(instances.id, instanceId));
    const [updated] = await t.db.select().from(instances).where(eq(instances.id, instanceId));
    expect(updated?.lastTestAt?.toISOString()).toBe(when.toISOString());
  });

  it('rejects slugs that violate the CHECK constraint', async () => {
    for (const slug of ['Bad_Slug', 'ab', '-lead', 'trail-', 'double--dash']) {
      const code = await mysqlErrorCode(t.db.insert(instances).values(instanceRow(newId(), slug)));
      expect(code, slug).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    }
  });

  it('requires secrets unless the instance is soft-deleted', async () => {
    const row = { ...instanceRow(newId(), 'no-secrets'), secretsCiphertext: null };
    expect(await mysqlErrorCode(t.db.insert(instances).values(row))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    );
    await t.db.insert(instances).values({ ...row, deletedAt: new Date() });
  });

  it('ties a user-owned instance to an existing user and removes it with that user', async () => {
    const owner = newId<UserId>();
    const owned = newId<InstanceId>();
    // The owner must exist.
    expect(
      await mysqlErrorCode(
        t.db.insert(instances).values({ ...instanceRow(owned, 'owned-one'), ownerUserId: owner }),
      ),
    ).toBe('ER_NO_REFERENCED_ROW_2');

    await t.db.insert(users).values({ id: owner, username: 'owner' });
    await t.db.insert(instances).values({ ...instanceRow(owned, 'owned-one'), ownerUserId: owner });
    const [row] = await t.db.select().from(instances).where(eq(instances.id, owned));
    expect(row?.ownerUserId).toBe(owner);
    // Admin-managed instances have no owner.
    const [managed] = await t.db.select().from(instances).where(eq(instances.id, instanceId));
    expect(managed?.ownerUserId).toBeNull();

    await t.db.delete(users).where(eq(users.id, owner));
    expect(await t.db.select().from(instances).where(eq(instances.id, owned))).toEqual([]);
    expect(await t.db.select().from(instances).where(eq(instances.id, instanceId))).toHaveLength(1);
  });

  it('keeps the owner snapshot of a tool call without any foreign key', async () => {
    const ghost = newId<UserId>();
    await t.db.insert(auditToolCalls).values({
      requestId: 'req-owner',
      username: 'gone',
      instanceId: newId<InstanceId>(),
      instanceOwnerId: ghost,
      decision: 'allow',
      outcome: 'ok',
    });
    const [call] = await t.db
      .select()
      .from(auditToolCalls)
      .where(eq(auditToolCalls.requestId, 'req-owner'));
    expect(call?.instanceOwnerId).toBe(ghost);
  });

  it('rejects duplicate grants per instance, subject and scope', async () => {
    const base = { instanceId, userId };
    await t.db.insert(grants).values({ id: newId(), ...base });
    expect(await mysqlErrorCode(t.db.insert(grants).values({ id: newId(), ...base }))).toBe(
      'ER_DUP_ENTRY',
    );

    await t.db.insert(grants).values({ id: newId(), ...base, maxRisk: 'read' });
    expect(
      await mysqlErrorCode(t.db.insert(grants).values({ id: newId(), ...base, maxRisk: 'read' })),
    ).toBe('ER_DUP_ENTRY');

    await t.db.insert(grants).values({ id: newId(), ...base, toolName: 'pve_guest_list' });
    expect(
      await mysqlErrorCode(
        t.db.insert(grants).values({ id: newId(), ...base, toolName: 'pve_guest_list' }),
      ),
    ).toBe('ER_DUP_ENTRY');

    // Same scope for a different subject is fine.
    await t.db.insert(grants).values({ id: newId(), instanceId, groupId });

    const keys = await t.db
      .select({ scope: grants.scopeKey, subject: grants.subjectId })
      .from(grants)
      .where(eq(grants.userId, userId))
      .orderBy(grants.scopeKey);
    expect(keys).toEqual([
      { scope: '*', subject: userId },
      { scope: 'r:read', subject: userId },
      { scope: 't:pve_guest_list', subject: userId },
    ]);
  });

  it('rejects grants with both or neither subject, or with two scopes', async () => {
    expect(
      await mysqlErrorCode(
        t.db.insert(grants).values({ id: newId(), instanceId, userId, groupId, maxRisk: 'write' }),
      ),
    ).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    expect(
      await mysqlErrorCode(
        t.db.insert(grants).values({ id: newId(), instanceId, maxRisk: 'write' }),
      ),
    ).toMatch(/^ER_(CHECK_CONSTRAINT_VIOLATED|BAD_NULL_ERROR)$/);
    expect(
      await mysqlErrorCode(
        t.db
          .insert(grants)
          .values({ id: newId(), instanceId, userId, toolName: 'pve_x', maxRisk: 'read' }),
      ),
    ).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
  });

  it('treats usernames case-insensitively but accent-sensitively', async () => {
    expect(
      await mysqlErrorCode(t.db.insert(users).values({ id: newId(), username: 'ALICE' })),
    ).toBe('ER_DUP_ENTRY');
    await t.db.insert(users).values({ id: newId(), username: 'alicé' });
  });

  it('forbids passwords on service accounts', async () => {
    expect(
      await mysqlErrorCode(
        t.db
          .insert(users)
          .values({ id: newId(), username: 'bot', kind: 'service', passwordHash: 'x' }),
      ),
    ).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
  });

  it('allows only one gateway_meta row', async () => {
    expect(await mysqlErrorCode(t.db.insert(gatewayMeta).values({ id: 2 }))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    );
    await t.db.execute(sql`UPDATE gateway_meta SET policy_epoch = policy_epoch + 1`);
    const [meta] = await t.db.select().from(gatewayMeta);
    expect(meta?.policyEpoch).toBe(2);
  });
});
