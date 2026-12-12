import { describe, expect, it } from 'vitest';
import { describeUserAgent, formatUtc } from './account-format.ts';

describe('formatUtc', () => {
  it('formats in UTC to the minute', () => {
    expect(formatUtc(new Date('2026-12-11T14:03:59.999Z'))).toBe('2026-12-11 14:03 UTC');
  });
  it('says Never for no date', () => {
    expect(formatUtc(null)).toBe('Never');
  });
});

describe('describeUserAgent', () => {
  it('recognises common browsers and systems', () => {
    expect(
      describeUserAgent(
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
      ),
    ).toBe('Chrome on Linux');
    expect(
      describeUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36 Edg/130.0',
      ),
    ).toBe('Edge on Windows');
    expect(
      describeUserAgent(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7; rv:130.0) Gecko/20100101 Firefox/130.0',
      ),
    ).toBe('Firefox on macOS');
  });
  it('falls back safely', () => {
    expect(describeUserAgent(null)).toBe('Unknown device');
    expect(describeUserAgent('something odd')).toBe('Unknown device');
    expect(describeUserAgent('curl/8.5.0')).toBe('curl');
  });
});
