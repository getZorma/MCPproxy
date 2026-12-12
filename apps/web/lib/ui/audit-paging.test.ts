import { describe, expect, it } from 'vitest';
import { FIRST_PAGE, MAX_BACK, pageHref, pagerLinks, parseBack } from './audit-paging.ts';

describe('pagerLinks', () => {
  it('has no "Newer" on the first page and "Older" only with a next cursor', () => {
    expect(pagerLinks({ cursor: null, back: [] }, null)).toEqual({ newer: null, older: null });
    expect(pagerLinks({ cursor: null, back: [] }, 'c1')).toEqual({
      newer: null,
      older: { cursor: 'c1', back: [FIRST_PAGE] },
    });
  });

  it('walks forward and back through the pages', () => {
    const page2 = pagerLinks({ cursor: null, back: [] }, 'c1').older!;
    const page3 = pagerLinks(page2, 'c2').older!;
    expect(page3).toEqual({ cursor: 'c2', back: ['.', 'c1'] });

    const back1 = pagerLinks(page3, null).newer!;
    expect(back1).toEqual({ cursor: 'c1', back: ['.'] });
    const back2 = pagerLinks(back1, 'c2').newer!;
    expect(back2).toEqual({ cursor: null, back: [] });
  });

  it('falls back to the first page when the history was lost', () => {
    expect(pagerLinks({ cursor: 'c9', back: [] }, null).newer).toEqual({ cursor: null, back: [] });
  });

  it('caps the history', () => {
    let state = { cursor: null as string | null, back: [] as string[] };
    for (let i = 0; i < MAX_BACK + 5; i++) {
      state = pagerLinks(state, `c${i}`).older!;
    }
    expect(state.back).toHaveLength(MAX_BACK);
    expect(state.back.at(-1)).toBe(`c${MAX_BACK + 3}`);
  });
});

describe('parseBack', () => {
  it('accepts cursors and the first-page marker', () => {
    expect(parseBack('.,abc_-9')).toEqual(['.', 'abc_-9']);
    expect(parseBack(undefined)).toEqual([]);
  });

  it('rejects anything else wholesale', () => {
    expect(parseBack('a,<b>')).toEqual([]);
    expect(parseBack(Array.from({ length: 50 }, () => 'a').join(','))).toEqual([]);
    expect(parseBack('a,,b')).toEqual([]);
  });
});

describe('pageHref', () => {
  it('keeps filters and writes cursor and back', () => {
    expect(
      pageHref('/audit', { decision: 'deny', cursor: 'old' }, { cursor: 'n', back: ['.'] }),
    ).toBe('/audit?decision=deny&cursor=n&back=.');
    expect(
      pageHref('/audit', { decision: 'deny', cursor: 'x', back: '.' }, { cursor: null, back: [] }),
    ).toBe('/audit?decision=deny');
  });
});
