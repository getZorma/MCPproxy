/** Explicit success/failure value for expected outcomes. Throw only for bugs and infrastructure failures. */
export type Result<T, E = string> = { ok: true; value: T } | { ok: false; error: E };

export const Result = {
  ok<T>(value: T): Result<T, never> {
    return { ok: true, value };
  },
  err<E>(error: E): Result<never, E> {
    return { ok: false, error };
  },
} as const;
