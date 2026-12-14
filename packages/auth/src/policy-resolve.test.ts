import type { DenyReason, GrantId, GroupId, InstanceId, Risk, UserId } from '@zorma/shared';
import { describe, expect, it } from 'vitest';
import { decideFullAccess, FULL_ACCESS_TOOL, FULL_ACCESS_TOOL_NAME } from './policy.ts';
import {
  createToolPolicy,
  grantScope,
  instanceOwnership,
  resolveInstanceAccess,
  resolvePolicy,
  type PolicyContext,
  type PolicyGrant,
  type PolicyInput,
} from './policy-resolve.ts';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const PAST = new Date('2026-06-01T11:59:59.999Z');
const FUTURE = new Date('2026-06-01T12:00:00.001Z');
const INSTANCE = '0190b2c4-0000-7000-8000-000000000001' as InstanceId;
const OTHER_INSTANCE = '0190b2c4-0000-7000-8000-000000000002' as InstanceId;
const GROUP = '0190b2c4-0000-7000-8000-0000000000aa' as GroupId;
const USER = '0190b2c4-0000-7000-8000-0000000000b1' as UserId;
const OTHER_USER = '0190b2c4-0000-7000-8000-0000000000b2' as UserId;
const TOOL = 'pve_guest_start';

let seq = 0;
function grant(
  scope: { tool: string } | { risk: Risk | string } | 'instance',
  options: { group?: boolean; expiresAt?: Date | null; id?: string } = {},
): PolicyGrant {
  seq++;
  return {
    id: (options.id ?? `0190b2c4-0000-7000-8000-${String(seq).padStart(12, '0')}`) as GrantId,
    via: options.group ? { kind: 'group', groupId: GROUP } : { kind: 'direct' },
    toolName: typeof scope === 'object' && 'tool' in scope ? scope.tool : null,
    maxRisk: typeof scope === 'object' && 'risk' in scope ? scope.risk : null,
    expiresAt: options.expiresAt ?? null,
  };
}

function input(overrides: Partial<PolicyInput> & { grants: PolicyGrant[] }): PolicyInput {
  return {
    userId: USER,
    instance: {
      id: INSTANCE,
      enabled: true,
      deleted: false,
      maxRisk: 'destructive',
      ownerUserId: null,
    },
    token: { maxRisk: null, instanceIds: null },
    toolOverrides: new Map(),
    tool: { name: TOOL, risk: 'write' },
    now: NOW,
    ...overrides,
  };
}

describe('grantScope', () => {
  it('classifies the three grant shapes and rejects invalid rows', () => {
    expect(grantScope({ toolName: null, maxRisk: null })).toEqual({ kind: 'instance' });
    expect(grantScope({ toolName: null, maxRisk: 'write' })).toEqual({
      kind: 'risk',
      maxRisk: 'write',
    });
    expect(grantScope({ toolName: 'x', maxRisk: null })).toEqual({ kind: 'tool', toolName: 'x' });
    expect(grantScope({ toolName: 'x', maxRisk: 'read' })).toBeNull();
    expect(grantScope({ toolName: null, maxRisk: 'admin' })).toBeNull();
  });
});

// Hand-written cases: each row is one scenario with the expected outcome. These anchor the
// exhaustive oracle test below.
type Row = {
  name: string;
  input: PolicyInput;
  expected: { allowed: true; grants: number } | { allowed: false; reason: DenyReason };
};

const g = {
  directInstance: () => grant('instance'),
  groupInstance: () => grant('instance', { group: true }),
  directRisk: (r: Risk) => grant({ risk: r }),
  groupRisk: (r: Risk) => grant({ risk: r }, { group: true }),
  directTool: (t = TOOL) => grant({ tool: t }),
  groupTool: (t = TOOL) => grant({ tool: t }, { group: true }),
};

const rows: Row[] = [
  // Grant shapes, direct and via group
  {
    name: 'direct whole-instance grant',
    input: input({ grants: [g.directInstance()] }),
    expected: { allowed: true, grants: 1 },
  },
  {
    name: 'group whole-instance grant',
    input: input({ grants: [g.groupInstance()] }),
    expected: { allowed: true, grants: 1 },
  },
  {
    name: 'direct risk grant at tool risk',
    input: input({ grants: [g.directRisk('write')] }),
    expected: { allowed: true, grants: 1 },
  },
  {
    name: 'group risk grant above tool risk',
    input: input({ grants: [g.groupRisk('destructive')] }),
    expected: { allowed: true, grants: 1 },
  },
  {
    name: 'direct risk grant below tool risk',
    input: input({ grants: [g.directRisk('read')] }),
    expected: { allowed: false, reason: 'no_grant' },
  },
  {
    name: 'group risk grant below tool risk',
    input: input({ grants: [g.groupRisk('read')] }),
    expected: { allowed: false, reason: 'no_grant' },
  },
  {
    name: 'direct tool grant for this tool',
    input: input({ grants: [g.directTool()] }),
    expected: { allowed: true, grants: 1 },
  },
  {
    name: 'group tool grant for this tool',
    input: input({ grants: [g.groupTool()] }),
    expected: { allowed: true, grants: 1 },
  },
  {
    name: 'direct tool grant for another tool',
    input: input({ grants: [g.directTool('pve_guest_stop')] }),
    expected: { allowed: false, reason: 'no_grant' },
  },
  {
    name: 'tool names are case-sensitive',
    input: input({ grants: [g.directTool('PVE_GUEST_START')] }),
    expected: { allowed: false, reason: 'no_grant' },
  },
  {
    name: 'no grants at all',
    input: input({ grants: [] }),
    expected: { allowed: false, reason: 'no_grant' },
  },
  // Union of direct and group grants
  {
    name: 'union: direct read + group tool',
    input: input({ grants: [g.directRisk('read'), g.groupTool()] }),
    expected: { allowed: true, grants: 1 },
  },
  {
    name: 'union: all matching grants are reported',
    input: input({
      grants: [g.directInstance(), g.groupRisk('write'), g.groupTool(), g.directRisk('read')],
    }),
    expected: { allowed: true, grants: 3 },
  },
  // Expiry
  {
    name: 'expired grant does not count',
    input: input({ grants: [grant('instance', { expiresAt: PAST })] }),
    expected: { allowed: false, reason: 'no_grant' },
  },
  {
    name: 'grant expiring exactly now does not count',
    input: input({ grants: [grant('instance', { expiresAt: NOW })] }),
    expected: { allowed: false, reason: 'no_grant' },
  },
  {
    name: 'grant expiring later counts',
    input: input({ grants: [grant('instance', { expiresAt: FUTURE })] }),
    expected: { allowed: true, grants: 1 },
  },
  {
    name: 'expired group grant + valid direct grant',
    input: input({ grants: [grant('instance', { group: true, expiresAt: PAST }), g.directTool()] }),
    expected: { allowed: true, grants: 1 },
  },
  // Caps always win
  {
    name: 'instance max_risk below tool risk',
    input: input({
      grants: [g.directInstance()],
      instance: { id: INSTANCE, enabled: true, deleted: false, maxRisk: 'read', ownerUserId: null },
    }),
    expected: { allowed: false, reason: 'instance_max_risk' },
  },
  {
    name: 'instance max_risk beats tool grant',
    input: input({
      grants: [g.directTool()],
      instance: { id: INSTANCE, enabled: true, deleted: false, maxRisk: 'read', ownerUserId: null },
    }),
    expected: { allowed: false, reason: 'instance_max_risk' },
  },
  {
    name: 'token max_risk below tool risk',
    input: input({ grants: [g.directInstance()], token: { maxRisk: 'read', instanceIds: null } }),
    expected: { allowed: false, reason: 'token_max_risk' },
  },
  {
    name: 'token max_risk equal to tool risk',
    input: input({ grants: [g.directInstance()], token: { maxRisk: 'write', instanceIds: null } }),
    expected: { allowed: true, grants: 1 },
  },
  {
    name: 'instance cap is checked before token cap',
    input: input({
      grants: [g.directInstance()],
      instance: { id: INSTANCE, enabled: true, deleted: false, maxRisk: 'read', ownerUserId: null },
      token: { maxRisk: 'read', instanceIds: null },
    }),
    expected: { allowed: false, reason: 'instance_max_risk' },
  },
  {
    name: 'tool disabled on instance',
    input: input({ grants: [g.directTool()], toolOverrides: new Map([[TOOL, false]]) }),
    expected: { allowed: false, reason: 'tool_disabled' },
  },
  {
    name: 'tool explicitly enabled on instance',
    input: input({ grants: [g.directTool()], toolOverrides: new Map([[TOOL, true]]) }),
    expected: { allowed: true, grants: 1 },
  },
  {
    name: 'other tool disabled does not matter',
    input: input({ grants: [g.directTool()], toolOverrides: new Map([['pve_guest_stop', false]]) }),
    expected: { allowed: true, grants: 1 },
  },
  {
    name: 'tool switch is checked before risk caps',
    input: input({
      grants: [],
      toolOverrides: new Map([[TOOL, false]]),
      instance: { id: INSTANCE, enabled: true, deleted: false, maxRisk: 'read', ownerUserId: null },
    }),
    expected: { allowed: false, reason: 'tool_disabled' },
  },
  // Token allow-list
  {
    name: 'token allow-list contains instance',
    input: input({
      grants: [g.directInstance()],
      token: { maxRisk: null, instanceIds: [OTHER_INSTANCE, INSTANCE] },
    }),
    expected: { allowed: true, grants: 1 },
  },
  {
    name: 'token allow-list excludes instance',
    input: input({
      grants: [g.directInstance()],
      token: { maxRisk: null, instanceIds: [OTHER_INSTANCE] },
    }),
    expected: { allowed: false, reason: 'token_instance_not_allowed' },
  },
  {
    name: 'empty token allow-list allows nothing',
    input: input({ grants: [g.directInstance()], token: { maxRisk: null, instanceIds: [] } }),
    expected: { allowed: false, reason: 'token_instance_not_allowed' },
  },
  {
    name: 'allow-list is checked before tool switch',
    input: input({
      grants: [],
      token: { maxRisk: null, instanceIds: [OTHER_INSTANCE] },
      toolOverrides: new Map([[TOOL, false]]),
    }),
    expected: { allowed: false, reason: 'token_instance_not_allowed' },
  },
  // Instance state
  {
    name: 'disabled instance',
    input: input({
      grants: [g.directInstance()],
      instance: {
        id: INSTANCE,
        enabled: false,
        deleted: false,
        maxRisk: 'destructive',
        ownerUserId: null,
      },
    }),
    expected: { allowed: false, reason: 'instance_unavailable' },
  },
  {
    name: 'deleted instance',
    input: input({
      grants: [g.directInstance()],
      instance: {
        id: INSTANCE,
        enabled: true,
        deleted: true,
        maxRisk: 'destructive',
        ownerUserId: null,
      },
    }),
    expected: { allowed: false, reason: 'instance_unavailable' },
  },
  // Unknown risk = destructive
  {
    name: 'undeclared risk is destructive (risk grant write)',
    input: input({ grants: [g.directRisk('write')], tool: { name: TOOL, risk: undefined } }),
    expected: { allowed: false, reason: 'no_grant' },
  },
  {
    name: 'undeclared risk is destructive (instance cap write)',
    input: input({
      grants: [g.directInstance()],
      tool: { name: TOOL, risk: undefined },
      instance: {
        id: INSTANCE,
        enabled: true,
        deleted: false,
        maxRisk: 'write',
        ownerUserId: null,
      },
    }),
    expected: { allowed: false, reason: 'instance_max_risk' },
  },
  {
    name: 'bogus risk is destructive (token cap write)',
    input: input({
      grants: [g.directInstance()],
      tool: { name: TOOL, risk: 'toString' },
      token: { maxRisk: 'write', instanceIds: null },
    }),
    expected: { allowed: false, reason: 'token_max_risk' },
  },
  {
    name: 'undeclared risk with destructive grant',
    input: input({ grants: [g.groupRisk('destructive')], tool: { name: TOOL, risk: null } }),
    expected: { allowed: true, grants: 1 },
  },
  // Malformed rows fail closed
  {
    name: 'grant with both tool and risk matches nothing',
    input: input({ grants: [{ ...g.directTool(), maxRisk: 'destructive' }] }),
    expected: { allowed: false, reason: 'no_grant' },
  },
  {
    name: 'grant with unknown risk matches nothing',
    input: input({ grants: [g.directRisk('superuser' as Risk)] }),
    expected: { allowed: false, reason: 'no_grant' },
  },
];

describe('resolvePolicy (hand-written table)', () => {
  it.each(rows)('$name', ({ input: i, expected }) => {
    const decision = resolvePolicy(i);
    if (expected.allowed) {
      expect(decision.allowed).toBe(true);
      expect(decision.denyReason).toBeUndefined();
      expect(decision.matchedGrantIds).toHaveLength(expected.grants);
    } else {
      expect(decision).toEqual({
        allowed: false,
        denyReason: expected.reason,
        matchedGrantIds: [],
      });
    }
  });

  it('reports exactly the matching grant ids, sorted', () => {
    const a = grant('instance', { id: '0190b2c4-0000-7000-8000-00000000000c' });
    const b = grant({ risk: 'read' }, { id: '0190b2c4-0000-7000-8000-00000000000a' });
    const c = grant({ tool: TOOL }, { group: true, id: '0190b2c4-0000-7000-8000-00000000000b' });
    const d = grant({ risk: 'destructive' }, { group: true, expiresAt: PAST });
    const decision = resolvePolicy(input({ grants: [a, b, c, d] }));
    expect(decision.matchedGrantIds).toEqual([c.id, a.id]);
  });
});

// Exhaustive check against an independent, literal transcription of the architecture document.
describe('resolvePolicy (exhaustive combinations)', () => {
  const RISK_VALUES: (Risk | undefined)[] = ['read', 'write', 'destructive', undefined];
  const RANK: Record<Risk, number> = { read: 0, write: 1, destructive: 2 };
  type Scope = 'instance' | `risk:${Risk}` | 'tool:same' | 'tool:other';
  const SCOPES: Scope[] = [
    'instance',
    'risk:read',
    'risk:write',
    'risk:destructive',
    'tool:same',
    'tool:other',
  ];
  const EXPIRIES = ['none', 'future', 'past'] as const;
  const OVERRIDES = ['absent', 'enabled', 'disabled'] as const;
  const ALLOW = ['none', 'includes', 'excludes'] as const;
  const STATES = ['enabled', 'disabled', 'deleted'] as const;
  const CAPS: (Risk | null)[] = [null, 'read', 'write', 'destructive'];
  const INSTANCE_CAPS: Risk[] = ['read', 'write', 'destructive'];

  function oracle(c: {
    via: 'direct' | 'group';
    scope: Scope;
    expiry: (typeof EXPIRIES)[number];
    toolRisk: Risk | undefined;
    instanceCap: Risk;
    tokenCap: Risk | null;
    override: (typeof OVERRIDES)[number];
    allow: (typeof ALLOW)[number];
    state: (typeof STATES)[number];
  }): DenyReason | 'allow' {
    const risk = c.toolRisk ?? 'destructive';
    if (c.state !== 'enabled') return 'instance_unavailable';
    if (c.allow === 'excludes') return 'token_instance_not_allowed';
    if (c.override === 'disabled') return 'tool_disabled';
    if (RANK[risk] > RANK[c.instanceCap]) return 'instance_max_risk';
    if (c.tokenCap !== null && RANK[risk] > RANK[c.tokenCap]) return 'token_max_risk';
    if (c.expiry === 'past') return 'no_grant';
    if (c.scope === 'instance' || c.scope === 'tool:same') return 'allow';
    if (c.scope === 'tool:other') return 'no_grant';
    const grantRisk = c.scope.slice('risk:'.length) as Risk;
    return RANK[risk] <= RANK[grantRisk] ? 'allow' : 'no_grant';
  }

  it('matches the specification for every combination', () => {
    let checked = 0;
    const failures: string[] = [];
    for (const via of ['direct', 'group'] as const)
      for (const scope of SCOPES)
        for (const expiry of EXPIRIES)
          for (const toolRisk of RISK_VALUES)
            for (const instanceCap of INSTANCE_CAPS)
              for (const tokenCap of CAPS)
                for (const override of OVERRIDES)
                  for (const allow of ALLOW)
                    for (const state of STATES) {
                      const c = {
                        via,
                        scope,
                        expiry,
                        toolRisk,
                        instanceCap,
                        tokenCap,
                        override,
                        allow,
                        state,
                      };
                      const theGrant = grant(
                        scope === 'instance'
                          ? 'instance'
                          : scope.startsWith('risk:')
                            ? { risk: scope.slice(5) }
                            : { tool: scope === 'tool:same' ? TOOL : 'pve_other' },
                        {
                          group: via === 'group',
                          expiresAt: expiry === 'none' ? null : expiry === 'future' ? FUTURE : PAST,
                        },
                      );
                      const decision = resolvePolicy({
                        userId: USER,
                        instance: {
                          id: INSTANCE,
                          enabled: state !== 'disabled',
                          deleted: state === 'deleted',
                          maxRisk: instanceCap,
                          ownerUserId: null,
                        },
                        token: {
                          maxRisk: tokenCap,
                          instanceIds:
                            allow === 'none'
                              ? null
                              : allow === 'includes'
                                ? [INSTANCE]
                                : [OTHER_INSTANCE],
                        },
                        toolOverrides:
                          override === 'absent'
                            ? new Map()
                            : new Map([[TOOL, override === 'enabled']]),
                        grants: [theGrant],
                        tool: { name: TOOL, risk: toolRisk },
                        now: NOW,
                      });
                      const expected = oracle(c);
                      const actual = decision.allowed ? 'allow' : decision.denyReason;
                      const idsOk = decision.allowed
                        ? decision.matchedGrantIds.length === 1 &&
                          decision.matchedGrantIds[0] === theGrant.id
                        : decision.matchedGrantIds.length === 0;
                      if (actual !== expected || !idsOk) {
                        failures.push(`${JSON.stringify(c)} → ${actual}, expected ${expected}`);
                      }
                      checked++;
                    }
    expect(failures.slice(0, 10)).toEqual([]);
    expect(checked).toBe(2 * 6 * 3 * 4 * 3 * 4 * 3 * 3 * 3);
  });
});

describe('resolveInstanceAccess', () => {
  const ctx = (o: Partial<PolicyContext>): PolicyContext => ({
    userId: USER,
    instance: {
      id: INSTANCE,
      enabled: true,
      deleted: false,
      maxRisk: 'destructive',
      ownerUserId: null,
    },
    token: { maxRisk: null, instanceIds: null },
    toolOverrides: new Map(),
    grants: [],
    ...o,
  });

  it.each([
    {
      name: 'any unexpired grant opens the instance',
      c: ctx({ grants: [grant({ tool: 'x' })] }),
      expected: null,
    },
    {
      name: 'group grant opens the instance',
      c: ctx({ grants: [grant({ risk: 'read' }, { group: true })] }),
      expected: null,
    },
    {
      name: 'tool grant for a disabled tool still opens it',
      c: ctx({ grants: [grant({ tool: TOOL })], toolOverrides: new Map([[TOOL, false]]) }),
      expected: null,
    },
    { name: 'no grants', c: ctx({}), expected: 'no_grant' },
    {
      name: 'only expired grants',
      c: ctx({ grants: [grant('instance', { expiresAt: PAST })] }),
      expected: 'no_grant',
    },
    {
      name: 'only malformed grants',
      c: ctx({ grants: [grant({ risk: 'bogus' })] }),
      expected: 'no_grant',
    },
    {
      name: 'allow-list excludes',
      c: ctx({
        grants: [grant('instance')],
        token: { maxRisk: null, instanceIds: [OTHER_INSTANCE] },
      }),
      expected: 'token_instance_not_allowed',
    },
    {
      name: 'disabled instance',
      c: ctx({
        grants: [grant('instance')],
        instance: {
          id: INSTANCE,
          enabled: false,
          deleted: false,
          maxRisk: 'read',
          ownerUserId: null,
        },
      }),
      expected: 'instance_unavailable',
    },
    {
      name: 'deleted instance',
      c: ctx({
        grants: [grant('instance')],
        instance: {
          id: INSTANCE,
          enabled: true,
          deleted: true,
          maxRisk: 'read',
          ownerUserId: null,
        },
      }),
      expected: 'instance_unavailable',
    },
  ])('$name', ({ c, expected }) => {
    expect(resolveInstanceAccess(c, NOW)).toBe(expected);
  });
});

describe('createToolPolicy', () => {
  it('evaluates grant expiry at decision time', () => {
    let now = NOW;
    const policy = createToolPolicy(
      {
        userId: USER,
        instance: {
          id: INSTANCE,
          enabled: true,
          deleted: false,
          maxRisk: 'destructive',
          ownerUserId: null,
        },
        token: { maxRisk: null, instanceIds: null },
        toolOverrides: new Map(),
        grants: [grant('instance', { expiresAt: new Date(NOW.getTime() + 1000) })],
      },
      () => now,
    );
    expect(policy.instanceId).toBe(INSTANCE);
    expect(policy.allows({ name: TOOL, risk: 'read' })).toBe(true);
    now = new Date(NOW.getTime() + 1000);
    expect(policy.allows({ name: TOOL, risk: 'read' })).toBe(false);
    expect(policy.decide({ name: TOOL, risk: 'read' }).denyReason).toBe('no_grant');
  });
});

// User-owned instances: only the owner has any rights, without a grant, under every cap.
describe('user-owned instances', () => {
  const owned = (
    owner: UserId,
    o: Partial<PolicyContext['instance']> = {},
  ): PolicyContext['instance'] => ({
    id: INSTANCE,
    enabled: true,
    deleted: false,
    maxRisk: 'destructive',
    ownerUserId: owner,
    ...o,
  });

  it('classifies ownership and fails closed on unexpected values', () => {
    const of = (ownerUserId: unknown, userId: unknown = USER) =>
      instanceOwnership({
        userId: userId as UserId,
        instance: { ...owned(USER), ownerUserId: ownerUserId as UserId | null },
      });
    expect(of(null)).toBe('managed');
    expect(of(USER)).toBe('owner');
    expect(of(OTHER_USER)).toBe('foreign');
    // Anything that is not exactly "no owner" or "this user" means no access.
    expect(of(undefined)).toBe('foreign');
    expect(of('')).toBe('foreign');
    expect(of('', '')).toBe('foreign');
    expect(of(undefined, undefined)).toBe('foreign');
    expect(of(USER.toUpperCase())).toBe('foreign');
  });

  it('gives the owner every tool without any grant', () => {
    for (const risk of ['read', 'write', 'destructive'] as const) {
      const decision = resolvePolicy(
        input({ grants: [], instance: owned(USER), tool: { name: TOOL, risk } }),
      );
      expect(decision).toEqual({ allowed: true, matchedGrantIds: [] });
    }
    expect(
      resolveInstanceAccess({ ...input({ grants: [] }), instance: owned(USER) }, NOW),
    ).toBeNull();
  });

  it.each<{ name: string; patch: Partial<Omit<PolicyInput, 'grants'>>; reason: DenyReason }>([
    {
      name: 'instance disabled',
      patch: { instance: owned(USER, { enabled: false }) },
      reason: 'instance_unavailable',
    },
    {
      name: 'instance deleted',
      patch: { instance: owned(USER, { deleted: true }) },
      reason: 'instance_unavailable',
    },
    {
      name: 'token allow-list without the instance',
      patch: { token: { maxRisk: null, instanceIds: [OTHER_INSTANCE] } },
      reason: 'token_instance_not_allowed',
    },
    {
      name: 'tool switched off',
      patch: { toolOverrides: new Map([[TOOL, false]]) },
      reason: 'tool_disabled',
    },
    {
      name: 'instance max_risk below the tool',
      patch: { instance: owned(USER, { maxRisk: 'read' }) },
      reason: 'instance_max_risk',
    },
    {
      name: 'token max_risk below the tool',
      patch: { token: { maxRisk: 'read', instanceIds: null } },
      reason: 'token_max_risk',
    },
  ])('still applies every cap to the owner: $name', ({ patch, reason }) => {
    const decision = resolvePolicy(input({ instance: owned(USER), ...patch, grants: [] }));
    expect(decision).toEqual({ allowed: false, denyReason: reason, matchedGrantIds: [] });
  });

  it('allows the owner through a token allow-list that names the instance', () => {
    const decision = resolvePolicy(
      input({
        grants: [],
        instance: owned(USER),
        token: { maxRisk: 'write', instanceIds: [INSTANCE] },
      }),
    );
    expect(decision.allowed).toBe(true);
  });

  it('gives nobody else anything, whatever grants reference the instance', () => {
    const everyGrant = [
      grant('instance'),
      grant('instance', { group: true }),
      grant({ risk: 'destructive' }),
      grant({ risk: 'destructive' }, { group: true }),
      grant({ tool: TOOL }),
      grant({ tool: TOOL }, { group: true }),
    ];
    for (const grants of [[], everyGrant]) {
      for (const risk of ['read', 'write', 'destructive'] as const) {
        const context = input({
          grants,
          instance: owned(OTHER_USER),
          tool: { name: TOOL, risk },
          token: { maxRisk: null, instanceIds: [INSTANCE] },
        });
        expect(resolvePolicy(context)).toEqual({
          allowed: false,
          denyReason: 'instance_unavailable',
          matchedGrantIds: [],
        });
        // The same reason as for an instance that is disabled or deleted: one uniform 404.
        expect(resolveInstanceAccess(context, NOW)).toBe('instance_unavailable');
      }
    }
  });

  it('ignores grants for the owner as well (no grant ids are reported)', () => {
    const decision = resolvePolicy(
      input({ grants: [grant('instance'), grant({ tool: TOOL })], instance: owned(USER) }),
    );
    expect(decision).toEqual({ allowed: true, matchedGrantIds: [] });
  });
});

// Passthrough instances: all-or-nothing, decided like an unnamed destructive tool.
describe('full access (passthrough instances)', () => {
  const policyOf = (overrides: Partial<PolicyContext> & { grants: PolicyGrant[] }) => {
    const { tool: _tool, now: _now, ...context } = input(overrides);
    return createToolPolicy(context, () => NOW);
  };

  it('uses a sentinel that is not a valid tool name, with destructive risk', () => {
    expect(FULL_ACCESS_TOOL).toEqual({ name: FULL_ACCESS_TOOL_NAME, risk: 'destructive' });
    expect(FULL_ACCESS_TOOL_NAME).not.toMatch(/^[a-z][a-z0-9_]{0,127}$/);
    expect(Object.isFrozen(FULL_ACCESS_TOOL)).toBe(true);
  });

  it('is granted by a whole-instance grant or a destructive risk grant', () => {
    const all = grant('instance');
    expect(decideFullAccess(policyOf({ grants: [all] }))).toEqual({
      allowed: true,
      matchedGrantIds: [all.id],
    });
    const destructive = grant({ risk: 'destructive' }, { group: true });
    expect(decideFullAccess(policyOf({ grants: [destructive] }))).toEqual({
      allowed: true,
      matchedGrantIds: [destructive.id],
    });
  });

  it('is not granted by lower risk grants or named-tool grants, even one naming the sentinel', () => {
    for (const g of [
      grant({ risk: 'write' }),
      grant({ risk: 'read' }),
      grant({ tool: TOOL }),
      grant({ tool: FULL_ACCESS_TOOL_NAME }),
    ]) {
      expect(decideFullAccess(policyOf({ grants: [g] }))).toEqual({
        allowed: false,
        denyReason: 'no_grant',
        matchedGrantIds: [],
      });
    }
  });

  it('obeys the instance cap and the token cap, but no tool switch', () => {
    const all = grant('instance');
    const base = input({ grants: [all] });
    expect(
      decideFullAccess(
        policyOf({ grants: [all], instance: { ...base.instance, maxRisk: 'write' } }),
      ).denyReason,
    ).toBe('instance_max_risk');
    for (const maxRisk of ['read', 'write'] as const) {
      expect(
        decideFullAccess(policyOf({ grants: [all], token: { maxRisk, instanceIds: null } }))
          .denyReason,
      ).toBe('token_max_risk');
    }
    expect(
      decideFullAccess(
        policyOf({ grants: [all], token: { maxRisk: 'destructive', instanceIds: null } }),
      ).allowed,
    ).toBe(true);
    expect(
      decideFullAccess(
        policyOf({ grants: [all], toolOverrides: new Map([[FULL_ACCESS_TOOL_NAME, false]]) }),
      ).allowed,
    ).toBe(true);
  });

  it('is implicit for the owner of a user-owned instance and absent for everybody else', () => {
    const base = input({ grants: [] });
    const owned = { ...base.instance, ownerUserId: USER };
    expect(decideFullAccess(policyOf({ grants: [], instance: owned }))).toEqual({
      allowed: true,
      matchedGrantIds: [],
    });
    expect(
      decideFullAccess(policyOf({ grants: [], instance: { ...owned, maxRisk: 'write' } }))
        .denyReason,
    ).toBe('instance_max_risk');
    expect(
      decideFullAccess(
        policyOf({ grants: [grant('instance')], instance: { ...owned, ownerUserId: OTHER_USER } }),
      ).denyReason,
    ).toBe('instance_unavailable');
  });
});
