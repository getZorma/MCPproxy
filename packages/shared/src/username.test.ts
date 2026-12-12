import { describe, expect, it } from 'vitest';
import { isValidUsername, USERNAME_MAX_LENGTH, usernameSchema } from './domain.ts';

describe('the username rule', () => {
  it.each(['abc', 'e2e-admin', 'first.admin', 'A_1', 'x'.repeat(USERNAME_MAX_LENGTH)])(
    'accepts %s',
    (name) => {
      expect(isValidUsername(name)).toBe(true);
    },
  );

  it.each([
    '',
    'a',
    'ab',
    '.abc',
    '_abc',
    'a b',
    'admin@example',
    'müller',
    'x'.repeat(USERNAME_MAX_LENGTH + 1),
  ])('refuses %j', (name) => {
    expect(isValidUsername(name)).toBe(false);
  });

  it('trims before checking and explains the rule', () => {
    expect(usernameSchema.parse('  alice ')).toBe('alice');
    const failed = usernameSchema.safeParse('a');
    expect(failed.success).toBe(false);
    expect(failed.error?.issues[0]?.message).toMatch(/3–64 letters/);
  });
});
