import type { SettingKey } from '@zorma/core';
import { describe, expect, it } from 'vitest';
import { applyInDependencyOrder, type SetResult } from './settings-apply.ts';

const ok: SetResult = { ok: true };
const invalid: SetResult = { ok: false, error: { code: 'validation_failed', message: 'order' } };

describe('applyInDependencyOrder', () => {
  it('retries a write that failed only because of the order', async () => {
    // default 10 → 50 together with max 20 → 60: the default can only go up after the maximum.
    const state = { 'token.default_lifetime_days': 10, 'token.max_lifetime_days': 20 };
    const calls: string[] = [];
    const failure = await applyInDependencyOrder(
      [
        ['token.default_lifetime_days', 50],
        ['token.max_lifetime_days', 60],
      ],
      async (key, value) => {
        calls.push(`${key}=${value}`);
        const next = { ...state, [key]: value } as typeof state;
        if (next['token.default_lifetime_days'] > next['token.max_lifetime_days']) return invalid;
        Object.assign(state, next);
        return ok;
      },
    );
    expect(failure).toBeNull();
    expect(state).toEqual({ 'token.default_lifetime_days': 50, 'token.max_lifetime_days': 60 });
    expect(calls).toEqual([
      'token.default_lifetime_days=50',
      'token.max_lifetime_days=60',
      'token.default_lifetime_days=50',
    ]);
  });

  it('gives up when no order works', async () => {
    const failure = await applyInDependencyOrder(
      [['audit.retention_days', 5]],
      async () => invalid,
    );
    expect(failure?.message).toBe('order');
  });

  it('stops at once on other failures', async () => {
    const seen: SettingKey[] = [];
    const failure = await applyInDependencyOrder(
      [
        ['audit.retention_days', 5],
        ['token.max_lifetime_days', 6],
      ],
      async (key) => {
        seen.push(key);
        return { ok: false, error: { code: 'reauth_required', message: 'again' } };
      },
    );
    expect(failure?.code).toBe('reauth_required');
    expect(seen).toEqual(['audit.retention_days']);
  });
});
