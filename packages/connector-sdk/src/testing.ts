export * from './test-certificates.ts';
import { noopLogger } from './logger.ts';
import type { ToolContext, ToolProgress } from './types.ts';

/** Builds a `ToolContext` for unit-testing tool handlers. Recorded progress is exposed on the result. */
export function createTestToolContext<C>(
  client: C,
  overrides: Partial<Omit<ToolContext<C>, 'client'>> = {},
): ToolContext<C> & { progressEvents: ToolProgress[] } {
  const progressEvents: ToolProgress[] = [];
  return {
    client,
    instance: { id: '00000000-0000-7000-8000-000000000000', slug: 'test-instance' },
    principal: { id: '00000000-0000-7000-8000-000000000001', label: 'tester' },
    signal: new AbortController().signal,
    progress: (p) => progressEvents.push(p),
    log: noopLogger,
    ...overrides,
    progressEvents,
  };
}
