import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor, sliceKeysetPage } from './cursor.ts';

describe('cursor encoding', () => {
  it('round-trips and is URL safe', () => {
    const encoded = encodeCursor({ dir: 'older', key: '9007199254740993' });
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(encoded)).toEqual({ dir: 'older', key: '9007199254740993' });
  });

  it('treats missing or malformed input as the first page', () => {
    expect(decodeCursor(undefined)).toBeNull();
    expect(decodeCursor('')).toBeNull();
    expect(decodeCursor('not base64 json!')).toBeNull();
    expect(decodeCursor(Buffer.from('{"d":"sideways","k":"1"}').toString('base64url'))).toBeNull();
    expect(decodeCursor(Buffer.from('{"d":"older"}').toString('base64url'))).toBeNull();
    expect(decodeCursor('a'.repeat(1000))).toBeNull();
  });
});

describe('sliceKeysetPage', () => {
  const key = (n: number) => String(n);
  const desc = (from: number, count: number) => Array.from({ length: count }, (_, i) => from - i);

  it('first page with more rows offers only Older', () => {
    const page = sliceKeysetPage(desc(10, 4), { limit: 3, cursor: null, keyOf: key });
    expect(page.rows).toEqual([10, 9, 8]);
    expect(page.newer).toBeNull();
    expect(decodeCursor(page.older)).toEqual({ dir: 'older', key: '8' });
  });

  it('last page reached through Older offers Newer but no Older', () => {
    const cursor = decodeCursor(encodeCursor({ dir: 'older', key: '8' }));
    const page = sliceKeysetPage([7, 6], { limit: 3, cursor, keyOf: key });
    expect(page.rows).toEqual([7, 6]);
    expect(page.older).toBeNull();
    expect(decodeCursor(page.newer)).toEqual({ dir: 'newer', key: '7' });
  });

  it('going Newer restores display order and keeps Older available', () => {
    const cursor = decodeCursor(encodeCursor({ dir: 'newer', key: '5' }));
    const page = sliceKeysetPage([6, 7, 8, 9], { limit: 3, cursor, keyOf: key });
    expect(page.rows).toEqual([8, 7, 6]);
    expect(decodeCursor(page.older)).toEqual({ dir: 'older', key: '6' });
    expect(decodeCursor(page.newer)).toEqual({ dir: 'newer', key: '8' });
  });

  it('reaching the newest page through Newer drops the Newer link', () => {
    const cursor = decodeCursor(encodeCursor({ dir: 'newer', key: '8' }));
    const page = sliceKeysetPage([9, 10], { limit: 3, cursor, keyOf: key });
    expect(page.rows).toEqual([10, 9]);
    expect(page.newer).toBeNull();
    expect(page.older).not.toBeNull();
  });

  it('an empty page has no links', () => {
    expect(sliceKeysetPage([], { limit: 3, cursor: null, keyOf: key })).toEqual({
      rows: [],
      newer: null,
      older: null,
    });
  });
});
