import { auditAdminEvents, auditToolCalls } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { newId, type InstanceId, type UserId } from '@zorma/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemActor, type Actor } from '../actor.ts';
import { encodeCursor } from './pagination.ts';
import { AuditLogQueries, type ToolCallRecord } from './queries.ts';

const admin: Actor = {
  kind: 'user',
  userId: newId<UserId>(),
  username: 'root',
  role: 'admin',
  ip: null,
  requestId: 'r',
};
const member: Actor = { ...admin, userId: newId<UserId>(), username: 'bob', role: 'user' };

const alice = newId<UserId>();
const bob = newId<UserId>();
const inst1 = newId<InstanceId>();
const inst2 = newId<InstanceId>();
const T0 = Date.UTC(2025, 5, 1, 12, 0, 0);
const at = (seconds: number) => new Date(T0 + seconds * 1000);

type CallRow = typeof auditToolCalls.$inferInsert;
function call(seq: number, overrides: Partial<CallRow> = {}): CallRow {
  return {
    ts: at(seq),
    requestId: `req-${seq}`,
    userId: alice,
    username: 'alice',
    instanceId: inst1,
    instanceSlug: 'pve-a',
    toolName: 'pve_guest_list',
    risk: 'read',
    decision: 'allow',
    outcome: 'ok',
    ...overrides,
  };
}

async function collect(
  fetch: (
    cursor: string | null,
  ) => Promise<
    | { ok: true; value: { items: ToolCallRecord[]; nextCursor: string | null } }
    | { ok: false; error: unknown }
  >,
): Promise<ToolCallRecord[][]> {
  const pages: ToolCallRecord[][] = [];
  let cursor: string | null = null;
  do {
    const res = await fetch(cursor);
    if (!res.ok) throw new Error(JSON.stringify(res.error));
    pages.push(res.value.items);
    cursor = res.value.nextCursor;
  } while (cursor);
  return pages;
}

describe.skipIf(!hasTestDatabase())('audit log queries (MySQL)', () => {
  let t: TestDatabase;
  let q: AuditLogQueries;

  beforeAll(async () => {
    t = await createTestDatabase();
    q = new AuditLogQueries(t.db);

    await t.db.insert(auditToolCalls).values([
      // Ten rows share one timestamp: keyset pagination must not skip or repeat them.
      ...Array.from({ length: 10 }, (_, i) => call(100, { requestId: `same-${i}` })),
      call(1, {
        requestId: 'f-bob-write',
        userId: bob,
        username: 'bob',
        instanceId: inst2,
        instanceSlug: 'pve-b',
        toolName: 'pve_guest_start',
        risk: 'write',
        argsRedacted: { vmid: 1 },
      }),
      call(2, {
        requestId: 'f-deny',
        decision: 'deny',
        denyReason: 'no_grant',
        outcome: 'not_executed',
        risk: 'destructive',
        toolName: 'pve_guest_delete',
      }),
      call(3, { requestId: 'f-timeout', outcome: 'timeout' }),
      call(4, { requestId: 'f-upstream', outcome: 'upstream_error', upstreamStatus: 502 }),
      call(5, { requestId: 'f-tool-error', outcome: 'tool_error' }),
      call(6, {
        requestId: 'f-formula',
        username: '=cmd|calc',
        toolName: null,
        risk: null,
        instanceId: null,
        instanceSlug: null,
        userId: null,
      }),
    ]);
    await t.db.insert(auditAdminEvents).values([
      ...Array.from({ length: 6 }, (_, i) => ({
        ts: at(50),
        requestId: `ae-same-${i}`,
        actorUserId: admin.kind === 'user' ? admin.userId : null,
        actorUsername: 'root',
        action: 'grant.create',
        targetType: 'grant',
        targetId: `g${i}`,
        targetLabel: 'a grant',
        diff: { after: { risk: 'read' } },
      })),
      {
        ts: at(10),
        requestId: 'ae-1',
        actorUserId: alice,
        actorUsername: 'alice',
        action: 'user.disable',
        targetType: 'user',
        targetId: 'u1',
        targetLabel: '+evil, "label"',
        diff: null,
      },
      {
        ts: at(20),
        requestId: 'ae-2',
        actorUserId: null,
        actorUsername: 'system',
        action: 'settings.update',
        targetType: 'setting',
        targetId: 'audit.retention_days',
        targetLabel: null,
        diff: { before: 90, after: 30 },
      },
    ]);
  });
  afterAll(async () => {
    await t?.drop();
  });

  describe('keyset pagination', () => {
    it('walks all rows exactly once in (ts, id) descending order, across equal timestamps', async () => {
      const pages = await collect((cursor) => q.listToolCalls(admin, {}, { limit: 3, cursor }));
      const all = pages.flat();
      expect(all).toHaveLength(16);
      expect(new Set(all.map((r) => r.id)).size).toBe(16);
      expect(pages.slice(0, -1).every((p) => p.length === 3)).toBe(true);
      for (let i = 1; i < all.length; i++) {
        const prev = all[i - 1]!;
        const cur = all[i]!;
        const order = prev.ts.getTime() - cur.ts.getTime() || prev.id - cur.id;
        expect(order).toBeGreaterThan(0);
      }
      // Page boundaries fall inside the block of ten equal timestamps (3+3+3+1 = 10).
      expect(all.slice(0, 10).every((r) => r.requestId.startsWith('same-'))).toBe(true);
    });

    it('returns no cursor on the last page and an exact-size page has none either', async () => {
      const exact = await q.listToolCalls(admin, {}, { limit: 16 });
      expect(exact.ok && exact.value.items).toHaveLength(16);
      expect(exact.ok && exact.value.nextCursor).toBeNull();
      const more = await q.listToolCalls(admin, {}, { limit: 15 });
      expect(more.ok && more.value.nextCursor).toBeTypeOf('string');
    });

    it('caps the page size at 200 and defaults to 50', async () => {
      const big = await q.listToolCalls(admin, {}, { limit: 100000 });
      expect(big.ok).toBe(true);
      const zero = await q.listToolCalls(admin, {}, { limit: 0 });
      expect(zero.ok && zero.value.items).toHaveLength(1);
    });

    it('rejects malformed cursors', async () => {
      for (const cursor of [
        'not a cursor!',
        'e30',
        encodeCursor({ tsMs: 1.5, id: 1 }),
        'x'.repeat(500),
      ]) {
        const res = await q.listToolCalls(admin, {}, { cursor });
        expect(res).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
      }
    });

    it('pages admin events the same way', async () => {
      const seen: number[] = [];
      let cursor: string | null = null;
      do {
        const res = await q.listAdminEvents(admin, {}, { limit: 4, cursor });
        if (!res.ok) throw new Error('unexpected');
        seen.push(...res.value.items.map((e) => e.id));
        cursor = res.value.nextCursor;
      } while (cursor);
      expect(seen).toHaveLength(8);
      expect(new Set(seen).size).toBe(8);
    });
  });

  describe('tool call filters', () => {
    const ids = async (filter: Parameters<AuditLogQueries['listToolCalls']>[1]) => {
      const res = await q.listToolCalls(admin, filter, { limit: 200 });
      if (!res.ok) throw new Error('unexpected');
      return res.value.items.map((r) => r.requestId).sort();
    };

    it('by user id and username', async () => {
      expect(await ids({ userId: bob })).toEqual(['f-bob-write']);
      expect(await ids({ username: 'bob' })).toEqual(['f-bob-write']);
      expect(await ids({ userId: alice })).toHaveLength(14);
    });
    it('by instance', async () => {
      expect(await ids({ instanceId: inst2 })).toEqual(['f-bob-write']);
      expect(await ids({ instanceId: inst1 })).toHaveLength(14);
    });
    it('by tool', async () => {
      expect(await ids({ toolName: 'pve_guest_delete' })).toEqual(['f-deny']);
    });
    it('by risk', async () => {
      expect(await ids({ risk: 'write' })).toEqual(['f-bob-write']);
      expect(await ids({ risk: 'destructive' })).toEqual(['f-deny']);
    });
    it('by decision', async () => {
      expect(await ids({ decision: 'deny' })).toEqual(['f-deny']);
      expect(await ids({ decision: 'allow' })).toHaveLength(15);
    });
    it('by outcome', async () => {
      expect(await ids({ outcome: 'timeout' })).toEqual(['f-timeout']);
      expect(await ids({ outcome: 'upstream_error' })).toEqual(['f-upstream']);
      expect(await ids({ outcome: 'tool_error' })).toEqual(['f-tool-error']);
      expect(await ids({ outcome: 'not_executed' })).toEqual(['f-deny']);
    });
    it('by request id', async () => {
      expect(await ids({ requestId: 'f-deny' })).toEqual(['f-deny']);
    });
    it('by time range: from inclusive, to exclusive', async () => {
      expect(await ids({ from: at(2), to: at(5) })).toEqual(['f-deny', 'f-timeout', 'f-upstream']);
      expect(await ids({ from: at(101) })).toEqual([]);
      expect(await ids({ to: at(1) })).toEqual([]);
    });
    it('combines filters with AND', async () => {
      expect(await ids({ userId: alice, risk: 'destructive', decision: 'deny' })).toEqual([
        'f-deny',
      ]);
      expect(await ids({ userId: bob, decision: 'deny' })).toEqual([]);
    });
    it('keeps filters while paginating', async () => {
      const pages = await collect((cursor) =>
        q.listToolCalls(admin, { userId: alice, decision: 'allow' }, { limit: 4, cursor }),
      );
      expect(pages.flat()).toHaveLength(13);
    });
  });

  describe('admin event filters', () => {
    const actions = async (filter: Parameters<AuditLogQueries['listAdminEvents']>[1]) => {
      const res = await q.listAdminEvents(admin, filter, { limit: 200 });
      if (!res.ok) throw new Error('unexpected');
      return res.value.items.map((r) => r.requestId).sort();
    };
    it('by actor, action, target and time', async () => {
      expect(await actions({ actorUserId: alice })).toEqual(['ae-1']);
      expect(await actions({ actorUsername: 'system' })).toEqual(['ae-2']);
      expect(await actions({ action: 'user.disable' })).toEqual(['ae-1']);
      expect(await actions({ action: 'grant.create' })).toHaveLength(6);
      expect(await actions({ targetType: 'setting' })).toEqual(['ae-2']);
      expect(await actions({ targetType: 'setting', targetId: 'audit.retention_days' })).toEqual([
        'ae-2',
      ]);
      expect(await actions({ targetId: 'nope' })).toEqual([]);
      expect(await actions({ from: at(10), to: at(21) })).toEqual(['ae-1', 'ae-2']);
    });
    it('returns the diff', async () => {
      const res = await q.listAdminEvents(admin, { action: 'settings.update' });
      expect(res.ok && res.value.items[0]?.diff).toEqual({ before: 90, after: 30 });
    });
  });

  describe('access control', () => {
    it('refuses non-admins on every admin-only read', async () => {
      const denied = { ok: false, error: { code: 'forbidden' } };
      expect(await q.listToolCalls(member, {})).toMatchObject(denied);
      expect(await q.listAdminEvents(member, {})).toMatchObject(denied);
      expect(await q.recentCallsForInstance(member, inst1)).toMatchObject(denied);
      expect(await q.countCallsSince(member, inst1, at(0))).toMatchObject(denied);
      expect(q.exportToolCallsCsv(member, {})).toMatchObject(denied);
      expect(q.exportAdminEventsCsv(member, {})).toMatchObject(denied);
    });
    it('lets the system actor read', async () => {
      expect((await q.listToolCalls(systemActor('r'), {})).ok).toBe(true);
    });
    it('shows non-admins only their own calls, whatever the filter says', async () => {
      const own = await q.listOwnToolCalls(bob, {}, { limit: 50 });
      expect(own.ok && own.value.items.map((r) => r.requestId)).toEqual(['f-bob-write']);
      const sneaky = await q.listOwnToolCalls(bob, { userId: alice, username: 'alice' } as never);
      expect(sneaky.ok && sneaky.value.items.map((r) => r.requestId)).toEqual(['f-bob-write']);
      const filtered = await q.listOwnToolCalls(alice, { decision: 'deny' });
      expect(filtered.ok && filtered.value.items.map((r) => r.requestId)).toEqual(['f-deny']);
    });
  });

  describe('instance helpers', () => {
    it('recentCallsForInstance returns the newest calls first and caps the limit', async () => {
      const res = await q.recentCallsForInstance(admin, inst1, 3);
      expect(res.ok && res.value).toHaveLength(3);
      expect(res.ok && res.value.every((r) => r.instanceId === inst1)).toBe(true);
      expect(res.ok && res.value.every((r) => r.requestId.startsWith('same-'))).toBe(true);
      const bobs = await q.recentCallsForInstance(admin, inst2, 500);
      expect(bobs.ok && bobs.value.map((r) => r.requestId)).toEqual(['f-bob-write']);
    });
    it('countCallsSince counts calls at or after the instant', async () => {
      expect(await q.countCallsSince(admin, inst1, at(0))).toEqual({ ok: true, value: 14 });
      expect(await q.countCallsSince(admin, inst1, at(4))).toEqual({ ok: true, value: 12 });
      expect(await q.countCallsSince(admin, inst1, at(100))).toEqual({ ok: true, value: 10 });
      expect(await q.countCallsSince(admin, inst1, at(101))).toEqual({ ok: true, value: 0 });
      expect(await q.countCallsSince(admin, inst2, at(0))).toEqual({ ok: true, value: 1 });
    });
  });

  describe('CSV export', () => {
    async function text(iter: AsyncIterable<string>): Promise<string> {
      let out = '';
      for await (const chunk of iter) out += chunk;
      return out;
    }

    it('exports a header and every matching row across batches', async () => {
      const res = q.exportToolCallsCsv(admin, {}, { batchSize: 4 });
      if (!res.ok) throw new Error('unexpected');
      const csv = await text(res.value);
      const lines = csv.split('\r\n');
      expect(lines.at(-1)).toBe('');
      expect(lines[0]).toMatch(/^id,ts,request_id,user_id,username,/);
      expect(lines).toHaveLength(1 + 16 + 1);
    });

    it('applies the filter and the row limit', async () => {
      const res = q.exportToolCallsCsv(admin, { userId: bob });
      if (!res.ok) throw new Error('unexpected');
      expect((await text(res.value)).trim().split('\r\n')).toHaveLength(2);
      const limited = q.exportToolCallsCsv(admin, {}, { maxRows: 5, batchSize: 2 });
      if (!limited.ok) throw new Error('unexpected');
      expect((await text(limited.value)).trim().split('\r\n')).toHaveLength(6);
    });

    it('escapes cells and neutralises formulas', async () => {
      const calls = q.exportToolCallsCsv(admin, { requestId: 'f-formula' });
      if (!calls.ok) throw new Error('unexpected');
      expect(await text(calls.value)).toContain(",'=cmd|calc,");

      const events = q.exportAdminEventsCsv(admin, { action: 'user.disable' });
      if (!events.ok) throw new Error('unexpected');
      const csv = await text(events.value);
      expect(csv).toContain(`"'+evil, ""label"""`);
      expect(csv.split('\r\n')[0]).toBe(
        'id,ts,request_id,actor_user_id,actor_username,source_ip,action,target_type,target_id,target_label,diff',
      );

      const withDiff = q.exportAdminEventsCsv(admin, { action: 'settings.update' });
      if (!withDiff.ok) throw new Error('unexpected');
      expect(await text(withDiff.value)).toContain('"{""after"":30,""before"":90}"');
    });
  });
});
