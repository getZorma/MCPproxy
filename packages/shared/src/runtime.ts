const KEY = Symbol.for('zorma.runtime');

/**
 * Process-wide singletons (pool, runtime registry, caches, scheduler flag). Next.js may evaluate
 * a module more than once, so module-level variables are not reliable singletons; everything
 * lives on one object stored on `globalThis[Symbol.for('zorma.runtime')]`.
 *
 * Packages extend this interface via declaration merging:
 * `declare module '@zorma/shared' { interface ZormaRuntime { pool?: Pool } }`.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface ZormaRuntime {}

export function getRuntime(): ZormaRuntime {
  const g = globalThis as typeof globalThis & { [KEY]?: ZormaRuntime };
  return (g[KEY] ??= {});
}
