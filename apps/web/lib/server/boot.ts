/**
 * Process start-up, called once from `instrumentation.ts` (Node.js runtime, not during build):
 * validate the configuration (fail fast), sync the connector catalogue, print the first-run setup
 * code, start the background jobs and install graceful shutdown.
 */
import { flushTokenUsage } from '@zorma/auth';
import { syncConnectorCatalogue } from '@zorma/core';
import { closePool } from '@zorma/db';
import { registerJobs, type Jobs } from '@zorma/jobs';
import { ConfigError, getConfig, getRuntime } from '@zorma/shared';
import { closeGateway } from '../gateway';
import { getServices, type Services } from './container';
import { errorFields, jsonLogger } from './logger';

declare module '@zorma/shared' {
  interface ZormaRuntime {
    booted?: boolean;
  }
}

/** Delay between attempts when the database is not reachable at start. */
const DB_RETRY_MS = 10_000;

const log = jsonLogger({ component: 'boot' });

export async function boot(): Promise<void> {
  const runtime = getRuntime();
  if (runtime.booted) return;
  runtime.booted = true;

  try {
    getConfig();
  } catch (error) {
    // The message lists every problem and never contains secret values.
    console.error(error instanceof ConfigError ? error.message : error);
    process.exit(1);
  }

  let services: Services;
  try {
    services = await getServices();
  } catch (error) {
    console.error('Start-up failed: the services could not be built (check MASTER_KEY_FILE).');
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }

  await startWithDatabase(services);
}

/** Database-dependent start-up; retried until the database answers (readiness stays 503 meanwhile). */
async function startWithDatabase(services: Services): Promise<void> {
  try {
    const synced = await syncConnectorCatalogue(services.db, services.connectors.list());
    log.info('connector catalogue synced', { ...synced });
    await announceSetupCode(services);
    installShutdown(startJobs(services));
  } catch (error) {
    log.error('database not ready at start-up; retrying', {
      ...errorFields(error),
      retryInMs: DB_RETRY_MS,
    });
    setTimeout(() => void startWithDatabase(services), DB_RETRY_MS).unref();
  }
}

/** While no admin exists, issues a fresh setup code and prints it once, prominently. */
async function announceSetupCode(services: Services): Promise<void> {
  if (!(await services.setup.isRequired())) return;
  const issued = await services.setup.issueCode();
  if (!issued.ok) return;
  const line = '='.repeat(72);
  process.stdout.write(
    [
      '',
      line,
      '  FIRST-RUN SETUP',
      `  Open ${services.config.publicBaseUrl}/setup and enter this one-time setup code:`,
      '',
      `      ${issued.value.code}`,
      '',
      `  Valid until ${issued.value.expiresAt.toISOString()}. Restart the server for a new one.`,
      line,
      '',
    ].join('\n') + '\n',
  );
}

function startJobs(services: Services): Jobs {
  const jobLog = jsonLogger({ component: 'jobs' });
  return registerJobs({
    pool: services.pool,
    db: services.db,
    settings: services.settings,
    audit: services.audit,
    flushTokenUsage: async () => {
      await flushTokenUsage(services.db);
    },
    checkInstanceHealth: (signal) => services.checkInstanceHealth(signal),
    // Shutdown is coordinated below (jobs, gateway, pool), not by the jobs package alone.
    handleSigterm: false,
    logger: {
      info: (message, details) => jobLog.info(message, details),
      error: (message, error) => jobLog.error(message, errorFields(error)),
    },
  });
}

/**
 * Graceful shutdown. Next.js's own handler stops accepting connections, drains requests and exits
 * the process; in parallel this flushes token usage first (cheap, the part worth keeping), stops
 * the jobs (which flushes once more), closes the gateway (aborts open MCP exchanges, disposes
 * connector clients) and finally the pool.
 */
function installShutdown(jobs: Jobs): void {
  let done: Promise<void> | undefined;
  const shutdown = (signal: string) => {
    done ??= (async () => {
      log.info('shutting down', { signal });
      const step = async (name: string, fn: () => Promise<unknown>) => {
        try {
          await fn();
        } catch (error) {
          log.error(`shutdown step failed: ${name}`, errorFields(error));
        }
      };
      const services = await getServices();
      await step('flush token usage', () => flushTokenUsage(services.db));
      await step('stop jobs', () => jobs.stop());
      await step('close gateway', () => closeGateway());
      await step('close pool', () => closePool());
      log.info('shutdown complete');
    })();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}
