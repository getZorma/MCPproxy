import { describe, expect, it } from 'vitest';
import { tokenNeedsReauth } from './token-policy.ts';

describe('tokenNeedsReauth', () => {
  it('asks for tokens that can reach destructive tools', () => {
    expect(tokenNeedsReauth(null)).toBe(true);
    expect(tokenNeedsReauth(undefined)).toBe(true);
    expect(tokenNeedsReauth('destructive')).toBe(true);
  });

  it('does not ask for tokens capped below destructive', () => {
    expect(tokenNeedsReauth('write')).toBe(false);
    expect(tokenNeedsReauth('read')).toBe(false);
  });
});
