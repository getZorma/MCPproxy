import { createMutations } from './mutations.ts';
import { createProbes } from './probes.ts';
import { createQueries } from './queries.ts';
import { createToolMutations } from './tools.ts';
import type { InstanceServiceDeps } from './internal.ts';

/**
 * Instance management. Every method takes the acting user (`Actor`) first and returns a
 * `Result`; mutations need the admin role (or a system actor), run in one transaction and write
 * an admin event through the injected `AuditSink`.
 */
export function createInstanceService(deps: InstanceServiceDeps) {
  return {
    ...createQueries(deps),
    ...createProbes(deps),
    ...createMutations(deps),
    ...createToolMutations(deps),
  };
}

export type InstanceService = ReturnType<typeof createInstanceService>;
