import { auditToolCalls } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { newId, type InstanceId, type UserId } from '@zorma/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Actor } from '../actor.ts';
import { AuditLogQueries } from './queries.ts';

const carol = newId<UserId>();
const admin: Actor = {
  kind: 'user',
  userId: newId<UserId>(),
  username: 'root',
  role: 'admin',
  ip: null,
  requestId: 'r',
};
const visible = newId<InstanceId>();
const hidden = newId<InstanceId>();
const T0 = Date.UTC(2025, 6, 1, 12, 0, 0);

type CallRow = typeof auditToolCalls.$inferInsert;
let seq = 0;
function call(overrides: Partial<CallRow>): CallRow {
  seq++;
  return {
    ts: new Date(T0 + seq * 1000),
    requestId: `own-${seq}`,
    userId: carol,
    username: 'carol',
    instanceId: visible,
    instanceSlug: 'pve-visible',
    toolName: 'pve_guest_list',
    risk: 'read',
    decision: 'allow',
    outcome: 'ok',
    ...overrides,
  };
}

const deny = (denyReason: string, overrides: Partial<CallRow> = {}) =>
  call({ decision: 'deny', denyReason, outcome: 'not_executed', ...overrides });

describe.skipIf(!hasTestDatabase())("a user's own audit view (MySQL)", () => {
  let t: TestDatabase;
  let q: AuditLogQueries;

  beforeAll(async () => {
    t = await createTestDatabase();
    q = new AuditLogQueries(t.db);
    await t.db.insert(auditToolCalls).values([
      call({ requestId: 'allowed' }),
      // Late denials: the caller can use the instance.
      deny('unknown_tool', { requestId: 'late-unknown', toolName: 'pve_nope', risk: null }),
      deny('tool_disabled', { requestId: 'late-disabled', risk: 'write' }),
      deny('instance_max_risk', { requestId: 'late-cap', risk: 'destructive' }),
      deny('token_max_risk', { requestId: 'late-token-cap', risk: 'write' }),
      deny('no_grant', { requestId: 'late-no-grant', risk: 'destructive' }),
      deny('rate_limited', { requestId: 'late-rate', risk: 'read' }),
      // Early denials: the uniform 404, no access to the instance shown.
      deny('instance_unavailable', {
        requestId: 'early-unavailable',
        instanceId: hidden,
        instanceSlug: 'pve-hidden',
        risk: null,
      }),
      deny('token_instance_not_allowed', {
        requestId: 'early-token',
        instanceId: hidden,
        instanceSlug: 'pve-hidden',
        risk: null,
      }),
      deny('no_grant', {
        requestId: 'early-no-grant',
        instanceId: hidden,
        instanceSlug: 'pve-hidden',
        risk: null,
      }),
      deny('token_invalid', {
        requestId: 'early-token-invalid',
        userId: carol,
        instanceId: null,
        instanceSlug: 'pve-typed',
        risk: null,
      }),
    ]);
  });
  afterAll(async () => {
    await t?.drop();
  });

  async function own(filter: Parameters<AuditLogQueries['listOwnToolCalls']>[1] = {}) {
    const res = await q.listOwnToolCalls(carol, filter, { limit: 200 });
    if (!res.ok) throw new Error(res.error.message);
    return new Map(res.value.items.map((r) => [r.requestId, r]));
  }

  it('shows every deny reason as a generic "denied" without the risk', async () => {
    const rows = await own();
    expect(rows.size).toBe(11);
    for (const row of rows.values()) {
      if (row.decision === 'allow') {
        expect(row).toMatchObject({ denyReason: null, risk: 'read' });
      } else {
        expect(row.denyReason).toBe('denied');
        expect(row.risk).toBeNull();
      }
    }
  });

  it('hides the instance of early denials but keeps it for late ones', async () => {
    const rows = await own();
    for (const id of [
      'early-unavailable',
      'early-token',
      'early-no-grant',
      'early-token-invalid',
    ]) {
      expect(rows.get(id)).toMatchObject({ instanceId: null, instanceSlug: null });
    }
    for (const id of ['late-unknown', 'late-disabled', 'late-cap', 'late-no-grant', 'late-rate']) {
      expect(rows.get(id)).toMatchObject({ instanceId: visible, instanceSlug: 'pve-visible' });
    }
    expect(JSON.stringify([...rows.values()])).not.toContain('pve-hidden');
  });

  it('does not let filters reveal what the rows hide', async () => {
    // The hidden instance's id finds nothing, so its existence is not confirmed.
    expect((await own({ instanceId: hidden })).size).toBe(0);
    expect([...(await own({ instanceId: visible })).keys()].sort()).toEqual(
      [
        'allowed',
        'late-cap',
        'late-disabled',
        'late-no-grant',
        'late-rate',
        'late-token-cap',
        'late-unknown',
      ].sort(),
    );
    // Risk filters match allowed calls only.
    expect((await own({ risk: 'destructive' })).size).toBe(0);
    expect([...(await own({ risk: 'read' })).keys()]).toEqual(['allowed']);
  });

  it('still shows administrators the full record', async () => {
    const res = await q.listToolCalls(admin, { userId: carol }, { limit: 200 });
    if (!res.ok) throw new Error(res.error.message);
    const early = res.value.items.find((r) => r.requestId === 'early-token');
    expect(early).toMatchObject({
      denyReason: 'token_instance_not_allowed',
      instanceId: hidden,
      instanceSlug: 'pve-hidden',
    });
    expect(res.value.items.find((r) => r.requestId === 'late-cap')?.risk).toBe('destructive');
  });
});
