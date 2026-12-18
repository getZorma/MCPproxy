import type { ProbeCapability } from '@zorma/connector-sdk';

/**
 * PatchMon API keys carry scopes of the form `resource:action`. The Integration API knows two:
 * `host:get` (every read endpoint) and `host:delete`. All listed scopes must be held.
 */
export type Scope = 'host:get' | 'host:delete';

export function toolRequirements(): Record<string, Scope[]> {
  const read: Scope[] = ['host:get'];
  return {
    patchmon_host_list: read,
    patchmon_fleet_summary: read,
    patchmon_host_get: read,
    patchmon_host_packages: read,
    patchmon_host_report_list: read,
    patchmon_host_job_list: read,
    // the preview reads the host first
    patchmon_host_delete: ['host:get', 'host:delete'],
  };
}

/** Capability per tool for the scopes the connection test found (`undefined`: unknown, left out). */
export function capabilityMatrix(
  held: Partial<Record<Scope, boolean>>,
  toolNames: readonly string[],
): ProbeCapability[] {
  const reqs = toolRequirements();
  return toolNames.map((tool) => {
    const missing = (reqs[tool] ?? []).filter((s) => held[s] !== true);
    return missing.length > 0 ? { tool, status: 'denied', missing } : { tool, status: 'allowed' };
  });
}
