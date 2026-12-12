import { describe, expect, it } from 'vitest';
import { diffRows } from './audit-diff.ts';

describe('diffRows', () => {
  it('shows nothing for events without a diff', () => {
    expect(diffRows(null)).toEqual([]);
    expect(diffRows(undefined)).toEqual([]);
  });

  it('turns scalar before/after into one row', () => {
    expect(diffRows({ before: 90, after: 30 })).toEqual([
      { field: 'value', before: '90', after: '30' },
    ]);
  });

  it('lists only changed leaves of nested objects, marking added and removed fields', () => {
    expect(
      diffRows({
        before: { enabled: true, tls: { mode: 'system' }, note: 'x' },
        after: { enabled: false, tls: { mode: 'system' }, extra: [1, 2] },
      }),
    ).toEqual([
      { field: 'enabled', before: 'true', after: 'false' },
      { field: 'note', before: '"x"', after: undefined },
      { field: 'extra', before: undefined, after: '[1,2]' },
    ]);
  });

  it('lists a diff of another shape as plain values', () => {
    expect(diffRows({ role: 'admin', via: { kind: 'invite' } })).toEqual([
      { field: 'role', before: undefined, after: '"admin"' },
      { field: 'via.kind', before: undefined, after: '"invite"' },
    ]);
    expect(diffRows('text')).toEqual([{ field: 'value', before: undefined, after: '"text"' }]);
  });

  it('sanitizes untrusted values and keys', () => {
    const [row] = diffRows({ before: { 'k\u202Ey': 'a\u202Eb' }, after: { 'k\u202Ey': 'c' } });
    expect(row).toEqual({ field: 'k\uFFFDy', before: '"a\uFFFDb"', after: '"c"' });
  });

  it('caps the number of rows', () => {
    const after = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`f${i}`, i]));
    expect(diffRows({ before: {}, after })).toHaveLength(100);
  });
});
