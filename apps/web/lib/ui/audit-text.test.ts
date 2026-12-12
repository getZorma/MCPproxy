import { describe, expect, it } from 'vitest';
import {
  denyReasonLabel,
  formatBytes,
  formatDuration,
  formatUtc,
  outcomeLabel,
  prettyJson,
  safeText,
} from './audit-text.ts';

describe('safeText', () => {
  it('replaces control, zero-width and bidi characters', () => {
    expect(safeText('a\u202Eb\u0000c\u200Bd\ne')).toBe('a\uFFFDb\uFFFDc\uFFFDd\uFFFDe');
  });

  it('keeps line feeds and tabs in multiline mode only', () => {
    expect(safeText('a\n\tb', 100, { multiline: true })).toBe('a\n\tb');
    expect(safeText('a\n\tb')).toBe('a\uFFFD\uFFFDb');
  });

  it('cuts long values with an ellipsis', () => {
    expect(safeText('x'.repeat(10), 4)).toBe('xxxx…');
  });

  it('leaves markup alone: escaping is the renderer’s job', () => {
    expect(safeText('<img src=x onerror=alert(1)>')).toBe('<img src=x onerror=alert(1)>');
  });
});

describe('formatting', () => {
  it('formats UTC timestamps', () => {
    expect(formatUtc(new Date('2026-12-11T14:03:22.456Z'))).toBe('2026-12-11 14:03:22');
    expect(formatUtc(new Date('nope'))).toBe('—');
  });

  it('formats durations and sizes', () => {
    expect(formatDuration(null)).toBe('—');
    expect(formatDuration(42)).toBe('42 ms');
    expect(formatDuration(1500)).toBe('1.50 s');
    expect(formatDuration(25_000)).toBe('25.0 s');
    expect(formatDuration(125_000)).toBe('2 min 5 s');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KiB');
  });

  it('labels known reasons and outcomes, and sanitizes unknown ones', () => {
    expect(denyReasonLabel(null)).toBeNull();
    expect(denyReasonLabel('no_grant')).toBe('No matching grant');
    expect(denyReasonLabel('weird\u202E')).toBe('weird\uFFFD');
    expect(outcomeLabel('upstream_error')).toBe('Upstream error');
    expect(outcomeLabel('???')).toBe('???');
  });

  it('pretty-prints JSON without throwing', () => {
    expect(prettyJson({ a: 1 })).toBe('{\n  "a": 1\n}');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(prettyJson(cyclic)).toBe('[unserializable value]');
    expect(prettyJson(undefined)).toBe('null');
  });
});
