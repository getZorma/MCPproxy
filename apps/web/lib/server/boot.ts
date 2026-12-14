/**
 * Process start-up, called once from `instrumentation.ts` (Node.js runtime, not during build):
 * validate the configuration (fail fast), sync the connector catalogue, print the first-run setup
 * code, start the background jobs and install graceful shutdown.
 */
import { flushTokenUsage, SecretBoxError, setSecretBox } from '@zorma/auth';
import { describeMasterKeyRefusal, prepareMasterKey, syncConnectorCatalogue } from '@zorma/core';
import { closePool, getDb } from '@zorma/db';
import { registerJobs, type Jobs } from '@zorma/jobs';
import { ConfigError, getConfig, getRuntime } from '@zorma/shared';
import { closeGateway } from '../gateway';
import { getServices, type Services } from './container';
import { errorFields, jsonLogger } from './logger';
import { createShutdown } from './shutdown';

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

  await startWithDatabase();
}

/** Database-dependent start-up; retried until the database answers (readiness stays 503 meanwhile). */
async function startWithDatabase(): Promise<void> {
  try {
    await acceptMasterKey();
    let services: Services;
    try {
      services = await getServices();
    } catch (error) {
      console.error('Start-up failed: the services could not be built (check MASTER_KEY_FILE).');
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    }
    const synced = await syncConnectorCatalogue(services.db, services.connectors.list());
    log.info('connector catalogue synced', { ...synced });
    await announceSetupCode(services);
    installShutdown(services, startJobs(services));
  } catch (error) {
    log.error('database not ready at start-up; retrying', {
      ...errorFields(error),
      retryInMs: DB_RETRY_MS,
    });
    setTimeout(() => void startWithDatabase(), DB_RETRY_MS).unref();
  }
}

/**
 * Applies the master-key rule (`prepareMasterKey`): a missing key file is generated only on a
 * fresh install (nothing sealed in the database) and never in the container image
 * (`ZORMA_MASTER_KEY_GENERATE=0`); a missing file next to sealed data, or a key that cannot open
 * the stored secrets, stops the start before anyone signs in or anything new is sealed with the
 * wrong key. Problems with the file itself (unreadable, wrong size) stop the start too; only
 * database errors are retried.
 */
async function acceptMasterKey(): Promise<void> {
  const config = getConfig();
  let prepared;
  try {
    prepared = await prepareMasterKey(getDb(), config.masterKeyFile, {
      allowGenerate: process.env.ZORMA_MASTER_KEY_GENERATE !== '0',
    });
  } catch (error) {
    if (error instanceof SecretBoxError || isFileSystemError(error)) {
      console.error(`Start-up refused: MASTER_KEY_FILE (${config.masterKeyFile}) cannot be used.`);
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    }
    throw error;
  }
  if (!prepared.ok) {
    console.error(describeMasterKeyRefusal(prepared));
    process.exit(1);
  }
  setSecretBox(prepared.secretBox);
}

function isFileSystemError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^E(ACCES|PERM|ISDIR|NOTDIR|ROFS|NOENT|EXIST)$/.test(code);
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
    checkInstanceHealth: async (signal) => {
      await services.checkInstanceHealth(signal);
      // Pending upstream OAuth requests live ten minutes; the jobs package has no hook of its own
      // for them yet, so they are purged with the (cluster-locked, per-minute) health check.
      const purged = await services.upstreamOAuth.purgeExpiredFlows();
      if (purged > 0) jobLog.debug('expired upstream OAuth requests purged', { purged });
    },
    // Shutdown is coordinated below (jobs, gateway, pool), not by the jobs package alone.
    handleSigterm: false,
    logger: {
      info: (message, details) => jobLog.info(message, details),
      error: (message, error) => jobLog.error(message, errorFields(error)),
    },
  });
}

/** Installs graceful shutdown (see `shutdown.ts` for the order and why). */
function installShutdown(services: Services, jobs: Jobs): void {
  const shutdown = createShutdown({
    flushTokenUsage: (options) => flushTokenUsage(services.db, options),
    stopJobs: () => jobs.stop(),
    closeGateway: (options) => closeGateway(options),
    closePool: () => closePool(),
    log,
    errorFields,
  });
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}
