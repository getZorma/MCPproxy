import type { SettingKey } from '@zorma/core';

export interface SetFailure {
  code: string;
  message: string;
}

export type SetResult = { ok: true } | { ok: false; error: SetFailure };

/**
 * Writes several settings one by one. Two settings that depend on each other (default token
 * lifetime ≤ maximum, idle ≤ absolute timeout) may need a particular order, because the
 * settings service checks the rules after every single write. A write that fails validation is
 * retried after the others; the pass stops when nothing more can be written. Any other failure
 * (forbidden, re-authentication needed) stops at once. Returns the first failure left, if any.
 */
export async function applyInDependencyOrder(
  changes: readonly (readonly [SettingKey, number])[],
  set: (key: SettingKey, value: number) => Promise<SetResult>,
): Promise<SetFailure | null> {
  let pending = [...changes];
  let lastFailure: SetFailure | null = null;
  while (pending.length > 0) {
    const retry: (readonly [SettingKey, number])[] = [];
    for (const change of pending) {
      const result = await set(change[0], change[1]);
      if (result.ok) continue;
      if (result.error.code !== 'validation_failed') return result.error;
      lastFailure = result.error;
      retry.push(change);
    }
    if (retry.length === pending.length) return lastFailure;
    pending = retry;
  }
  return null;
}
