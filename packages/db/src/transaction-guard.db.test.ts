import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb } from './client.ts';
import { createPool, LOCK_WAIT_TIMEOUT_SECONDS, POOL_ACQUIRE_TIMEOUT } from './pool.ts';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './testing.ts';
import {
  isTransactionOpen,
  setTransactionMisuseMode,
  TransactionPoolMisuseError,
} from './transaction-guard.ts';

/** Drizzle wraps errors of a query in `DrizzleQueryError`; the guard's error is its cause. */
const isMisuse = (error: unknown): boolean =>
  error instanceof TransactionPoolMisuseError ||
  (error instanceof Error && error.cause instanceof TransactionPoolMisuseError);

describe.skipIf(!hasTestDatabase())('pool use inside a transaction (MySQL)', () => {
  let t: TestDatabase;

  beforeAll(async () => {
    t = await createTestDatabase();
  });
  afterAll(async () => {
    await t?.drop();
  });
  afterEach(() => {
    setTransactionMisuseMode(undefined);
    vi.restoreAllMocks();
  });

  it('refuses a pool query while a transaction of the same pool is open', async () => {
    await expect(
      t.db.transaction(async (tx) => {
        await tx.execute(sql`select 1`);
        expect(isTransactionOpen(t.pool)).toBe(true);
        await t.db.execute(sql`select 2`);
      }),
    ).rejects.toSatisfy(isMisuse);
  });

  it('refuses raw pool queries and a second pool transaction as well', async () => {
    await expect(
      t.db.transaction(async () => {
        await t.pool.query('select 1');
      }),
    ).rejects.toSatisfy(isMisuse);
    await expect(
      t.db.transaction(async () => {
        await t.db.transaction(async () => undefined);
      }),
    ).rejects.toSatisfy(isMisuse);
  });

  it('allows the transaction handle, savepoints, other pools and the pool afterwards', async () => {
    const other = await createTestDatabase();
    try {
      let late: Promise<unknown> = Promise.resolve();
      await t.db.transaction(async (tx) => {
        await tx.execute(sql`select 1`);
        await tx.transaction(async (inner) => inner.execute(sql`select 2`));
        await other.db.execute(sql`select 3`);
        // Started inside, runs after the commit: no longer inside the transaction.
        late = new Promise((resolve) => setTimeout(resolve, 20)).then(() =>
          t.db.execute(sql`select 4`),
        );
      });
      await late;
      expect(isTransactionOpen()).toBe(false);
      await t.db.execute(sql`select 5`);
    } finally {
      await other.drop();
    }
  });

  it('only logs in production mode', async () => {
    setTransactionMisuseMode('log');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await t.db.transaction(async () => {
      await t.db.execute(sql`select 1`);
    });
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0]?.[0])).toContain('Pass the transaction');
  });

  it('sets a short InnoDB lock wait timeout on every connection', async () => {
    const [rows] = await t.pool.query('select @@session.innodb_lock_wait_timeout as v');
    expect(Number((rows as { v: unknown }[])[0]?.v)).toBe(LOCK_WAIT_TIMEOUT_SECONDS);
  });

  it('fails a wait for a connection after the acquire timeout instead of stalling', async () => {
    const pool = createPool(t.url, { connectionLimit: 1 }, { acquireTimeoutMs: 200 });
    const db = createDb(pool);
    try {
      const held = await pool.getConnection();
      const started = Date.now();
      await expect(db.execute(sql`select 1`)).rejects.toMatchObject({
        cause: expect.objectContaining({ code: POOL_ACQUIRE_TIMEOUT }),
      });
      expect(Date.now() - started).toBeLessThan(2_000);
      held.release();
      // The connection that arrived late went back to the pool and serves the next query.
      await db.execute(sql`select 1`);
    } finally {
      await pool.end();
    }
  });
});
