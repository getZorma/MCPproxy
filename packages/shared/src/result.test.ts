import { describe, expect, it } from 'vitest';
import { AppError, ErrorCode, isAppError } from './errors.ts';
import { Result } from './result.ts';

describe('Result', () => {
  it('narrows on ok', () => {
    const r: Result<number> = Math.random() >= 0 ? Result.ok(1) : Result.err('x');
    expect(r.ok ? r.value : r.error).toBe(1);
    expect(Result.err('nope')).toEqual({ ok: false, error: 'nope' });
  });

  it('carries error codes', () => {
    const e = new AppError(ErrorCode.NotFound, 'missing', { details: { id: 'x' } });
    expect(isAppError(e)).toBe(true);
    expect(e.code).toBe('not_found');
    expect(e.details).toEqual({ id: 'x' });
  });
});
