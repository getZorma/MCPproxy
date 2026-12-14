import { bumpPolicyEpoch, groupMembers } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import type { ApiTokenId, GroupId, InstanceId, Risk, UserId } from '@zorma/shared';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MINUTE, SECOND } from './clock.ts';
import {
  createDbPolicyEngine,
  explainAccess,
  loadUserInstanceGrants,
  userInstanceGrantsQuery,
} from './policy-engine.ts';
import type { Principal } from './principal.ts';
import {
  addGrant,
  CONNECTOR,
  createGroup,
  createInstance,
  createUser,
  policyEpoch,
  seedConnector,
  setToolOverride,
  testClock,
} from './test-helpers.ts';

const TOOLS: { name: string; risk: Risk; removed?: boolean }[] = [
  { name: 'guest_list', risk: 'read' },
  { name: 'guest_start', risk: 'write' },
  { name: 'guest_delete', risk: 'destructive' },
  { name: 'old_tool', risk: 'read', removed: true },
];

describe.skipIf(!hasTestDatabase())('DB policy engine (MySQL)', () => {
  let t: TestDatabase;
  const clock = testClock();

  beforeAll(async () => {
    t = await createTestDatabase();
    await seedConnector(t.db, TOOLS);
  });

  afterAll(async () => {
    await t?.drop();
  });

  async function principal(userId: UserId, overrides: Partial<Principal> = {}): Promise<Principal> {
    return {
      userId,
      username: 'u',
      role: 'user',
      tokenId: '0190b2c4-0000-7000-8000-000000000000' as ApiTokenId,
      tokenMaxRisk: null,
      tokenInstanceIds: null,
      policyEpoch: await policyEpoch(t.db),
      ...overrides,
    };
  }

  const engine = () => createDbPolicyEngine(t.db, { now: clock.now });
  const tool = (name: string) => TOOLS.find((x) => x.name === name)!;

  describe('grant loading', () => {
    it('unions direct and group grants and drops expired ones', async () => {
      const user = await createUser(t.db);
      const other = await createUser(t.db);
      const inst = await createInstance(t.db);
      const otherInst = await createInstance(t.db);
      const g1 = await createGroup(t.db, `g1-${user}`, [user]);
      const g2 = await createGroup(t.db, `g2-${user}`, [user, other]);
      const g3 = await createGroup(t.db, `g3-${user}`, [other]);

      const direct = await addGrant(t.db, { instanceId: inst, userId: user, maxRisk: 'read' });
      const viaG1 = await addGrant(t.db, {
        instanceId: inst,
        groupId: g1,
        toolName: 'guest_start',
      });
      const viaG2 = await addGrant(t.db, { instanceId: inst, groupId: g2 });
      await addGrant(t.db, { instanceId: inst, groupId: g3 }); // not a member
      await addGrant(t.db, { instanceId: otherInst, userId: user }); // other instance
      await addGrant(t.db, {
        instanceId: inst,
        userId: user,
        toolName: 'guest_delete',
        expiresAt: new Date(clock.current().getTime() - SECOND),
      });
      const future = await addGrant(t.db, {
        instanceId: inst,
        groupId: g1,
        maxRisk: 'destructive',
        expiresAt: new Date(clock.current().getTime() + MINUTE),
      });

      const loaded = await loadUserInstanceGrants(t.db, user, inst, clock.current());
      const byId = new Map(loaded.map((g) => [g.id, g]));
      expect([...byId.keys()].sort()).toEqual([direct, viaG1, viaG2, future].sort());
      expect(byId.get(direct)!.via).toEqual({ kind: 'direct' });
      expect(byId.get(viaG1)!).toMatchObject({
        via: { kind: 'group', groupId: g1 },
        toolName: 'guest_start',
        maxRisk: null,
      });
      expect(byId.get(future)!.expiresAt).toEqual(new Date(clock.current().getTime() + MINUTE));
    });

    it('serves both branches from the covering indexes', async () => {
      const user = await createUser(t.db);
      const inst = await createInstance(t.db);
      const query = userInstanceGrantsQuery(t.db, user, inst, clock.current()).toSQL();
      const [plan] = (await t.pool.query(`EXPLAIN ${query.sql}`, query.params)) as unknown as [
        { table: string | null; key: string | null; Extra: string | null }[],
      ];
      const steps = plan.filter((r) => r.table).map((r) => [r.table, r.key]);
      expect(steps).toEqual([
        ['group_members', 'ix_gm_user'],
        ['grants', 'ix_grants_group'],
        ['grants', 'ix_grants_user'],
      ]);
      for (const row of plan.filter((r) => r.table)) expect(row.Extra).toContain('Using index');
    });
  });

  // Table-driven end-to-end cases through MySQL: each row builds fresh users, groups and
  // instances so rows cannot influence each other.
  type Case = {
    name: string;
    instance?: { enabled?: boolean; maxRisk?: Risk; deleted?: boolean };
    grants: {
      via: 'direct' | 'group';
      scope: 'instance' | { risk: Risk } | { tool: string };
      expired?: boolean;
    }[];
    overrides?: Record<string, boolean>;
    token?: { maxRisk?: Risk; allowList?: 'includes' | 'excludes' };
    /** `null` = forInstance returns null (same 404). Otherwise the allowed tools. */
    expected: string[] | null;
  };

  const cases: Case[] = [
    { name: 'no grants', grants: [], expected: null },
    {
      name: 'direct whole instance',
      grants: [{ via: 'direct', scope: 'instance' }],
      expected: ['guest_delete', 'guest_list', 'guest_start'],
    },
    {
      name: 'group whole instance',
      grants: [{ via: 'group', scope: 'instance' }],
      expected: ['guest_delete', 'guest_list', 'guest_start'],
    },
    {
      name: 'direct risk read',
      grants: [{ via: 'direct', scope: { risk: 'read' } }],
      expected: ['guest_list'],
    },
    {
      name: 'group risk write',
      grants: [{ via: 'group', scope: { risk: 'write' } }],
      expected: ['guest_list', 'guest_start'],
    },
    {
      name: 'direct single tool',
      grants: [{ via: 'direct', scope: { tool: 'guest_delete' } }],
      expected: ['guest_delete'],
    },
    {
      name: 'group single tool',
      grants: [{ via: 'group', scope: { tool: 'guest_start' } }],
      expected: ['guest_start'],
    },
    {
      name: 'union of direct read and group tool',
      grants: [
        { via: 'direct', scope: { risk: 'read' } },
        { via: 'group', scope: { tool: 'guest_delete' } },
      ],
      expected: ['guest_delete', 'guest_list'],
    },
    {
      name: 'only expired grants → 404',
      grants: [
        { via: 'direct', scope: 'instance', expired: true },
        { via: 'group', scope: 'instance', expired: true },
      ],
      expected: null,
    },
    {
      name: 'expired direct, valid group',
      grants: [
        { via: 'direct', scope: 'instance', expired: true },
        { via: 'group', scope: { risk: 'read' } },
      ],
      expected: ['guest_list'],
    },
    {
      name: 'instance max_risk read caps whole-instance grant',
      instance: { maxRisk: 'read' },
      grants: [{ via: 'direct', scope: 'instance' }],
      expected: ['guest_list'],
    },
    {
      name: 'instance max_risk write caps tool grant',
      instance: { maxRisk: 'write' },
      grants: [{ via: 'group', scope: { tool: 'guest_delete' } }],
      expected: [],
    },
    {
      name: 'token max_risk read',
      token: { maxRisk: 'read' },
      grants: [{ via: 'direct', scope: 'instance' }],
      expected: ['guest_list'],
    },
    {
      name: 'token max_risk write and instance max_risk read',
      token: { maxRisk: 'write' },
      instance: { maxRisk: 'read' },
      grants: [{ via: 'group', scope: 'instance' }],
      expected: ['guest_list'],
    },
    {
      name: 'tool disabled on instance',
      overrides: { guest_start: false },
      grants: [{ via: 'direct', scope: 'instance' }],
      expected: ['guest_delete', 'guest_list'],
    },
    {
      name: 'tool explicitly enabled',
      overrides: { guest_start: true },
      grants: [{ via: 'direct', scope: { tool: 'guest_start' } }],
      expected: ['guest_start'],
    },
    {
      name: 'only granted tool disabled still sees instance',
      overrides: { guest_start: false },
      grants: [{ via: 'direct', scope: { tool: 'guest_start' } }],
      expected: [],
    },
    {
      name: 'token allow-list includes instance',
      token: { allowList: 'includes' },
      grants: [{ via: 'direct', scope: 'instance' }],
      expected: ['guest_delete', 'guest_list', 'guest_start'],
    },
    {
      name: 'token allow-list excludes instance → 404',
      token: { allowList: 'excludes' },
      grants: [{ via: 'direct', scope: 'instance' }],
      expected: null,
    },
    {
      name: 'disabled instance → 404',
      instance: { enabled: false },
      grants: [{ via: 'direct', scope: 'instance' }],
      expected: null,
    },
    {
      name: 'deleted instance → 404',
      instance: { deleted: true },
      grants: [{ via: 'group', scope: 'instance' }],
      expected: null,
    },
  ];

  it.each(cases)('$name', async (c) => {
    const user = await createUser(t.db);
    const group = await createGroup(t.db, `grp-${user}`, [user]);
    const inst = await createInstance(t.db, c.instance);
    const otherInst = await createInstance(t.db);
    const grantIds: Record<string, string[]> = {};
    for (const g of c.grants) {
      const id = await addGrant(t.db, {
        instanceId: inst,
        ...(g.via === 'direct' ? { userId: user } : { groupId: group }),
        ...(g.scope === 'instance'
          ? {}
          : 'risk' in g.scope
            ? { maxRisk: g.scope.risk }
            : { toolName: g.scope.tool }),
        ...(g.expired ? { expiresAt: new Date(clock.current().getTime() - SECOND) } : {}),
      });
      if (!g.expired) {
        for (const tl of TOOLS) (grantIds[tl.name] ??= []).push(id);
      }
    }
    for (const [name, enabled] of Object.entries(c.overrides ?? {})) {
      await setToolOverride(t.db, inst, name, enabled);
    }
    const p = await principal(user, {
      tokenMaxRisk: c.token?.maxRisk ?? null,
      tokenInstanceIds:
        c.token?.allowList === 'includes'
          ? [otherInst, inst]
          : c.token?.allowList === 'excludes'
            ? [otherInst]
            : null,
    });
    const policy = await engine().forInstance(p, inst);
    if (c.expected === null) {
      expect(policy).toBeNull();
      return;
    }
    expect(policy).not.toBeNull();
    const allowed = TOOLS.filter((x) => !x.removed)
      .filter((x) => policy!.allows(x))
      .map((x) => x.name)
      .sort();
    expect(allowed).toEqual(c.expected);
    for (const name of allowed) {
      const decision = policy!.decide(tool(name));
      expect(decision.matchedGrantIds.length).toBeGreaterThan(0);
    }
  });

  describe('caching', () => {
    let user: UserId;
    let inst: InstanceId;
    let group: GroupId;

    beforeEach(async () => {
      user = await createUser(t.db);
      inst = await createInstance(t.db);
      group = await createGroup(t.db, `cache-${user}`, [user]);
    });

    it('serves from cache within an epoch and reloads when the principal has a newer epoch', async () => {
      const e = engine();
      await addGrant(t.db, { instanceId: inst, userId: user, maxRisk: 'read' });
      const p1 = await principal(user);
      expect((await e.forInstance(p1, inst))!.allows(tool('guest_start'))).toBe(false);
      expect(e.cacheSize).toBe(1);

      // A write without an epoch bump is invisible until the TTL backstop.
      await addGrant(t.db, { instanceId: inst, groupId: group, toolName: 'guest_start' });
      expect((await e.forInstance(p1, inst))!.allows(tool('guest_start'))).toBe(false);

      await bumpPolicyEpoch(t.db);
      const p2 = await principal(user);
      expect((await e.forInstance(p2, inst))!.allows(tool('guest_start'))).toBe(true);
      // An older principal does not evict the newer entry.
      expect((await e.forInstance(p1, inst))!.allows(tool('guest_start'))).toBe(true);
    });

    it('reloads after the TTL backstop', async () => {
      const e = engine();
      const p = await principal(user);
      expect(await e.forInstance(p, inst)).toBeNull();
      await addGrant(t.db, { instanceId: inst, userId: user });
      expect(await e.forInstance(p, inst)).toBeNull();
      clock.advance(31 * SECOND);
      expect(await e.forInstance(p, inst)).not.toBeNull();
    });

    it('sees group membership removal after the epoch bump', async () => {
      const e = engine();
      await addGrant(t.db, { instanceId: inst, groupId: group });
      expect(await e.forInstance(await principal(user), inst)).not.toBeNull();
      await t.db.transaction(async (tx) => {
        await tx
          .delete(groupMembers)
          .where(and(eq(groupMembers.groupId, group), eq(groupMembers.userId, user)));
        await bumpPolicyEpoch(tx);
      });
      expect(await e.forInstance(await principal(user), inst)).toBeNull();
    });

    it('stops honouring a cached grant the moment it expires', async () => {
      const e = engine();
      await addGrant(t.db, {
        instanceId: inst,
        userId: user,
        expiresAt: new Date(clock.current().getTime() + 5 * SECOND),
      });
      const p = await principal(user);
      const policy = await e.forInstance(p, inst);
      expect(policy!.allows(tool('guest_list'))).toBe(true);
      clock.advance(5 * SECOND);
      expect(policy!.allows(tool('guest_list'))).toBe(false);
      expect(await e.forInstance(p, inst)).toBeNull();
    });

    it('applies token caps per principal on cached contexts', async () => {
      const e = engine();
      await addGrant(t.db, { instanceId: inst, userId: user });
      const full = await e.forInstance(await principal(user), inst);
      const capped = await e.forInstance(await principal(user, { tokenMaxRisk: 'read' }), inst);
      expect(full!.allows(tool('guest_delete'))).toBe(true);
      expect(capped!.decide(tool('guest_delete')).denyReason).toBe('token_max_risk');
      expect(await e.forInstance(await principal(user, { tokenInstanceIds: [] }), inst)).toBeNull();
    });

    it('evicts the least recently used entries beyond maxEntries', async () => {
      const e = createDbPolicyEngine(t.db, { now: clock.now, maxEntries: 2 });
      const p = await principal(user);
      for (let i = 0; i < 3; i++) await e.forInstance(p, await createInstance(t.db));
      expect(e.cacheSize).toBe(2);
      e.clear();
      expect(e.cacheSize).toBe(0);
    });

    it('returns null for an unknown instance', async () => {
      expect(
        await engine().forInstance(
          await principal(user),
          '0190b2c4-0000-7000-8000-00000000ffff' as InstanceId,
        ),
      ).toBeNull();
    });
  });

  describe('explainAccess', () => {
    it('lists per instance and tool which grants give access, direct or via which group', async () => {
      const user = await createUser(t.db);
      const ops = await createGroup(t.db, `ops-${user}`, [user]);
      const viewers = await createGroup(t.db, `viewers-${user}`, [user]);
      const a = await createInstance(t.db, { slug: `a-${user.slice(-8)}`, maxRisk: 'write' });
      const b = await createInstance(t.db, { slug: `b-${user.slice(-8)}` });
      const hidden = await createInstance(t.db, { deleted: true });
      await createInstance(t.db); // no grants

      const directRead = await addGrant(t.db, { instanceId: a, userId: user, maxRisk: 'read' });
      const opsStart = await addGrant(t.db, {
        instanceId: a,
        groupId: ops,
        toolName: 'guest_start',
      });
      await addGrant(t.db, { instanceId: a, groupId: ops, toolName: 'guest_delete' });
      const viewersAll = await addGrant(t.db, { instanceId: b, groupId: viewers });
      await addGrant(t.db, {
        instanceId: b,
        userId: user,
        expiresAt: new Date(clock.current().getTime() - SECOND),
      });
      await addGrant(t.db, { instanceId: hidden, userId: user });
      await setToolOverride(t.db, b, 'guest_list', false);

      const result = await explainAccess(t.db, user, { now: clock.now });
      expect(result.map((r) => r.instanceId)).toEqual([a, b]);

      const [ra, rb] = result;
      expect(ra!.grants).toEqual(
        expect.arrayContaining([
          {
            id: directRead,
            via: { kind: 'direct' },
            scope: { kind: 'risk', maxRisk: 'read' },
            expiresAt: null,
          },
          {
            id: opsStart,
            via: { kind: 'group', groupId: ops, groupName: `ops-${user}` },
            scope: { kind: 'tool', toolName: 'guest_start' },
            expiresAt: null,
          },
        ]),
      );
      expect(ra!.grants).toHaveLength(3);
      expect(ra!.tools).toEqual([
        {
          name: 'guest_delete',
          title: 'guest_delete',
          risk: 'destructive',
          enabled: true,
          allowed: false,
          denyReason: 'instance_max_risk',
          grantIds: [],
        },
        {
          name: 'guest_list',
          title: 'guest_list',
          risk: 'read',
          enabled: true,
          allowed: true,
          grantIds: [directRead],
        },
        {
          name: 'guest_start',
          title: 'guest_start',
          risk: 'write',
          enabled: true,
          allowed: true,
          grantIds: [opsStart],
        },
      ]);

      expect(rb!.grants.map((g) => g.id)).toEqual([viewersAll]);
      expect(rb!.tools.find((x) => x.name === 'guest_list')).toMatchObject({
        enabled: false,
        allowed: false,
        denyReason: 'tool_disabled',
      });
      expect(rb!.tools.find((x) => x.name === 'guest_delete')).toMatchObject({
        allowed: true,
        grantIds: [viewersAll],
      });
      expect(rb!.tools.map((x) => x.name)).not.toContain('old_tool');

      // The all-or-nothing decision of a passthrough instance, on the same data.
      expect(ra!.connectorType).toBe(CONNECTOR);
      expect(ra!.fullAccess).toEqual({
        allowed: false,
        denyReason: 'instance_max_risk',
        grantIds: [],
      });
      // A tool switch never applies to it; the whole-instance grant gives it.
      expect(rb!.fullAccess).toEqual({ allowed: true, grantIds: [viewersAll] });
    });

    it('denies full access for risk grants below destructive and named-tool grants', async () => {
      const user = await createUser(t.db);
      const inst = await createInstance(t.db, { slug: `fa-${user.slice(-8)}` });
      await addGrant(t.db, { instanceId: inst, userId: user, maxRisk: 'write' });
      await addGrant(t.db, { instanceId: inst, userId: user, toolName: 'guest_delete' });
      const [row] = await explainAccess(t.db, user, { now: clock.now });
      expect(row!.fullAccess).toEqual({ allowed: false, denyReason: 'no_grant', grantIds: [] });
      const destructive = await addGrant(t.db, {
        instanceId: inst,
        userId: user,
        maxRisk: 'destructive',
      });
      const [again] = await explainAccess(t.db, user, { now: clock.now });
      expect(again!.fullAccess).toEqual({ allowed: true, grantIds: [destructive] });
    });

    it('returns an empty list for a user without grants', async () => {
      expect(await explainAccess(t.db, await createUser(t.db))).toEqual([]);
    });
  });

  it('never caches across users', async () => {
    const e = engine();
    const inst = await createInstance(t.db);
    const u1 = await createUser(t.db);
    const u2 = await createUser(t.db);
    await addGrant(t.db, { instanceId: inst, userId: u1 });
    expect(await e.forInstance(await principal(u1), inst)).not.toBeNull();
    expect(await e.forInstance(await principal(u2), inst)).toBeNull();
  });
});
