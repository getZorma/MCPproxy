import { grants, groupMembers, instances, userGroups, type Database } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { newId, type GrantId, type GroupId, type InstanceId, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { systemActor } from '../actor.ts';
import { MemoryAuditSink } from '../audit.ts';
import {
  FailingAuditSink,
  actorFor,
  addMember,
  policyEpoch,
  resetIdentity,
  seedAdmin,
  seedCatalogue,
  seedGroup,
  seedInstance,
  seedUser,
} from '../testing.ts';
import { createGroupService } from './service.ts';

describe.skipIf(!hasTestDatabase())('group service (MySQL)', () => {
  let t: TestDatabase;
  let db: Database;
  let audit: MemoryAuditSink;
  let svc: ReturnType<typeof createGroupService>;

  beforeAll(async () => {
    t = await createTestDatabase();
    db = t.db;
    await seedCatalogue(db);
  });

  afterAll(async () => {
    await t?.drop();
  });

  beforeEach(async () => {
    await resetIdentity(db);
    audit = new MemoryAuditSink();
    svc = createGroupService({ db, audit });
  });

  it('refuses non-admin and system actors on every operation', async () => {
    const bob = await seedUser(db, { username: 'bob' });
    const group = await seedGroup(db, 'ops');
    for (const actor of [actorFor(bob), systemActor('r1')]) {
      const results = [
        await svc.createGroup(actor, { name: 'x' }),
        await svc.renameGroup(actor, group, 'y'),
        await svc.describeGroup(actor, group, 'z'),
        await svc.deleteGroup(actor, group),
        await svc.addMember(actor, group, bob.id),
        await svc.removeMember(actor, group, bob.id),
        await svc.listGroups(actor),
        await svc.getGroup(actor, group),
      ];
      for (const r of results) expect(r).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    }
    const rows = await db.select().from(userGroups);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.name).toBe('ops');
    expect(audit.adminEvents).toHaveLength(0);
  });

  it('creates a group, rejects duplicates case-insensitively and bad names', async () => {
    const { actor } = await seedAdmin(db);
    const e0 = await policyEpoch(db);
    const res = await svc.createGroup(actor, { name: ' Operators ', description: 'Day to day' });
    expect(res).toMatchObject({
      ok: true,
      value: { name: 'Operators', description: 'Day to day', memberCount: 0, grantCount: 0 },
    });
    expect(await svc.createGroup(actor, { name: 'operators' })).toMatchObject({
      ok: false,
      error: { code: 'conflict' },
    });
    expect(await svc.createGroup(actor, { name: '   ' })).toMatchObject({
      ok: false,
      error: { code: 'validation_failed' },
    });
    expect(await svc.createGroup(actor, { name: 'x'.repeat(129) })).toMatchObject({ ok: false });
    expect(audit.adminEvents).toHaveLength(1);
    expect(audit.adminEvents[0]).toMatchObject({
      action: 'group.create',
      targetType: 'group',
      targetLabel: 'Operators',
    });
    expect(await policyEpoch(db)).toBe(e0); // an empty group changes no rights
  });

  it('renames and describes with a diff, rejecting name clashes', async () => {
    const { actor } = await seedAdmin(db);
    const a = await seedGroup(db, 'alpha');
    await seedGroup(db, 'beta');
    expect(await svc.renameGroup(actor, a, 'gamma')).toMatchObject({
      ok: true,
      value: { name: 'gamma' },
    });
    expect(await svc.renameGroup(actor, a, 'BETA')).toMatchObject({
      ok: false,
      error: { code: 'conflict' },
    });
    expect(await svc.describeGroup(actor, a, 'About gamma')).toMatchObject({
      ok: true,
      value: { description: 'About gamma' },
    });
    expect(await svc.describeGroup(actor, a, null)).toMatchObject({
      ok: true,
      value: { description: null },
    });
    expect(await svc.renameGroup(actor, newId<GroupId>(), 'zzz')).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(audit.adminEvents.map((e) => e.action)).toEqual([
      'group.rename',
      'group.describe',
      'group.describe',
    ]);
    expect(audit.adminEvents[0]!.diff).toEqual({
      before: { name: 'alpha' },
      after: { name: 'gamma' },
    });
  });

  it('adds and removes members idempotently and bumps the epoch only on change', async () => {
    const { actor, user: admin } = await seedAdmin(db);
    const bob = await seedUser(db, { username: 'bob' });
    const group = await seedGroup(db, 'ops');
    const e0 = await policyEpoch(db);

    expect(await svc.addMember(actor, group, bob.id)).toMatchObject({
      ok: true,
      value: { added: true, access: { highestRisk: null, instances: [], requiresReauth: false } },
    });
    expect(await policyEpoch(db)).toBe(e0 + 1);
    const [row] = await db.select().from(groupMembers).where(eq(groupMembers.userId, bob.id));
    expect(row!.addedBy).toBe(admin.id);

    expect(await svc.addMember(actor, group, bob.id)).toMatchObject({
      ok: true,
      value: { added: false },
    });
    expect(await policyEpoch(db)).toBe(e0 + 1);

    expect(await svc.removeMember(actor, group, bob.id)).toEqual({
      ok: true,
      value: { removed: true },
    });
    expect(await policyEpoch(db)).toBe(e0 + 2);
    expect(await svc.removeMember(actor, group, bob.id)).toEqual({
      ok: true,
      value: { removed: false },
    });
    expect(await policyEpoch(db)).toBe(e0 + 2);

    expect(audit.adminEvents.map((e) => e.action)).toEqual([
      'group.add_member',
      'group.remove_member',
    ]);
    expect(audit.adminEvents[0]).toMatchObject({
      targetLabel: 'ops',
      diff: { before: null, after: { userId: bob.id, username: 'bob' } },
    });
  });

  it('refuses unknown groups and users when changing membership', async () => {
    const { actor, user: admin } = await seedAdmin(db);
    const group = await seedGroup(db, 'ops');
    expect(await svc.addMember(actor, group, newId<UserId>())).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(await svc.addMember(actor, newId<GroupId>(), admin.id)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(await svc.addMember(actor, 'garbage', 'garbage')).toMatchObject({ ok: false });
  });

  it('survives concurrent additions of the same member', async () => {
    const { actor } = await seedAdmin(db);
    const bob = await seedUser(db, { username: 'bob' });
    const group = await seedGroup(db, 'ops');
    const results = await Promise.all([
      svc.addMember(actor, group, bob.id),
      svc.addMember(actor, group, bob.id),
      svc.addMember(actor, group, bob.id),
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results.filter((r) => r.ok && r.value.added)).toHaveLength(1);
    expect(await db.select().from(groupMembers)).toHaveLength(1);
  });

  it('deletes the group grants explicitly, cascades memberships and bumps the epoch', async () => {
    const { actor } = await seedAdmin(db);
    const bob = await seedUser(db, { username: 'bob' });
    const group = await seedGroup(db, 'ops');
    const keep = await seedGroup(db, 'keep');
    await addMember(db, group, bob.id);
    const instance = await seedInstance(db, 'pve-main');
    await db.insert(grants).values([
      { id: newId<GrantId>(), instanceId: instance, groupId: group },
      { id: newId<GrantId>(), instanceId: instance, groupId: group, maxRisk: 'read' },
      { id: newId<GrantId>(), instanceId: instance, groupId: keep },
    ]);
    const e0 = await policyEpoch(db);

    expect(await svc.deleteGroup(actor, group)).toEqual({
      ok: true,
      value: { deletedGrants: 2, removedMembers: 1 },
    });
    expect(await db.select().from(userGroups).where(eq(userGroups.id, group))).toHaveLength(0);
    expect(await db.select().from(groupMembers)).toHaveLength(0);
    const left = await db.select().from(grants);
    expect(left).toHaveLength(1);
    expect(left[0]!.groupId).toBe(keep);
    expect(await policyEpoch(db)).toBe(e0 + 1);
    expect(audit.adminEvents[0]).toMatchObject({
      action: 'group.delete',
      targetLabel: 'ops',
      diff: { before: { name: 'ops', removedMembers: 1, deletedGrants: 2 }, after: null },
    });
    expect(await svc.deleteGroup(actor, group)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
  });

  it('lists groups with member and grant counts and returns members on get', async () => {
    const { actor } = await seedAdmin(db);
    const bob = await seedUser(db, { username: 'bob' });
    const amy = await seedUser(db, { username: 'amy', status: 'disabled' });
    const ops = await seedGroup(db, 'ops');
    await seedGroup(db, 'empty');
    await addMember(db, ops, bob.id);
    await addMember(db, ops, amy.id);
    const instance = await seedInstance(db, 'pve-main');
    await db.insert(grants).values({ id: newId<GrantId>(), instanceId: instance, groupId: ops });

    const list = await svc.listGroups(actor);
    expect(list.ok && list.value.map((g) => [g.name, g.memberCount, g.grantCount])).toEqual([
      ['empty', 0, 0],
      ['ops', 2, 1],
    ]);

    const one = await svc.getGroup(actor, ops);
    expect(one.ok && one.value.members.map((m) => [m.username, m.status])).toEqual([
      ['amy', 'disabled'],
      ['bob', 'active'],
    ]);
    expect(await svc.getGroup(actor, newId<GroupId>())).toMatchObject({ ok: false });
  });

  describe('membership in a group that holds grants', () => {
    async function groupWithGrants(
      grantsOf: (instance: InstanceId, group: GroupId) => (typeof grants.$inferInsert)[],
    ) {
      const group = await seedGroup(db, 'ops');
      const main = await seedInstance(db, 'pve-main');
      const lab = await seedInstance(db, 'pve-lab');
      await db.insert(grants).values([...grantsOf(main, group), ...grantsOf(lab, group)]);
      return { group, main, lab };
    }

    it('needs re-authentication when the grants reach write level and reports the access', async () => {
      const { actor } = await seedAdmin(db);
      const bob = await seedUser(db, { username: 'bob' });
      const { group, main, lab } = await groupWithGrants((instance, groupId) => [
        { id: newId<GrantId>(), instanceId: instance, groupId, maxRisk: 'read' },
      ]);
      // Write access on one instance via a tool grant, destructive on the other via a whole-instance one.
      await db.insert(grants).values([
        { id: newId<GrantId>(), instanceId: main, groupId: group, toolName: 'pve_vm_start' },
        { id: newId<GrantId>(), instanceId: lab, groupId: group },
      ]);

      const refused = await svc.addMember(actor, group, bob.id);
      expect(refused).toMatchObject({
        ok: false,
        error: {
          code: 'reauth_required',
          details: {
            reason: 'group_grants',
            access: {
              highestRisk: 'destructive',
              requiresReauth: true,
              instances: [
                { instanceId: lab, slug: 'pve-lab', highestRisk: 'destructive' },
                { instanceId: main, slug: 'pve-main', highestRisk: 'write' },
              ],
            },
          },
        },
      });
      expect(await db.select().from(groupMembers)).toHaveLength(0);
      expect(audit.adminEvents).toHaveLength(0);

      const added = await svc.addMember(actor, group, bob.id, true);
      expect(added).toMatchObject({
        ok: true,
        value: { added: true, access: { highestRisk: 'destructive' } },
      });
      expect(audit.adminEvents.map((e) => e.action)).toEqual(['group.add_member']);
      expect(await svc.previewMembership(actor, group)).toMatchObject({
        ok: true,
        value: { highestRisk: 'destructive', requiresReauth: true },
      });
    });

    it('does not need re-authentication for read-only grants or for expired and deleted ones', async () => {
      const { actor } = await seedAdmin(db);
      const bob = await seedUser(db, { username: 'bob' });
      const { group, main, lab } = await groupWithGrants((instance, groupId) => [
        { id: newId<GrantId>(), instanceId: instance, groupId, maxRisk: 'read' },
      ]);
      await db.insert(grants).values({
        id: newId<GrantId>(),
        instanceId: main,
        groupId: group,
        expiresAt: new Date(Date.now() - 60_000),
      });
      await db.update(instances).set({ deletedAt: new Date() }).where(eq(instances.id, lab));
      await db.insert(grants).values({ id: newId<GrantId>(), instanceId: lab, groupId: group });

      expect(await svc.addMember(actor, group, bob.id)).toMatchObject({
        ok: true,
        value: {
          added: true,
          access: {
            highestRisk: 'read',
            requiresReauth: false,
            instances: [{ slug: 'pve-main', highestRisk: 'read' }],
          },
        },
      });
    });

    it('records adding oneself as a self-grant as well', async () => {
      const { actor, user: admin } = await seedAdmin(db);
      const { group } = await groupWithGrants((instance, groupId) => [
        { id: newId<GrantId>(), instanceId: instance, groupId, maxRisk: 'write' },
      ]);
      expect(await svc.addMember(actor, group, admin.id)).toMatchObject({
        ok: false,
        error: { code: 'reauth_required' },
      });
      expect(await svc.addMember(actor, group, admin.id, true)).toMatchObject({ ok: true });
      expect(audit.adminEvents.map((e) => e.action)).toEqual([
        'group.add_member',
        'grant.self_granted',
      ]);
      expect(audit.adminEvents[1]).toMatchObject({
        targetType: 'group',
        targetId: group,
        diff: {
          after: {
            via: 'group_membership',
            highestRisk: 'write',
            instances: [
              { slug: 'pve-lab', highestRisk: 'write' },
              { slug: 'pve-main', highestRisk: 'write' },
            ],
          },
        },
      });
    });
  });

  it('rolls back when the audit store fails', async () => {
    const { actor } = await seedAdmin(db);
    const bob = await seedUser(db, { username: 'bob' });
    const group = await seedGroup(db, 'ops');
    const e0 = await policyEpoch(db);
    const failing = createGroupService({ db, audit: new FailingAuditSink() });
    await expect(failing.addMember(actor, group, bob.id)).rejects.toThrow();
    expect(await db.select().from(groupMembers)).toHaveLength(0);
    expect(await policyEpoch(db)).toBe(e0);
  });
});
