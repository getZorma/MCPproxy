/**
 * Graceful shutdown on SIGTERM/SIGINT. It runs next to Next.js's own handler, which stops
 * accepting connections, waits until the open HTTP connections are done and then exits the
 * process. Nothing here may pull the database or the upstream clients away from a request that
 * is still running, so the order is:
 *
 * 1. Write token usage (everything recorded so far, ignoring the per-token write interval).
 * 2. Stop the background jobs.
 * 3. Close the gateway: in-flight MCP requests and tool calls may finish for `drainMs` and write
 *    their audit rows; calls still running then are cancelled (and audited as such).
 * 4. Write token usage again (requests that arrived during the drain).
 * 5. Close the database pool.
 */

/** How long in-flight MCP requests may run after SIGTERM; below the 30 s `stop_grace_period`. */
export const SHUTDOWN_DRAIN_MS = 20_000;

export interface ShutdownDeps {
  /** Token-usage write; shutdown passes `minIntervalMs: 0` so no pending usage is skipped. */
  flushTokenUsage(options: { minIntervalMs: number }): Promise<unknown>;
  stopJobs(): Promise<unknown>;
  closeGateway(options: { drainMs: number }): Promise<unknown>;
  closePool(): Promise<unknown>;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    error(message: string, fields?: Record<string, unknown>): void;
  };
  errorFields(error: unknown): Record<string, unknown>;
  drainMs?: number;
}

/** Returns the shutdown routine; calling it more than once returns the first run's promise. */
export function createShutdown(deps: ShutdownDeps): (signal: string) => Promise<void> {
  let done: Promise<void> | undefined;
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (error) {
      deps.log.error(`shutdown step failed: ${name}`, deps.errorFields(error));
    }
  };
  return (signal) =>
    (done ??= (async () => {
      deps.log.info('shutting down', { signal });
      // The periodic job writes a token at most once a minute; the last writes must not skip one.
      const flush = () => deps.flushTokenUsage({ minIntervalMs: 0 });
      await step('flush token usage', flush);
      await step('stop jobs', deps.stopJobs);
      await step('close gateway', () =>
        deps.closeGateway({ drainMs: deps.drainMs ?? SHUTDOWN_DRAIN_MS }),
      );
      await step('flush token usage', flush);
      await step('close pool', deps.closePool);
      deps.log.info('shutdown complete');
    })());
}
