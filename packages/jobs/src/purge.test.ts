import {
  auditAdminEvents,
  auditToolCalls,
  rateCounters,
  sessions,
  userInvites,
  users,
} from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { newId, type InviteId, type UserId } from '@zorma/shared';
import { count } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deleteInBatches, purgeAuditLog, purgeExpired } from './purge.ts';

const NOW = new Date('2025-06-30T12:00:00.000Z');
const daysAgo = (days: number, extraMs = 0) =>
  new Date(NOW.getTime() - days * 86_400_000 + extraMs);
const now = () => NOW;

describe('deleteInBatches', () => {
  it('repeats until a short batch and counts batches', async () => {
    const sizes = [5, 5, 5, 2];
    const limits: number[] = [];
    const result = await deleteInBatches(
      async (limit) => {
        limits.push(limit);
        return sizes.shift() ?? 0;
      },
      { batchSize: 5, pauseMs: 0 },
    );
    expect(result).toEqual({ deleted: 17, batches: 4 });
    expect(limits).toEqual([5, 5, 5, 5]);
  });

  it('finishes the running batch and then stops when aborted', async () => {
    const controller = new AbortController();
    let calls = 0;
    const result = await deleteInBatches(
      async () => {
        calls++;
        controller.abort();
        return 5;
      },
      { batchSize: 5, pauseMs: 0, signal: controller.signal },
    );
    expect(calls).toBe(1);
    expect(result).toEqual({ deleted: 5, batches: 1 });
  });
});

describe.skipIf(!hasTestDatabase())('purges (MySQL)', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await createTestDatabase();
  });
  afterAll(async () => {
    await t?.drop();
  });

  describe('purgeAuditLog', () => {
    beforeEach(async () => {
      await t.db.delete(auditToolCalls);
      await t.db.delete(auditAdminEvents);
    });

    const toolCall = (ts: Date, tag: string): typeof auditToolCalls.$inferInsert => ({
      ts,
      requestId: tag,
      username: 'alice',
      decision: 'allow',
      outcome: 'ok',
    });
    const adminEvent = (ts: Date, tag: string): typeof auditAdminEvents.$inferInsert => ({
      ts,
      requestId: tag,
      actorUsername: 'root',
      action: 'x.y',
      targetType: 'x',
    });

    it('deletes only rows older than the retention, in batches', async () => {
      await t.db.insert(auditToolCalls).values([
        ...Array.from({ length: 7 }, (_, i) => toolCall(daysAgo(100, i), `old-${i}`)),
        toolCall(daysAgo(90, 1), 'fresh-edge'), // 1 ms younger than the cutoff
        toolCall(daysAgo(10), 'fresh-10'),
        toolCall(NOW, 'fresh-now'),
      ]);
      await t.db
        .insert(auditAdminEvents)
        .values([
          ...Array.from({ length: 3 }, (_, i) => adminEvent(daysAgo(120, i), `old-${i}`)),
          adminEvent(daysAgo(5), 'fresh'),
        ]);

      const result = await purgeAuditLog(t.db, 90, { batchSize: 3, pauseMs: 0, now });
      expect(result.cutoff).toEqual(daysAgo(90));
      expect(result.toolCalls).toEqual({ deleted: 7, batches: 3 }); // 3 + 3 + 1
      expect(result.adminEvents).toEqual({ deleted: 3, batches: 1 }); // 3, then an empty one

      const left = await t.db.select().from(auditToolCalls);
      expect(left.map((r) => r.requestId).sort()).toEqual(['fresh-10', 'fresh-edge', 'fresh-now']);
      const eventsLeft = await t.db.select().from(auditAdminEvents);
      expect(eventsLeft.map((r) => r.requestId)).toEqual(['fresh']);
    });

    it('keeps younger rows even if their ids are lower than older rows (out-of-order inserts)', async () => {
      await t.db
        .insert(auditToolCalls)
        .values([toolCall(daysAgo(1), 'young-low-id'), toolCall(daysAgo(200), 'old-high-id')]);
      await purgeAuditLog(t.db, 90, { pauseMs: 0, now });
      const left = await t.db.select().from(auditToolCalls);
      expect(left.map((r) => r.requestId)).toEqual(['young-low-id']);
    });

    it('does nothing on empty tables or when nothing is old enough', async () => {
      expect(await purgeAuditLog(t.db, 90, { now })).toMatchObject({
        toolCalls: { deleted: 0, batches: 0 },
        adminEvents: { deleted: 0, batches: 0 },
      });
      await t.db.insert(auditToolCalls).values(toolCall(daysAgo(89), 'kept'));
      expect((await purgeAuditLog(t.db, 90, { now })).toolCalls.deleted).toBe(0);
    });

    it('honours a different retention', async () => {
      await t.db
        .insert(auditToolCalls)
        .values([toolCall(daysAgo(40), 'a'), toolCall(daysAgo(10), 'b')]);
      expect((await purgeAuditLog(t.db, 30, { now })).toolCalls.deleted).toBe(1);
    });

    it('stops between batches when aborted', async () => {
      await t.db
        .insert(auditToolCalls)
        .values(Array.from({ length: 9 }, (_, i) => toolCall(daysAgo(100, i), `o-${i}`)));
      const controller = new AbortController();
      controller.abort();
      const result = await purgeAuditLog(t.db, 90, {
        batchSize: 2,
        pauseMs: 0,
        now,
        signal: controller.signal,
      });
      expect(result.toolCalls.deleted).toBe(0);
      const [row] = await t.db.select({ n: count() }).from(auditToolCalls);
      expect(row?.n).toBe(9);
    });
  });

  describe('purgeExpired', () => {
    const userId = newId<UserId>();
    beforeAll(async () => {
      await t.db.insert(users).values({ id: userId, username: 'alice' });
    });
    beforeEach(async () => {
      await t.db.delete(sessions);
      await t.db.delete(userInvites);
      await t.db.delete(rateCounters);
    });

    const session = (tag: string, expiresAt: Date): typeof sessions.$inferInsert => ({
      idSha256: Buffer.alloc(32, tag.charCodeAt(0)),
      userId,
      csrfSecret: Buffer.alloc(32, 1),
      expiresAt,
    });
    const invite = (
      tag: string,
      expiresAt: Date,
      usedAt: Date | null,
    ): typeof userInvites.$inferInsert => ({
      id: newId<InviteId>(),
      userId,
      tokenSha256: Buffer.alloc(32, tag.charCodeAt(0)),
      expiresAt,
      usedAt,
    });

    it('removes expired sessions only', async () => {
      await t.db
        .insert(sessions)
        .values([
          session('a', daysAgo(1)),
          session('b', daysAgo(0, -1)),
          session('c', daysAgo(-1)),
        ]);
      const result = await purgeExpired(t.db, { now, pauseMs: 0 });
      expect(result.sessions.deleted).toBe(2);
      const left = await t.db.select().from(sessions);
      expect(left).toHaveLength(1);
      expect(left[0]?.expiresAt).toEqual(daysAgo(-1));
    });

    it('removes expired and used invites, keeps open ones', async () => {
      await t.db.insert(userInvites).values([
        invite('a', daysAgo(2), null), // expired
        invite('b', daysAgo(-2), daysAgo(1)), // used
        invite('c', daysAgo(2), daysAgo(3)), // both
        invite('d', daysAgo(-2), null), // open
      ]);
      const result = await purgeExpired(t.db, { now });
      expect(result.invites.deleted).toBe(3);
      const left = await t.db.select().from(userInvites);
      expect(left).toHaveLength(1);
      expect(left[0]?.usedAt).toBeNull();
    });

    it('removes old rate counter windows, keeps recent ones', async () => {
      await t.db.insert(rateCounters).values([
        { bucket: 'login:ip:1', windowStart: daysAgo(3), hits: 4 },
        { bucket: 'login:ip:1', windowStart: daysAgo(0, -60_000), hits: 1 },
        { bucket: 'login:ip:2', windowStart: daysAgo(2), hits: 9 },
      ]);
      const result = await purgeExpired(t.db, { now });
      expect(result.rateCounters.deleted).toBe(2);
      const left = await t.db.select().from(rateCounters);
      expect(left).toHaveLength(1);
      expect(left[0]?.windowStart).toEqual(daysAgo(0, -60_000));
    });

    it('works in batches', async () => {
      await t.db
        .insert(rateCounters)
        .values(
          Array.from({ length: 7 }, (_, i) => ({
            bucket: `b${i}`,
            windowStart: daysAgo(5),
            hits: 1,
          })),
        );
      const result = await purgeExpired(t.db, { now, batchSize: 3, pauseMs: 0 });
      expect(result.rateCounters).toEqual({ deleted: 7, batches: 3 });
    });
  });
});
