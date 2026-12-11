import { TOOL_CALL_OUTCOMES } from '@zorma/shared';
import { describe, expect, it } from 'vitest';
import { auditToolCalls } from './schema/index.ts';

describe('schema enums', () => {
  it('audit_tool_calls.outcome matches TOOL_CALL_OUTCOMES', () => {
    expect(auditToolCalls.outcome.enumValues).toEqual([...TOOL_CALL_OUTCOMES]);
  });
});
