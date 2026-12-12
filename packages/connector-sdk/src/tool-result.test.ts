import { describe, expect, it } from 'vitest';
import { classifyFailureCode, ok, toolError, toolFailure } from './tool-result.ts';

describe('toolFailure', () => {
  it('shows code, message and retryable, and keeps the audit facts apart', () => {
    const result = toolFailure({
      code: 'unavailable',
      message: 'Could not reach the upstream.',
      retryable: true,
      upstreamStatus: 503,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      code: 'unavailable',
      message: 'Could not reach the upstream.',
      retryable: true,
    });
    expect(result.content[0]).toMatchObject({ type: 'text' });
    expect(JSON.stringify(result.content)).not.toContain('503');
    expect(result.failure).toEqual({ code: 'unavailable', upstreamStatus: 503 });
  });

  it('leaves results of the older helpers unchanged', () => {
    expect(toolError('nope')).not.toHaveProperty('failure');
    expect(ok({ a: 1 })).not.toHaveProperty('failure');
  });
});

describe('classifyFailureCode', () => {
  it('separates upstream failures and timeouts from tool errors', () => {
    for (const code of ['unavailable', 'unauthenticated', 'tls_error', 'upstream_error']) {
      expect(classifyFailureCode(code)).toBe('upstream');
    }
    expect(classifyFailureCode('timeout')).toBe('timeout');
    for (const code of ['invalid_argument', 'not_found', 'permission_denied', 'conflict', 'x']) {
      expect(classifyFailureCode(code)).toBe('tool');
    }
    expect(classifyFailureCode(undefined)).toBe('tool');
  });
});
