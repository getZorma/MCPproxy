import { describe, expect, it } from 'vitest';
import { firstParam, hrefWithParams } from './search-params.ts';

describe('search params', () => {
  it('reads the first non-empty value', () => {
    expect(firstParam({ q: ['a', 'b'] }, 'q')).toBe('a');
    expect(firstParam({ q: '' }, 'q')).toBeUndefined();
    expect(firstParam({}, 'q')).toBeUndefined();
  });

  it('applies updates, removes empty values and keeps the rest', () => {
    const href = hrefWithParams(
      '/audit',
      { q: 'vm', status: 'ok', cursor: 'abc' },
      {
        status: 'denied',
        cursor: null,
      },
    );
    expect(href).toBe('/audit?q=vm&status=denied');
  });

  it('returns the bare path without parameters', () => {
    expect(hrefWithParams('/audit', { q: 'x' }, { q: '' })).toBe('/audit');
  });

  it('preserves repeated parameters', () => {
    expect(hrefWithParams('/x', { tag: ['a', 'b'] }, { page: '2' })).toBe('/x?tag=a&tag=b&page=2');
  });
});
