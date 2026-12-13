import { describe, expect, it } from 'vitest';
import { EmailError } from './errors.ts';
import { DEFAULT_LIMIT, RESULT_BUDGET } from './limits.ts';
import {
  compact,
  decodeCursor,
  encodeCursor,
  fitToBudget,
  isoDate,
  pageArgs,
  paginate,
  pageSlice,
  scopeOf,
  truncate,
} from './shape.ts';

const size = (v: unknown) => JSON.stringify(v, null, 2).length;
const numbers = (n: number) => Array.from({ length: n }, (_, i) => i);

function invalidCursor(fn: () => unknown): EmailError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(EmailError);
    expect((err as EmailError).code).toBe('invalid_argument');
    return err as EmailError;
  }
  throw new Error('expected an invalid_argument error');
}

describe('cursors', () => {
  it('round-trips an offset within the same scope', () => {
    const scope = { folder: 'INBOX', unseen: true };
    expect(decodeCursor(encodeCursor(40, scope), scope)).toBe(40);
    expect(decodeCursor(encodeCursor(0, scope), scope)).toBe(0);
  });

  it('treats a missing or empty cursor as offset 0', () => {
    expect(decodeCursor(undefined, {})).toBe(0);
    expect(decodeCursor('', {})).toBe(0);
  });

  it('is independent of key order in the scope', () => {
    expect(decodeCursor(encodeCursor(3, { a: 1, b: 2 }), { b: 2, a: 1 })).toBe(3);
  });

  it('rejects a cursor from another scope', () => {
    const cursor = encodeCursor(20, { folder: 'INBOX' });
    const err = invalidCursor(() => decodeCursor(cursor, { folder: 'Archive' }));
    expect(err.details).toEqual({ fields: { cursor: 'invalid or from a different query' } });
  });

  it.each([
    ['not base64 json', '!!!'],
    ['json null', Buffer.from('null').toString('base64url')],
    ['json array', Buffer.from('[1,2]').toString('base64url')],
    ['json string', Buffer.from('"x"').toString('base64url')],
    ['empty object', Buffer.from('{}').toString('base64url')],
    ['text', 'hello world'],
  ])('rejects garbage: %s', (_name, cursor) => {
    invalidCursor(() => decodeCursor(cursor, {}));
  });

  it('rejects negative, fractional and non-numeric offsets', () => {
    const forged = (o: unknown) => {
      const valid = JSON.parse(
        Buffer.from(encodeCursor(0, {}), 'base64url').toString('utf8'),
      ) as Record<string, unknown>;
      return Buffer.from(JSON.stringify({ ...valid, o })).toString('base64url');
    };
    for (const o of [-1, 1.5, '3', null]) invalidCursor(() => decodeCursor(forged(o), {}));
    expect(decodeCursor(forged(7), {})).toBe(7);
  });

  it('scopeOf drops cursor and limit only', () => {
    expect(scopeOf({ folder: 'INBOX', limit: 5, cursor: 'x', unseen: false })).toEqual({
      folder: 'INBOX',
      unseen: false,
    });
  });
});

describe('pageArgs', () => {
  it('validates limit and cursor and documents them', () => {
    expect(pageArgs.limit.safeParse(1).success).toBe(true);
    expect(pageArgs.limit.safeParse(50).success).toBe(true);
    expect(pageArgs.limit.safeParse(51).success).toBe(false);
    expect(pageArgs.limit.safeParse(0).success).toBe(false);
    expect(pageArgs.limit.safeParse(1.5).success).toBe(false);
    expect(pageArgs.limit.safeParse(undefined).success).toBe(true);
    expect(pageArgs.cursor.safeParse('a'.repeat(501)).success).toBe(false);
    expect(pageArgs.limit.description).toContain('max 50');
    expect(pageArgs.cursor.description).toContain('next_cursor');
  });
});

describe('paginate', () => {
  it('slices by limit and continues with next_cursor', () => {
    const items = numbers(45);
    const first = paginate(items, { limit: 20 }, { folder: 'INBOX' });
    expect(first).toMatchObject({ folder: 'INBOX', count: 20, total: 45 });
    expect(first.items).toEqual(numbers(20));
    expect(first.truncated).toBeUndefined();

    const second = paginate(items, { limit: 20, cursor: first.next_cursor });
    expect(second.items).toEqual(items.slice(20, 40));
    const third = paginate(items, { limit: 20, cursor: second.next_cursor });
    expect(third.items).toEqual(items.slice(40));
    expect(third.next_cursor).toBeUndefined();
  });

  it('uses the default limit', () => {
    expect(paginate(numbers(100), {}).count).toBe(DEFAULT_LIMIT);
  });

  it('returns an empty last page for an offset past the end', () => {
    const cursor = encodeCursor(500, {});
    const page = paginate(numbers(3), { cursor });
    expect(page).toMatchObject({ items: [], count: 0, total: 3 });
    expect(page.next_cursor).toBeUndefined();
  });

  it('rejects a cursor of another query', () => {
    const first = paginate(numbers(100), { limit: 5, folder: 'INBOX' });
    invalidCursor(() =>
      paginate(numbers(100), { limit: 5, folder: 'Sent', cursor: first.next_cursor }),
    );
  });

  it('drops items from the end when the page exceeds the budget and continues after the last one', () => {
    const items = Array.from({ length: 50 }, (_, i) => ({ i, text: 'x'.repeat(2000) }));
    const first = paginate(items, { limit: 50 });
    expect(first.truncated).toBe(true);
    expect(size(first)).toBeLessThanOrEqual(RESULT_BUDGET);
    expect(first.count).toBeLessThan(50);
    expect(first.count).toBeGreaterThan(0);
    expect(first.items).toEqual(items.slice(0, first.count));
    expect(first.next_cursor).toBeDefined();

    const seen = [...first.items];
    let cursor = first.next_cursor;
    while (cursor) {
      const next = paginate(items, { limit: 50, cursor });
      seen.push(...next.items);
      cursor = next.next_cursor;
    }
    expect(seen).toEqual(items);
  });

  it('shrinks a single oversized item instead of exceeding the budget', () => {
    const page = paginate([{ body: 'y'.repeat(100_000) }], {});
    expect(size(page)).toBeLessThanOrEqual(RESULT_BUDGET);
    expect(page.truncated).toBe(true);
    expect(page.count).toBe(1);
  });
});

describe('pageSlice', () => {
  const uids = numbers(45).map((n) => 1000 - n);

  it('returns the first page with a cursor', () => {
    const slice = pageSlice(uids, { folder: 'INBOX', limit: 20 });
    expect(slice).toMatchObject({ offset: 0, total: 45 });
    expect(slice.page).toEqual(uids.slice(0, 20));
    expect(slice.nextCursor(20)).toBeDefined();
  });

  it('continues at the offset behind the returned items', () => {
    const args = { folder: 'INBOX', limit: 20 };
    const first = pageSlice(uids, args, '77');
    const second = pageSlice(uids, { ...args, cursor: first.nextCursor(20) }, '77');
    expect(second.offset).toBe(20);
    expect(second.page).toEqual(uids.slice(20, 40));
    const third = pageSlice(uids, { ...args, cursor: second.nextCursor(20) }, '77');
    expect(third.offset).toBe(40);
    expect(third.page).toEqual(uids.slice(40));
    expect(third.nextCursor(5)).toBeUndefined();
  });

  it('continues after fewer items than the page when the caller returned fewer', () => {
    const args = { limit: 20 };
    const first = pageSlice(uids, args);
    const second = pageSlice(uids, { ...args, cursor: first.nextCursor(7) });
    expect(second.offset).toBe(7);
    expect(second.page).toEqual(uids.slice(7, 27));
  });

  it('has no cursor when everything fits', () => {
    const slice = pageSlice([1, 2, 3], {});
    expect(slice.page).toEqual([1, 2, 3]);
    expect(slice.nextCursor(3)).toBeUndefined();
    expect(pageSlice([], {})).toMatchObject({ page: [], total: 0, offset: 0 });
  });

  it('uses the default limit', () => {
    expect(pageSlice(uids, {}).page).toHaveLength(DEFAULT_LIMIT);
  });

  it('rejects a cursor from another query or another extraScope', () => {
    const cursor = pageSlice(uids, { folder: 'INBOX', limit: 10 }, '77').nextCursor(10);
    expect(cursor).toBeDefined();
    invalidCursor(() => pageSlice(uids, { folder: 'Sent', limit: 10, cursor }, '77'));
    invalidCursor(() => pageSlice(uids, { folder: 'INBOX', limit: 10, cursor }, '78'));
    invalidCursor(() => pageSlice(uids, { folder: 'INBOX', limit: 10, cursor }));
    expect(pageSlice(uids, { folder: 'INBOX', limit: 10, cursor }, '77').offset).toBe(10);
  });

  it('ignores the limit when matching the cursor scope', () => {
    const cursor = pageSlice(uids, { folder: 'INBOX', limit: 10 }).nextCursor(10);
    expect(pageSlice(uids, { folder: 'INBOX', limit: 25, cursor }).offset).toBe(10);
  });

  it('rejects garbage cursors', () => {
    invalidCursor(() => pageSlice(uids, { cursor: 'garbage' }));
  });
});

describe('fitToBudget', () => {
  it('returns values within the budget unchanged', () => {
    const value = { a: [1, 2, 3], b: 'text' };
    expect(fitToBudget(value)).toBe(value);
  });

  it('halves huge strings and marks the result', () => {
    const value = { subject: 'Hi', body: 'a'.repeat(200_000) };
    const fitted = fitToBudget(value);
    expect(size(fitted)).toBeLessThanOrEqual(RESULT_BUDGET);
    expect(fitted).toMatchObject({ subject: 'Hi', truncated: true });
    expect(fitted.body.endsWith('…')).toBe(true);
    expect(fitted.body.length).toBeGreaterThan(1000);
    expect(value.body).toHaveLength(200_000);
  });

  it('halves huge arrays and keeps their head', () => {
    const value = { items: numbers(20_000) };
    const fitted = fitToBudget(value);
    expect(size(fitted)).toBeLessThanOrEqual(RESULT_BUDGET);
    expect(fitted.items.length).toBeLessThan(20_000);
    expect(fitted.items).toEqual(numbers(fitted.items.length));
    expect((fitted as Record<string, unknown>).truncated).toBe(true);
  });

  it('shrinks nested structures', () => {
    const value = {
      message: {
        attachments: Array.from({ length: 200 }, (_, i) => ({
          name: `f${i}`,
          note: 'n'.repeat(500),
        })),
      },
    };
    const fitted = fitToBudget(value);
    expect(size(fitted)).toBeLessThanOrEqual(RESULT_BUDGET);
    expect(fitted.message.attachments.length).toBeLessThan(200);
  });

  it('respects an explicit budget', () => {
    const fitted = fitToBudget({ text: 'z'.repeat(5000) }, 1000);
    expect(size(fitted)).toBeLessThanOrEqual(1000);
  });

  it('does not leave half of a surrogate pair when cutting strings', () => {
    const emoji = '😀';
    const fitted = fitToBudget({ text: emoji.repeat(40_000) });
    const text = fitted.text;
    expect(text.endsWith('…')).toBe(true);
    const body = text.slice(0, -1);
    expect(body.length % 2).toBe(0);
    expect(body).toBe(emoji.repeat(body.length / 2));
  });

  it('falls back to a text preview for a bare oversized string', () => {
    const fitted = fitToBudget('s'.repeat(100_000)) as unknown as Record<string, unknown>;
    expect(fitted.truncated).toBe(true);
    expect(typeof fitted.preview).toBe('string');
  });
});

describe('truncate', () => {
  it('returns text that fits unchanged', () => {
    expect(truncate('hello', 5)).toBe('hello');
    expect(truncate('', 3)).toBe('');
  });

  it('cuts to maxChars including the ellipsis', () => {
    expect(truncate('hello world', 6)).toBe('hello…');
    expect(truncate('hello world', 6)).toHaveLength(6);
    expect(truncate('ab', 1)).toBe('…');
  });

  it('returns an empty string for a non-positive limit', () => {
    expect(truncate('abc', 0)).toBe('');
    expect(truncate('abc', -4)).toBe('');
  });

  it('never splits a surrogate pair', () => {
    const text = 'a😀b😀c';
    // 'a😀b' is 4 units; the cut before the ellipsis would fall inside the second emoji
    expect(truncate(text, 6)).toBe('a😀b…');
    expect(truncate(text, 3)).toBe('a…');
    for (let max = 1; max < text.length; max++) {
      const out = truncate(text, max);
      expect(out.length).toBeLessThanOrEqual(max);
      expect(out.isWellFormed()).toBe(true);
    }
  });
});

describe('isoDate', () => {
  it('formats dates, strings and epoch milliseconds', () => {
    expect(isoDate(new Date('2025-03-04T05:06:07Z'))).toBe('2025-03-04T05:06:07.000Z');
    expect(isoDate('2025-03-04T06:06:07+01:00')).toBe('2025-03-04T05:06:07.000Z');
    expect(isoDate(Date.UTC(2025, 2, 4, 5, 6, 7))).toBe('2025-03-04T05:06:07.000Z');
    expect(isoDate(0)).toBe('1970-01-01T00:00:00.000Z');
  });

  it('returns undefined for missing or invalid values', () => {
    expect(isoDate(undefined)).toBeUndefined();
    expect(isoDate(null)).toBeUndefined();
    expect(isoDate('')).toBeUndefined();
    expect(isoDate('not a date')).toBeUndefined();
    expect(isoDate(new Date('nope'))).toBeUndefined();
    expect(isoDate(Number.NaN)).toBeUndefined();
  });
});

describe('compact', () => {
  it('drops undefined members only', () => {
    expect(compact({ a: 1, b: undefined, c: null, d: '', e: false })).toEqual({
      a: 1,
      c: null,
      d: '',
      e: false,
    });
  });
});
