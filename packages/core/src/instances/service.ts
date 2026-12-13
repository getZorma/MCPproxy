import { createMutations } from './mutations.ts';
import { createProbes } from './probes.ts';
import { createQueries } from './queries.ts';
import { createToolMutations } from './tools.ts';
import type { InstanceServiceDeps } from './internal.ts';

/**
 * Management of the admin-managed instances (`owner_user_id IS NULL`). Every method takes the
 * acting user (`Actor`) first and returns a `Result`; mutations need the admin role (or a system
 * actor), run in one transaction and write an admin event through the injected `AuditSink`.
 *
 * User-owned instances do not exist for this service: they are never listed, and addressing one
 * by id or slug answers `not_found`, exactly like an id that was never issued. They are managed
 * by their owner through `createUserInstanceService` (`../user-instances`). The two exceptions
 * take no actor and are for the runtime only: `getGatewayView` (the MCP gateway, which applies
 * the ownership rule itself) and `probeForHealth` (the health-check job).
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
