import type { ConnectorRegistry } from '../connectors/registry.ts';

/** What the health-check job needs to know about one instance. */
export interface HealthCheckCandidate {
  connectorTypeId: string;
  /** When the instance was last tested (by the job, "Test now" or a save); null if never. */
  lastTestAt: Date | null;
}

/**
 * Whether the periodic health check should test this instance now. A connector may ask for a
 * longer pause between automatic tests (`healthCheckIntervalMs`), for upstreams where every test
 * is a login: a mail server may throttle or block a client that signs in every minute, and
 * repeating a rejected password that often can lock the account. Without the setting, or when the
 * instance was never tested (also after a settings change, which clears the last result), it is
 * due on every run.
 */
export function isHealthCheckDue(
  candidate: HealthCheckCandidate,
  connectors: Pick<ConnectorRegistry, 'get'>,
  now: number = Date.now(),
): boolean {
  const every = connectors.get(candidate.connectorTypeId)?.healthCheckIntervalMs;
  if (every === undefined || every <= 0 || candidate.lastTestAt === null) return true;
  return now - candidate.lastTestAt.getTime() >= every;
}
