import { describe, expect, it } from 'vitest';
import {
  describeAgo,
  describeExpiry,
  expiryChoice,
  expiryFromDate,
  EXPIRY_WARNING_DAYS,
} from './token-time.ts';

const now = new Date('2026-12-11T12:00:00.000Z');
const after = (ms: number) => new Date(now.getTime() + ms);
const DAY = 86_400_000;

describe('describeExpiry', () => {
  it('counts down in the largest whole unit', () => {
    expect(describeExpiry(after(42 * DAY + 5), now)).toEqual({ text: 'in 42 days', state: 'ok' });
    expect(describeExpiry(after(5 * 3_600_000), now)).toEqual({
      text: 'in 5 hours',
      state: 'soon',
    });
    expect(describeExpiry(after(30_000), now)).toEqual({ text: 'in 1 minute', state: 'soon' });
  });

  it('warns under fourteen days, not at fourteen', () => {
    expect(describeExpiry(after(EXPIRY_WARNING_DAYS * DAY - 1), now).state).toBe('soon');
    expect(describeExpiry(after(EXPIRY_WARNING_DAYS * DAY), now).state).toBe('ok');
  });

  it('reports expired and never-expiring tokens', () => {
    expect(describeExpiry(after(-3 * DAY), now)).toEqual({
      text: 'expired 3 days ago',
      state: 'expired',
    });
    expect(describeExpiry(now, now).state).toBe('expired');
    expect(describeExpiry(null, now)).toEqual({ text: 'never', state: 'ok' });
  });
});

describe('describeAgo', () => {
  it('rounds down to a readable span', () => {
    expect(describeAgo(after(-10_000), now)).toBe('just now');
    expect(describeAgo(after(-61_000), now)).toBe('1 minute ago');
    expect(describeAgo(after(-2 * DAY), now)).toBe('2 days ago');
  });
});

describe('expiry choice', () => {
  it('offers the default, the latest and the earliest date', () => {
    expect(expiryChoice({ defaultLifetimeDays: 90, maxLifetimeDays: 365 }, now)).toEqual({
      defaultOn: '2027-03-11',
      maxOn: '2027-12-11',
      minOn: '2026-12-12',
    });
  });

  it('never defaults beyond the maximum', () => {
    expect(expiryChoice({ defaultLifetimeDays: 90, maxLifetimeDays: 30 }, now).defaultOn).toBe(
      '2027-01-10',
    );
  });

  it('ends the chosen day, clamped to the maximum lifetime', () => {
    expect(expiryFromDate('2027-01-01', 365, now)?.toISOString()).toBe('2027-01-01T23:59:59.000Z');
    expect(expiryFromDate('2027-12-11', 365, now)?.toISOString()).toBe('2027-12-11T12:00:00.000Z');
    expect(expiryFromDate('', 365, now)).toBeNull();
    expect(expiryFromDate('soon', 365, now)).toBeNull();
  });
});
