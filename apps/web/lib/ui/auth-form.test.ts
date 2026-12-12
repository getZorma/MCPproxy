import { describe, expect, it } from 'vitest';
import { normalizeCode, rateLimitMessage } from './auth-form.ts';

describe('rateLimitMessage', () => {
  it('counts seconds, then minutes, rounding up', () => {
    expect(rateLimitMessage(1)).toBe('Too many attempts. Try again in 1 second.');
    expect(rateLimitMessage(12_300)).toBe('Too many attempts. Try again in 13 seconds.');
    expect(rateLimitMessage(60_000)).toBe('Too many attempts. Try again in 1 minute.');
    expect(rateLimitMessage(15 * 60_000)).toBe('Too many attempts. Try again in 15 minutes.');
  });
});

describe('normalizeCode', () => {
  it('accepts a code typed with a space or dash', () => {
    expect(normalizeCode('123 456')).toBe('123456');
    expect(normalizeCode(' 123-456 ')).toBe('123456');
  });
  it('leaves recovery codes alone apart from trimming', () => {
    expect(normalizeCode(' ABCD-EFGH-JKMN-PQRS ')).toBe('ABCD-EFGH-JKMN-PQRS');
  });
});
