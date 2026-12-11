import type { Database } from '@zorma/db';
import { systemActor, type AuditSink, type SettingsService } from '@zorma/core';
import { getRuntime, newId } from '@zorma/shared';
import { withJobLock, type JobPool } from './lock.ts';
import { purgeAuditLog, purgeExpired } from './purge.ts';
import { startScheduler, type JobDefinition, type Scheduler } from './scheduler.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The last token-usage flush must not hold up shutdown for longer than this. */
const FINAL_FLUSH_TIMEOUT_MS = 10_000;

export const JOB_NAMES = {
  auditPurge: 'audit.retention-purge',
  housekeeping: 'housekeeping.purge-expired',
  flushTokenUsage: 'tokens.flush-usage',
  instanceHealth: 'instances.health-check',
} as const;

export interface JobLogger {
  info(message: string, details?: Record<string, unknown>): void;
  error(message: string, error?: unknown): void;
}

const consoleLogger: JobLogger = {
  info: (message, details) => {
    process.stdout.write(`${message} ${JSON.stringify(details ?? {})}\n`);
  },
  error: (message, error) => console.error(message, error ?? ''),
};

export interface JobDeps {
  pool: JobPool;
  db: Database;
  /** Source of `audit.retention_days`. */
  settings: Pick<SettingsService, 'get'>;
  /** Records a `audit.purge` event when rows were deleted. Optional. */
  audit?: AuditSink;
  /**
   * Writes the in-memory token "last used" data to the database. Owned by the token service.
   * Also runs once more on shutdown. Process-local, so it does not take the cluster lock.
   */
  flushTokenUsage(signal: AbortSignal): Promise<void>;
  /**
   * Probes enabled instances and stores their health. Owned by the instance service; use
   * {@link runWithConcurrency} to limit parallel probes.
   */
  checkInstanceHealth(signal: AbortSignal): Promise<void>;
  /** Prepended to every job (and lock) name; lets tests on a shared server avoid collisions. */
  namePrefix?: string;
  /** Overrides, mainly for tests. */
  intervals?: Partial<Record<keyof typeof JOB_NAMES, number>>;
  /** Delay before the first run of the purge jobs (default 60 s after start). */
  initialDelayMs?: number;
  batchSize?: number;
  pauseMs?: number;
  logger?: JobLogger;
  /** Install a `SIGTERM` handler that calls `stop()` (default true). */
  handleSigterm?: boolean;
}

export interface Jobs {
  scheduler: Scheduler;
  /** Stops scheduling, waits for running jobs to finish their batch, then flushes token usage. */
  stop(): Promise<void>;
}

/** Wraps `run` so that only one replica runs it at a time; others skip silently. */
export function lockedJob(
  pool: JobPool,
  name: string,
  intervalMs: number,
  run: (signal: AbortSignal) => Promise<void>,
  extra: Pick<JobDefinition, 'initialDelayMs'> = {},
): JobDefinition {
  return {
    name,
    intervalMs,
    ...extra,
    async run(signal) {
      await withJobLock(pool, name, () => run(signal));
    },
  };
}

/** The job list without starting anything. */
export function buildJobs(deps: JobDeps): JobDefinition[] {
  const logger = deps.logger ?? consoleLogger;
  const every = (key: keyof typeof JOB_NAMES, fallback: number) =>
    deps.intervals?.[key] ?? fallback;
  const delay = deps.initialDelayMs ?? MINUTE;
  const name = (key: keyof typeof JOB_NAMES) => `${deps.namePrefix ?? ''}${JOB_NAMES[key]}`;
  const batch = { batchSize: deps.batchSize, pauseMs: deps.pauseMs };

  return [
    lockedJob(
      deps.pool,
      name('auditPurge'),
      every('auditPurge', DAY),
      async (signal) => {
        const retentionDays = await deps.settings.get('audit.retention_days');
        const result = await purgeAuditLog(deps.db, retentionDays, { ...batch, signal });
        const total = result.toolCalls.deleted + result.adminEvents.deleted;
        if (total === 0) return;
        logger.info('audit retention purge', {
          retentionDays,
          toolCalls: result.toolCalls.deleted,
          adminEvents: result.adminEvents.deleted,
        });
        await deps.audit?.recordAdminEvent({
          actor: systemActor(newId()),
          action: 'audit.purge',
          targetType: 'audit',
          targetId: null,
          targetLabel: null,
          diff: {
            retentionDays,
            cutoff: result.cutoff.toISOString(),
            toolCalls: result.toolCalls.deleted,
            adminEvents: result.adminEvents.deleted,
          },
        });
      },
      { initialDelayMs: delay },
    ),
    lockedJob(
      deps.pool,
      name('housekeeping'),
      every('housekeeping', HOUR),
      async (signal) => {
        const r = await purgeExpired(deps.db, { ...batch, signal });
        const total = r.sessions.deleted + r.invites.deleted + r.rateCounters.deleted;
        if (total > 0) {
          logger.info('expired data purged', {
            sessions: r.sessions.deleted,
            invites: r.invites.deleted,
            rateCounters: r.rateCounters.deleted,
          });
        }
      },
      { initialDelayMs: delay },
    ),
    {
      name: name('flushTokenUsage'),
      intervalMs: every('flushTokenUsage', MINUTE),
      run: (signal) => deps.flushTokenUsage(signal),
    },
    lockedJob(deps.pool, name('instanceHealth'), every('instanceHealth', MINUTE), (signal) =>
      deps.checkInstanceHealth(signal),
    ),
  ];
}

declare module '@zorma/shared' {
  interface ZormaRuntime {
    jobs?: Jobs;
  }
}

/**
 * Registers and starts all background jobs once per process. A second call (e.g. from a module
 * evaluated twice) returns the running instance and installs nothing.
 */
export function registerJobs(deps: JobDeps): Jobs {
  const runtime = getRuntime();
  if (runtime.jobs?.scheduler.running) return runtime.jobs;

  const logger = deps.logger ?? consoleLogger;
  const scheduler = startScheduler(buildJobs(deps));
  let stopping: Promise<void> | undefined;
  const onSigterm = () => {
    void jobs.stop();
  };

  const jobs: Jobs = {
    scheduler,
    stop() {
      stopping ??= (async () => {
        process.off('SIGTERM', onSigterm);
        await scheduler.stop();
        if (runtime.jobs === jobs) delete runtime.jobs;
        try {
          // Everything the running batch left behind is written before the process exits.
          await deps.flushTokenUsage(AbortSignal.timeout(FINAL_FLUSH_TIMEOUT_MS));
        } catch (error) {
          logger.error('final token usage flush failed', error);
        }
      })();
      return stopping;
    },
  };
  runtime.jobs = jobs;

  if (deps.handleSigterm ?? true) {
    process.once('SIGTERM', onSigterm);
  }
  return jobs;
}
