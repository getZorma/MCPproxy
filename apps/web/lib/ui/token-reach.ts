import type { Risk } from '@zorma/shared';

/**
 * Which servers a token's risk limit shuts out. A passed-through remote MCP server cannot
 * classify its tools, so they count as destructive and a token limited to read or write never
 * reaches it (the gateway answers as if the server did not exist).
 */

/** A risk limit below destructive. `null` (no limit) and `destructive` allow everything. */
export function capBlocksPassthrough(maxRisk: Risk | null | undefined): boolean {
  return maxRisk === 'read' || maxRisk === 'write';
}

export interface ReachServer {
  id: string;
  name: string;
  passthrough?: boolean | undefined;
}

/**
 * Names of the passed-through servers within the token's server list (all servers when the
 * list is `null`) that its risk limit blocks. Empty when the limit is no obstacle.
 */
export function blockedPassthroughNames(
  token: { maxRisk: Risk | null; instanceIds: readonly string[] | null },
  servers: readonly ReachServer[],
): string[] {
  if (!capBlocksPassthrough(token.maxRisk)) return [];
  const allowed = token.instanceIds ? new Set(token.instanceIds) : null;
  return servers.filter((s) => s.passthrough && (!allowed || allowed.has(s.id))).map((s) => s.name);
}
