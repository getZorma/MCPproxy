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
  run(signal: AbortSignal): Promise<void>;
}

export interface Scheduler {
  readonly running: boolean;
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
  const timers = jobs.map((job) => {
    let busy = false;
    const timer = setInterval(() => {
      if (busy || controller.signal.aborted) return;
      busy = true;
      job
        .run(controller.signal)
        .catch((error: unknown) => {
          console.error(`job ${job.name} failed`, error);
        })
        .finally(() => {
          busy = false;
        });
    }, job.intervalMs);
    timer.unref();
    return timer;
  });

  const scheduler: Scheduler = {
    get running() {
      return !controller.signal.aborted;
    },
    async stop() {
      controller.abort();
      for (const timer of timers) clearInterval(timer);
      if (runtime.scheduler === scheduler) delete runtime.scheduler;
    },
  };
  runtime.scheduler = scheduler;
  return scheduler;
}
