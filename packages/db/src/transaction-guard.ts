import { AsyncLocalStorage } from 'node:async_hooks';

/*
 * Pool use inside a transaction.
 *
 * A query issued on the pool (instead of on the transaction handle `tx`) while a transaction of
 * the same pool is open takes a second connection while the first one is held. Under load every
 * connection ends up held by a transaction that waits for another connection (or for a row lock
 * held by such a transaction), and the whole pool stalls until MySQL's lock wait timeout.
 *
 * `createDb()` marks the async context of every transaction callback it runs, and the pool's
 * `query`, `execute` and `getConnection` check the marker. In development and tests the mistake
 * throws {@link TransactionPoolMisuseError} at the offending call; in production it is logged
 * (at most once a minute) and the query proceeds, bounded by the pool's acquire timeout.
 */

interface OpenTransaction {
  /** The pool the transaction's connection came from. */
  readonly client: object;
  open: boolean;
}

const scope = new AsyncLocalStorage<readonly OpenTransaction[]>();

/** Thrown (outside production) when the pool is used while one of its transactions is open. */
export class TransactionPoolMisuseError extends Error {
  constructor(what: string) {
    super(
      `${what} was called on the connection pool while a transaction from the same pool is ` +
        'open in this async context. Pass the transaction (`tx`) instead; a second connection ' +
        'can deadlock a saturated pool.',
    );
    this.name = 'TransactionPoolMisuseError';
  }
}

export type TransactionMisuseMode = 'throw' | 'log';

let modeOverride: TransactionMisuseMode | undefined;

/** For tests of the production behaviour; `undefined` restores the default. */
export function setTransactionMisuseMode(mode: TransactionMisuseMode | undefined): void {
  modeOverride = mode;
}

function currentMode(): TransactionMisuseMode {
  return modeOverride ?? (process.env.NODE_ENV === 'production' ? 'log' : 'throw');
}

const LOG_INTERVAL_MS = 60_000;
let lastLoggedAt = Number.NEGATIVE_INFINITY;

/**
 * True while a transaction is running in this async context, on `client` when given, otherwise
 * on any guarded pool.
 */
export function isTransactionOpen(client?: object): boolean {
  const open = scope.getStore();
  if (!open) return false;
  return open.some((t) => t.open && (client === undefined || t.client === client));
}

/** Throws (or logs in production) if a transaction on `client` is open in this context. */
export function assertNoOpenTransaction(client: object | undefined, what: string): void {
  if (!isTransactionOpen(client)) return;
  const error = new TransactionPoolMisuseError(what);
  if (currentMode() === 'throw') throw error;
  const now = Date.now();
  if (now - lastLoggedAt < LOG_INTERVAL_MS) return;
  lastLoggedAt = now;
  try {
    console.error(error.message, error.stack);
  } catch {
    // Logging must not break the query.
  }
}

/** Runs `fn` (a transaction callback) with the "transaction open on `client`" marker. */
export function runInOpenTransaction<T>(client: object, fn: () => Promise<T>): Promise<T> {
  const entry: OpenTransaction = { client, open: true };
  const parent = scope.getStore() ?? [];
  return scope.run([...parent, entry], async () => {
    try {
      return await fn();
    } finally {
      // Work started in the callback but still running afterwards may use the pool again.
      entry.open = false;
    }
  });
}

const GUARDED = Symbol.for('zorma.db.transaction-guard');

type Guardable = Record<PropertyKey, unknown>;

/**
 * Makes `query`, `execute` and `getConnection` of a mysql2 promise pool check that no
 * transaction from this pool is open in the calling async context. Idempotent.
 */
export function guardPool<P extends object>(pool: P): P {
  const target = pool as unknown as Guardable;
  if (target[GUARDED]) return pool;
  for (const method of ['query', 'execute', 'getConnection'] as const) {
    const original = target[method];
    if (typeof original !== 'function') continue;
    target[method] = function guarded(this: unknown, ...args: unknown[]) {
      assertNoOpenTransaction(pool, `pool.${method}()`);
      return (original as (...a: unknown[]) => unknown).apply(pool, args);
    };
  }
  Object.defineProperty(target, GUARDED, { value: true });
  return pool;
}
