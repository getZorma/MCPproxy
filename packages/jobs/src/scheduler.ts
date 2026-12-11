import { getRuntime } from '@zorma/shared';

declare module '@zorma/shared' {
  interface ZormaRuntime {
    scheduler?: Scheduler;
  }
}

export interface JobDefinition {
  /** Unique, e.g. `instances.health-check`, `sessions.purge`, `tokens.flush-last-used`. */
  name: string;
  intervalMs: number;
  /**
   * Delay before the first run. Without it the first run happens after one `intervalMs`, which
   * would never be reached by a daily job in a process that restarts more often than that.
   */
  initialDelayMs?: number;
  /** Long-running jobs should check `signal.aborted` between units of work and return early. */
  run(signal: AbortSignal): Promise<void>;
}

export interface Scheduler {
  readonly running: boolean;
  /** Stops scheduling, signals running jobs to wind down and waits until they have returned. */
  stop(): Promise<void>;
}

/**
 * Starts the in-process scheduler once per process (v1 runs a single replica). Repeated calls,
 * e.g. from modules Next.js evaluates twice, return the existing scheduler.
 */
export function startScheduler(jobs: readonly JobDefinition[]): Scheduler {
  const runtime = getRuntime();
  if (runtime.scheduler?.running) return runtime.scheduler;

  const controller = new AbortController();
  const inFlight = new Set<Promise<void>>();
  const handles: { clear(): void }[] = [];

  for (const job of jobs) {
    let busy = false;
    const tick = () => {
      if (busy || controller.signal.aborted) return;
      busy = true;
      const running: Promise<void> = job
        .run(controller.signal)
        .catch((error: unknown) => {
          console.error(`job ${job.name} failed`, error);
        })
        .finally(() => {
          busy = false;
          inFlight.delete(running);
        });
      inFlight.add(running);
    };

    if (job.initialDelayMs === undefined) {
      const interval = setInterval(tick, job.intervalMs);
      interval.unref();
      handles.push({ clear: () => clearInterval(interval) });
    } else {
      let interval: NodeJS.Timeout | undefined;
      const first = setTimeout(() => {
        tick();
        interval = setInterval(tick, job.intervalMs);
        interval.unref();
      }, job.initialDelayMs);
      first.unref();
      handles.push({
        clear: () => {
          clearTimeout(first);
          clearInterval(interval);
        },
      });
    }
  }

  let stopped: Promise<void> | undefined;
  const scheduler: Scheduler = {
    get running() {
      return !controller.signal.aborted;
    },
    stop() {
      stopped ??= (async () => {
        controller.abort();
        for (const handle of handles) handle.clear();
        if (runtime.scheduler === scheduler) delete runtime.scheduler;
        await Promise.allSettled([...inFlight]);
      })();
      return stopped;
    },
  };
  runtime.scheduler = scheduler;
  return scheduler;
}
