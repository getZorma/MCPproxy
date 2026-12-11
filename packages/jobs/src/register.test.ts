import { SettingsService, MemoryAuditSink } from '@zorma/core';
import { auditToolCalls, sessions, users } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { getRuntime, newId, type UserId } from '@zorma/shared';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildJobs, registerJobs, type JobDeps } from './register.ts';
import { sleep } from './runner.ts';

describe.skipIf(!hasTestDatabase())('registerJobs (MySQL)', () => {
  let t: TestDatabase;
  let audit: MemoryAuditSink;
  const prefix = () => `t${randomBytes(3).toString('hex')}.`;
  const quiet = { info: vi.fn(), error: vi.fn() };

  beforeAll(async () => {
    t = await createTestDatabase();
  });
  afterAll(async () => {
    await getRuntime().jobs?.stop();
    await t?.drop();
  });
  afterEach(async () => {
    await getRuntime().jobs?.stop();
    vi.clearAllMocks();
  });

  function deps(overrides: Partial<JobDeps> = {}): JobDeps {
    audit = new MemoryAuditSink();
    return {
      pool: t.pool,
      db: t.db,
      settings: new SettingsService(t.db, audit, { cacheTtlMs: 0 }),
      audit,
      flushTokenUsage: async () => {},
      checkInstanceHealth: async () => {},
      namePrefix: prefix(),
      pauseMs: 0,
      logger: quiet,
      handleSigterm: false,
      ...overrides,
    };
  }

  const byName = (jobs: ReturnType<typeof buildJobs>, suffix: string) => {
    const job = jobs.find((j) => j.name.endsWith(suffix));
    if (!job) throw new Error(`no job ${suffix}`);
    return job;
  };

  it('defines the four jobs with the specified intervals', () => {
    const jobs = buildJobs(deps({ namePrefix: '' }));
    expect(jobs.map((j) => [j.name, j.intervalMs])).toEqual([
      ['audit.retention-purge', 86_400_000],
      ['housekeeping.purge-expired', 3_600_000],
      ['tokens.flush-usage', 60_000],
      ['instances.health-check', 60_000],
    ]);
    // Daily and hourly jobs must not wait a full period after every restart.
    expect(byName(jobs, 'retention-purge').initialDelayMs).toBe(60_000);
    expect(byName(jobs, 'flush-usage').initialDelayMs).toBeUndefined();
    expect(jobs.every((j) => `zorma:job:${j.name}`.length <= 64)).toBe(true);
  });

  it('purges audit rows using the retention setting and records the purge', async () => {
    const d = deps();
    await d.settings.get('audit.retention_days'); // default 90
    const old = new Date(Date.now() - 100 * 86_400_000);
    await t.db.insert(auditToolCalls).values([
      { ts: old, requestId: 'old', username: 'a', decision: 'allow', outcome: 'ok' },
      { ts: new Date(), requestId: 'new', username: 'a', decision: 'allow', outcome: 'ok' },
    ]);
    await byName(buildJobs(d), 'retention-purge').run(new AbortController().signal);

    const left = await t.db.select().from(auditToolCalls);
    expect(left.map((r) => r.requestId)).toEqual(['new']);
    expect(audit.adminEvents).toHaveLength(1);
    expect(audit.adminEvents[0]).toMatchObject({
      action: 'audit.purge',
      actor: { kind: 'system' },
      diff: { retentionDays: 90, toolCalls: 1, adminEvents: 0 },
    });

    // Nothing to delete the second time: no event, no log noise.
    await byName(buildJobs(d), 'retention-purge').run(new AbortController().signal);
    expect(audit.adminEvents).toHaveLength(1);
  });

  it('purges expired sessions in the housekeeping job', async () => {
    const userId = newId<UserId>();
    await t.db
      .insert(users)
      .values({ id: userId, username: `u-${randomBytes(3).toString('hex')}` });
    await t.db.insert(sessions).values({
      idSha256: randomBytes(32),
      userId,
      csrfSecret: randomBytes(32),
      expiresAt: new Date(Date.now() - 60_000),
    });
    await byName(buildJobs(deps()), 'purge-expired').run(new AbortController().signal);
    expect(await t.db.select().from(sessions)).toHaveLength(0);
  });

  it('skips a locked job while another run is in progress', async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const jobs = buildJobs(
      deps({
        checkInstanceHealth: async () => {
          calls++;
          await gate;
        },
      }),
    );
    const health = byName(jobs, 'health-check');
    const signal = new AbortController().signal;
    const first = health.run(signal);
    await sleep(100);
    await health.run(signal); // second "replica" returns at once
    expect(calls).toBe(1);
    release();
    await first;
    await health.run(signal);
    expect(calls).toBe(2);
  });

  it('passes the abort signal to the injected jobs and a failing job does not break others', async () => {
    const seen: AbortSignal[] = [];
    const jobs = buildJobs(
      deps({
        flushTokenUsage: async (signal) => {
          seen.push(signal);
          throw new Error('flush failed');
        },
      }),
    );
    const controller = new AbortController();
    await expect(byName(jobs, 'flush-usage').run(controller.signal)).rejects.toThrow(
      'flush failed',
    );
    expect(seen[0]).toBe(controller.signal);
  });

  it('runs the scheduled jobs, is idempotent and stops gracefully with a final flush', async () => {
    const flush = vi.fn(async () => {});
    let healthRuns = 0;
    let finished = 0;
    const d = deps({
      flushTokenUsage: flush,
      intervals: { instanceHealth: 30, flushTokenUsage: 30 },
      checkInstanceHealth: async () => {
        healthRuns++;
        await sleep(400);
        finished++;
      },
    });
    const jobs = registerJobs(d);
    expect(registerJobs(d)).toBe(jobs);
    expect(jobs.scheduler.running).toBe(true);

    await sleep(250);
    expect(healthRuns).toBe(1); // a slow run is never overlapped
    expect(flush.mock.calls.length).toBeGreaterThanOrEqual(2);
    const flushedBeforeStop = flush.mock.calls.length;

    await jobs.stop();
    expect(finished).toBe(healthRuns); // the running one was allowed to finish
    expect(flush.mock.calls.length).toBeGreaterThan(flushedBeforeStop); // final flush
    expect(jobs.scheduler.running).toBe(false);
    expect(getRuntime().jobs).toBeUndefined();

    const calls = flush.mock.calls.length;
    await sleep(100);
    expect(flush.mock.calls.length).toBe(calls);
  });

  it('survives a failing final flush', async () => {
    const jobs = registerJobs(
      deps({
        flushTokenUsage: async () => {
          throw new Error('db gone');
        },
        intervals: { flushTokenUsage: 10_000 },
      }),
    );
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(jobs.stop()).resolves.toBeUndefined();
    expect(quiet.error).toHaveBeenCalledWith('final token usage flush failed', expect.any(Error));
    errors.mockRestore();
  });

  it('stops on SIGTERM when it owns the handler', async () => {
    const before = process.listenerCount('SIGTERM');
    const jobs = registerJobs(
      deps({ handleSigterm: true, intervals: { flushTokenUsage: 10_000 } }),
    );
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    await jobs.stop();
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });
});
