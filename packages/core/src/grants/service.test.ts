import { grants, instanceToolOverrides, instances, type Database } from '@zorma/db';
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
import { createGrantService } from './service.ts';
import type { CreateGrantInput, GrantScope, GrantSubject } from './types.ts';

const IN_ONE_DAY = () => new Date(Date.now() + 86_400_000);
const IN_TWO_DAYS = () => new Date(Date.now() + 2 * 86_400_000);

describe.skipIf(!hasTestDatabase())('grant service (MySQL)', () => {
  let t: TestDatabase;
  let db: Database;
  let audit: MemoryAuditSink;
  let svc: ReturnType<typeof createGrantService>;
  let instance: InstanceId;
  let admin: Awaited<ReturnType<typeof seedAdmin>>;
  let bob: { id: UserId; username: string; role: 'admin' | 'user' };
  let ops: GroupId;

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
    svc = createGrantService({ db, audit });
    instance = await seedInstance(db, 'pve-main');
    admin = await seedAdmin(db);
    bob = await seedUser(db, { username: 'bob' });
    ops = await seedGroup(db, 'ops');
  });

  const userSubject = (): GrantSubject => ({ kind: 'user', userId: bob.id });
  const groupSubject = (): GrantSubject => ({ kind: 'group', groupId: ops });

  /** Full-strength input; individual tests weaken it. */
  const input = (
    subject: GrantSubject,
    scope: GrantScope,
    extra: Partial<CreateGrantInput> = {},
  ): CreateGrantInput => ({
    instanceId: instance,
    subject,
    scope,
    reauthenticated: true,
    confirmSlug: 'pve-main',
    ...extra,
  });

  const grantRows = () => db.select().from(grants);

  describe('authorization', () => {
    it('refuses non-admin and system actors on every operation', async () => {
      const created = await svc.createGrant(
        admin.actor,
        input(userSubject(), { kind: 'instance' }),
      );
      if (!created.ok) throw new Error('setup failed');
      const grantId = created.value.grant.id;
      const e0 = await policyEpoch(db);
      const events = audit.adminEvents.length;

      for (const actor of [actorFor(bob), systemActor('r1')]) {
        const results = [
          await svc.createGrant(actor, input(userSubject(), { kind: 'risk', maxRisk: 'read' })),
          await svc.deleteGrant(actor, grantId),
          await svc.listGrantsForInstance(actor, instance),
          await svc.listGrantsForSubject(actor, userSubject()),
          await svc.previewGrant(actor, {
            instanceId: instance,
            subject: userSubject(),
            scope: { kind: 'instance' },
          }),
        ];
        for (const r of results)
          expect(r).toMatchObject({ ok: false, error: { code: 'forbidden' } });
      }
      expect(await grantRows()).toHaveLength(1);
      expect(await policyEpoch(db)).toBe(e0);
      expect(audit.adminEvents).toHaveLength(events);
    });
  });

  describe('createGrant', () => {
    const scopes: [string, GrantScope][] = [
      ['instance', { kind: 'instance' }],
      ['risk', { kind: 'risk', maxRisk: 'write' }],
      ['tool', { kind: 'tool', toolName: 'pve_vm_start' }],
    ];

    for (const [subjectKind, subject] of [
      ['user', userSubject],
      ['group', groupSubject],
    ] as const) {
      for (const [scopeKind, scope] of scopes) {
        it(`creates a ${scopeKind} grant for a ${subjectKind} and treats a duplicate as an expiry update`, async () => {
          const e0 = await policyEpoch(db);
          const first = await svc.createGrant(admin.actor, input(subject(), scope));
          expect(first).toMatchObject({ ok: true, value: { created: true } });
          expect(await policyEpoch(db)).toBe(e0 + 1);
          expect(await grantRows()).toHaveLength(1);

          const expiry = IN_ONE_DAY();
          const dup = await svc.createGrant(
            admin.actor,
            input(subject(), scope, { expiresAt: expiry }),
          );
          // Shortening from "never" to a date is a restriction: no confirmations needed, but the
          // call still succeeds and the row is updated, never duplicated.
          expect(dup).toMatchObject({ ok: true, value: { created: false } });
          const rows = await grantRows();
          expect(rows).toHaveLength(1);
          expect(rows[0]!.expiresAt?.getTime()).toBe(expiry.getTime());
          expect(rows[0]!.id).toBe(first.ok && first.value.grant.id);
          expect(await policyEpoch(db)).toBe(e0 + 2);

          // Same expiry again: nothing changes.
          const same = await svc.createGrant(
            admin.actor,
            input(subject(), scope, { expiresAt: expiry }),
          );
          expect(same).toMatchObject({ ok: true, value: { created: false } });
          expect(await policyEpoch(db)).toBe(e0 + 2);
          expect(audit.adminEvents.map((e) => e.action)).toEqual([
            'grant.create',
            'grant.update_expiry',
          ]);
        });
      }
    }

    it('keeps different scopes of the same subject apart', async () => {
      await svc.createGrant(admin.actor, input(userSubject(), { kind: 'instance' }));
      await svc.createGrant(admin.actor, input(userSubject(), { kind: 'risk', maxRisk: 'read' }));
      await svc.createGrant(admin.actor, input(userSubject(), { kind: 'risk', maxRisk: 'write' }));
      await svc.createGrant(
        admin.actor,
        input(userSubject(), { kind: 'tool', toolName: 'pve_vm_list' }),
      );
      await svc.createGrant(
        admin.actor,
        input(userSubject(), { kind: 'tool', toolName: 'pve_vm_start' }),
      );
      await svc.createGrant(admin.actor, input(groupSubject(), { kind: 'instance' }));
      expect(await grantRows()).toHaveLength(6);
    });

    it('creates exactly one row when the same grant is requested concurrently', async () => {
      for (const scope of [
        { kind: 'instance' },
        { kind: 'risk', maxRisk: 'read' },
        { kind: 'tool', toolName: 'pve_vm_list' },
      ] as GrantScope[]) {
        await db.delete(grants);
        const results = await Promise.all(
          [1, 2, 3, 4].map(() => svc.createGrant(admin.actor, input(userSubject(), scope))),
        );
        expect(results.every((r) => r.ok)).toBe(true);
        expect(results.filter((r) => r.ok && r.value.created)).toHaveLength(1);
        expect(await grantRows()).toHaveLength(1);
      }
    });

    it('stores who created the grant and the expiry', async () => {
      const expiry = IN_ONE_DAY();
      const res = await svc.createGrant(
        admin.actor,
        input(userSubject(), { kind: 'risk', maxRisk: 'read' }, { expiresAt: expiry }),
      );
      expect(res).toMatchObject({
        ok: true,
        value: {
          created: true,
          grant: {
            instanceSlug: 'pve-main',
            subject: { kind: 'user', username: 'bob' },
            scope: { kind: 'risk', maxRisk: 'read' },
            expired: false,
          },
        },
      });
      const [row] = await grantRows();
      expect(row).toMatchObject({ createdBy: admin.user.id, userId: bob.id, groupId: null });
      expect(row!.expiresAt?.getTime()).toBe(expiry.getTime());
    });

    it('requires an existing tool of the instance connector', async () => {
      const bad = async (toolName: string, id = instance) =>
        svc.createGrant(admin.actor, {
          ...input(userSubject(), { kind: 'tool', toolName }),
          instanceId: id,
        });
      expect(await bad('pve_nope')).toMatchObject({
        ok: false,
        error: { code: 'validation_failed' },
      });
      expect(await bad('pve_removed')).toMatchObject({
        ok: false,
        error: { code: 'validation_failed' },
      });
      // A tool of another connector does not count.
      expect(await bad('other_tool')).toMatchObject({
        ok: false,
        error: { code: 'validation_failed' },
      });
      const other = await seedInstance(db, 'other-one', { connector: 'other' });
      expect(await bad('other_tool', other)).toMatchObject({ ok: true });
      expect(await bad('pve_vm_list', other)).toMatchObject({ ok: false });
      expect(await grantRows()).toHaveLength(1);
    });

    it('refuses unknown or deleted instances, unknown subjects and bad input', async () => {
      const scope: GrantScope = { kind: 'risk', maxRisk: 'read' };
      const gone = await seedInstance(db, 'pve-gone', { deleted: true });
      expect(
        await svc.createGrant(admin.actor, { ...input(userSubject(), scope), instanceId: gone }),
      ).toMatchObject({ ok: false, error: { code: 'not_found' } });
      expect(
        await svc.createGrant(admin.actor, {
          ...input(userSubject(), scope),
          instanceId: newId<InstanceId>(),
        }),
      ).toMatchObject({ ok: false, error: { code: 'not_found' } });
      expect(
        await svc.createGrant(admin.actor, input({ kind: 'user', userId: newId<UserId>() }, scope)),
      ).toMatchObject({ ok: false, error: { code: 'not_found' } });
      expect(
        await svc.createGrant(
          admin.actor,
          input({ kind: 'group', groupId: newId<GroupId>() }, scope),
        ),
      ).toMatchObject({ ok: false, error: { code: 'not_found' } });
      expect(
        await svc.createGrant(
          admin.actor,
          input(userSubject(), { kind: 'risk', maxRisk: 'root' as never }),
        ),
      ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
      expect(
        await svc.createGrant(admin.actor, input({ kind: 'user' } as never, scope)),
      ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
      expect(
        await svc.createGrant(
          admin.actor,
          input(userSubject(), scope, { expiresAt: new Date(Date.now() - 1000) }),
        ),
      ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
      expect(await grantRows()).toHaveLength(0);
    });

    it('rolls back and records nothing when the audit store fails', async () => {
      const e0 = await policyEpoch(db);
      const failing = createGrantService({ db, audit: new FailingAuditSink() });
      await expect(
        failing.createGrant(admin.actor, input(userSubject(), { kind: 'risk', maxRisk: 'read' })),
      ).rejects.toThrow('audit store unavailable');
      expect(await grantRows()).toHaveLength(0);
      expect(await policyEpoch(db)).toBe(e0);
    });
  });

  describe('re-authentication and slug confirmation', () => {
    const weak = { reauthenticated: false, confirmSlug: undefined };

    it('does not need either for read-level grants', async () => {
      for (const scope of [
        { kind: 'risk', maxRisk: 'read' },
        { kind: 'tool', toolName: 'pve_vm_list' },
      ] as GrantScope[]) {
        expect(await svc.createGrant(admin.actor, input(userSubject(), scope, weak))).toMatchObject(
          {
            ok: true,
          },
        );
      }
    });

    it('needs re-authentication for write risk, write tools and whole-instance grants', async () => {
      const e0 = await policyEpoch(db);
      for (const scope of [
        { kind: 'risk', maxRisk: 'write' },
        { kind: 'risk', maxRisk: 'destructive' },
        { kind: 'tool', toolName: 'pve_vm_start' },
        { kind: 'tool', toolName: 'pve_vm_delete' },
        { kind: 'instance' },
      ] as GrantScope[]) {
        expect(
          await svc.createGrant(
            admin.actor,
            input(userSubject(), scope, { reauthenticated: false }),
          ),
        ).toMatchObject({ ok: false, error: { code: 'reauth_required' } });
      }
      expect(await grantRows()).toHaveLength(0);
      expect(await policyEpoch(db)).toBe(e0);
      expect(audit.adminEvents).toHaveLength(0);
    });

    it('needs the instance slug when destructive tools become reachable', async () => {
      for (const scope of [
        { kind: 'risk', maxRisk: 'destructive' },
        { kind: 'tool', toolName: 'pve_vm_delete' },
        { kind: 'instance' },
      ] as GrantScope[]) {
        for (const confirmSlug of [undefined, '', 'pve-other', 'PVE-MAIN']) {
          expect(
            await svc.createGrant(admin.actor, input(userSubject(), scope, { confirmSlug })),
          ).toMatchObject({ ok: false, error: { details: { reason: 'confirm_slug' } } });
        }
        expect(
          await svc.createGrant(
            admin.actor,
            input(userSubject(), scope, { confirmSlug: 'pve-main' }),
          ),
        ).toMatchObject({ ok: true });
      }
    });

    it('does not need the slug for write-level grants', async () => {
      for (const scope of [
        { kind: 'risk', maxRisk: 'write' },
        { kind: 'tool', toolName: 'pve_vm_start' },
      ] as GrantScope[]) {
        expect(
          await svc.createGrant(
            admin.actor,
            input(userSubject(), scope, { confirmSlug: undefined }),
          ),
        ).toMatchObject({ ok: true });
      }
    });

    it('treats re-granting a destructive scope as a new grant only when access is extended', async () => {
      const scope: GrantScope = { kind: 'risk', maxRisk: 'destructive' };
      const soon = IN_ONE_DAY();
      await svc.createGrant(admin.actor, input(userSubject(), scope, { expiresAt: soon }));

      // Extending (later date, or never) adds access: confirmations required.
      for (const expiresAt of [IN_TWO_DAYS(), null]) {
        expect(
          await svc.createGrant(admin.actor, input(userSubject(), scope, { expiresAt, ...weak })),
        ).toMatchObject({ ok: false });
      }
      // Shortening or keeping the same expiry only restricts: allowed without them.
      const sooner = new Date(soon.getTime() - 3_600_000);
      expect(
        await svc.createGrant(
          admin.actor,
          input(userSubject(), scope, { expiresAt: sooner, ...weak }),
        ),
      ).toMatchObject({ ok: true, value: { created: false } });
      // Extending with the confirmations works.
      expect(
        await svc.createGrant(
          admin.actor,
          input(userSubject(), scope, { expiresAt: IN_TWO_DAYS() }),
        ),
      ).toMatchObject({ ok: true, value: { created: false } });
    });

    it('treats an expired grant as new access when it is renewed', async () => {
      const scope: GrantScope = { kind: 'risk', maxRisk: 'write' };
      await db.insert(grants).values({
        id: newId<GrantId>(),
        instanceId: instance,
        userId: bob.id,
        maxRisk: 'write',
        expiresAt: new Date(Date.now() - 60_000),
      });
      expect(
        await svc.createGrant(
          admin.actor,
          input(userSubject(), scope, { expiresAt: IN_ONE_DAY(), reauthenticated: false }),
        ),
      ).toMatchObject({ ok: false, error: { code: 'reauth_required' } });
      expect(
        await svc.createGrant(
          admin.actor,
          input(userSubject(), scope, { expiresAt: IN_ONE_DAY() }),
        ),
      ).toMatchObject({ ok: true, value: { created: false, grant: { expired: false } } });
    });
  });

  describe('self-grants', () => {
    it('are allowed and recorded as grant.self_granted', async () => {
      const res = await svc.createGrant(
        admin.actor,
        input({ kind: 'user', userId: admin.user.id }, { kind: 'risk', maxRisk: 'read' }),
      );
      expect(res).toMatchObject({ ok: true, value: { created: true } });
      expect(audit.adminEvents).toHaveLength(1);
      expect(audit.adminEvents[0]).toMatchObject({
        action: 'grant.self_granted',
        targetType: 'grant',
        actor: { userId: admin.user.id },
        diff: {
          before: null,
          after: {
            instance: 'pve-main',
            subject: { kind: 'user', username: 'root' },
            scope: { kind: 'risk', maxRisk: 'read' },
          },
        },
      });
    });

    it('include grants to a group the admin belongs to', async () => {
      await addMember(db, ops, admin.user.id);
      await svc.createGrant(admin.actor, input(groupSubject(), { kind: 'instance' }));
      expect(audit.adminEvents.map((e) => e.action)).toEqual(['grant.self_granted']);
    });

    it('are not flagged for grants to others, and still need the confirmations', async () => {
      await svc.createGrant(admin.actor, input(userSubject(), { kind: 'risk', maxRisk: 'read' }));
      expect(audit.adminEvents.map((e) => e.action)).toEqual(['grant.create']);
      expect(
        await svc.createGrant(
          admin.actor,
          input(
            { kind: 'user', userId: admin.user.id },
            { kind: 'instance' },
            { reauthenticated: false },
          ),
        ),
      ).toMatchObject({ ok: false, error: { code: 'reauth_required' } });
    });
  });

  describe('deleteGrant', () => {
    it('removes the grant, bumps the epoch and records what was removed', async () => {
      const created = await svc.createGrant(
        admin.actor,
        input(groupSubject(), { kind: 'tool', toolName: 'pve_vm_list' }),
      );
      if (!created.ok) throw new Error('setup failed');
      const e0 = await policyEpoch(db);
      audit.adminEvents.length = 0;

      expect(await svc.deleteGrant(admin.actor, created.value.grant.id)).toEqual({
        ok: true,
        value: undefined,
      });
      expect(await grantRows()).toHaveLength(0);
      expect(await policyEpoch(db)).toBe(e0 + 1);
      expect(audit.adminEvents[0]).toMatchObject({
        action: 'grant.delete',
        targetId: created.value.grant.id,
        diff: {
          before: {
            instance: 'pve-main',
            subject: { kind: 'group', name: 'ops' },
            scope: { kind: 'tool', toolName: 'pve_vm_list' },
          },
          after: null,
        },
      });
      expect(await svc.deleteGrant(admin.actor, created.value.grant.id)).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
      expect(await svc.deleteGrant(admin.actor, 'garbage')).toMatchObject({ ok: false });
    });
  });

  describe('listing', () => {
    it('lists grants of an instance with subject names and group member counts', async () => {
      const carol = await seedUser(db, { username: 'carol' });
      await addMember(db, ops, bob.id);
      await addMember(db, ops, carol.id);
      await svc.createGrant(admin.actor, input(groupSubject(), { kind: 'risk', maxRisk: 'read' }));
      await svc.createGrant(
        admin.actor,
        input(userSubject(), { kind: 'tool', toolName: 'pve_vm_list' }),
      );
      await svc.createGrant(admin.actor, input(userSubject(), { kind: 'instance' }));
      const other = await seedInstance(db, 'pve-other');
      await svc.createGrant(admin.actor, {
        ...input(userSubject(), { kind: 'risk', maxRisk: 'read' }),
        instanceId: other,
      });

      const res = await svc.listGrantsForInstance(admin.actor, instance);
      expect(res.ok && res.value.map((g) => [g.subject.kind, g.scope.kind])).toEqual([
        ['group', 'risk'],
        ['user', 'instance'],
        ['user', 'tool'],
      ]);
      expect(res.ok && res.value[0]!.subject).toMatchObject({
        kind: 'group',
        name: 'ops',
        memberCount: 2,
      });
      expect(res.ok && res.value[1]!.subject).toMatchObject({ kind: 'user', username: 'bob' });

      const mine = await svc.listGrantsForSubject(admin.actor, userSubject());
      expect(mine.ok && mine.value.map((g) => g.instanceSlug)).toEqual([
        'pve-main',
        'pve-main',
        'pve-other',
      ]);
      const groupGrants = await svc.listGrantsForSubject(admin.actor, groupSubject());
      expect(groupGrants.ok && groupGrants.value).toHaveLength(1);
      expect(await svc.listGrantsForInstance(admin.actor, newId<InstanceId>())).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
    });

    it('flags expired grants', async () => {
      await db.insert(grants).values({
        id: newId<GrantId>(),
        instanceId: instance,
        userId: bob.id,
        expiresAt: new Date(Date.now() - 1000),
      });
      const res = await svc.listGrantsForInstance(admin.actor, instance);
      expect(res).toMatchObject({ ok: true, value: [{ expired: true }] });
    });
  });

  describe('previewGrant', () => {
    const preview = (subject: GrantSubject, scope: GrantScope, id: InstanceId = instance) =>
      svc.previewGrant(admin.actor, { instanceId: id, subject, scope });

    it('counts the tools each scope covers', async () => {
      expect(await preview(userSubject(), { kind: 'instance' })).toMatchObject({
        ok: true,
        value: {
          toolsByRisk: { read: 3, write: 2, destructive: 1 },
          totalTools: 6,
          disabledTools: 0,
          cappedTools: 0,
          instanceMaxRisk: 'destructive',
          affectedUsers: 1,
          requiresReauth: true,
          requiresSlugConfirmation: true,
        },
      });
      expect(await preview(userSubject(), { kind: 'risk', maxRisk: 'read' })).toMatchObject({
        value: {
          toolsByRisk: { read: 3, write: 0, destructive: 0 },
          requiresReauth: false,
          requiresSlugConfirmation: false,
        },
      });
      expect(await preview(userSubject(), { kind: 'risk', maxRisk: 'write' })).toMatchObject({
        value: {
          toolsByRisk: { read: 3, write: 2, destructive: 0 },
          requiresReauth: true,
          requiresSlugConfirmation: false,
        },
      });
      expect(
        await preview(userSubject(), { kind: 'tool', toolName: 'pve_vm_delete' }),
      ).toMatchObject({
        value: {
          toolsByRisk: { read: 0, write: 0, destructive: 1 },
          requiresReauth: true,
          requiresSlugConfirmation: true,
        },
      });
    });

    it('leaves out tools switched off on the instance and tools above the instance cap', async () => {
      await db.insert(instanceToolOverrides).values([
        { instanceId: instance, toolName: 'pve_vm_list', enabled: false },
        { instanceId: instance, toolName: 'pve_vm_stop', enabled: false },
        { instanceId: instance, toolName: 'pve_vm_start', enabled: true },
      ]);
      expect(await preview(userSubject(), { kind: 'instance' })).toMatchObject({
        value: { toolsByRisk: { read: 2, write: 1, destructive: 1 }, disabledTools: 2 },
      });
      expect(await preview(userSubject(), { kind: 'tool', toolName: 'pve_vm_list' })).toMatchObject(
        {
          value: { totalTools: 0, disabledTools: 1 },
        },
      );

      await db.update(instances).set({ maxRisk: 'write' }).where(eq(instances.id, instance));
      expect(await preview(userSubject(), { kind: 'instance' })).toMatchObject({
        value: {
          toolsByRisk: { read: 2, write: 1, destructive: 0 },
          disabledTools: 2,
          cappedTools: 1,
          instanceMaxRisk: 'write',
        },
      });
    });

    it('counts affected users: active group members only', async () => {
      const carol = await seedUser(db, { username: 'carol' });
      const off = await seedUser(db, { username: 'off', status: 'disabled' });
      for (const u of [bob, carol, off]) await addMember(db, ops, u.id);
      expect(await preview(groupSubject(), { kind: 'instance' })).toMatchObject({
        value: { affectedUsers: 2 },
      });
      expect(await preview({ kind: 'user', userId: off.id }, { kind: 'instance' })).toMatchObject({
        value: { affectedUsers: 0 },
      });
    });

    it('validates its input and writes nothing', async () => {
      const e0 = await policyEpoch(db);
      expect(await preview(userSubject(), { kind: 'tool', toolName: 'nope' })).toMatchObject({
        ok: false,
        error: { code: 'validation_failed' },
      });
      expect(await preview(userSubject(), { kind: 'instance' }, newId<InstanceId>())).toMatchObject(
        {
          ok: false,
          error: { code: 'not_found' },
        },
      );
      expect(
        await preview({ kind: 'group', groupId: newId<GroupId>() }, { kind: 'instance' }),
      ).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
      expect(await policyEpoch(db)).toBe(e0);
      expect(audit.adminEvents).toHaveLength(0);
    });
  });
});
