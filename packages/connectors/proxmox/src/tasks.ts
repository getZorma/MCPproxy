import type { Logger, ToolProgress } from '@zorma/connector-sdk';
import { z } from 'zod';
import type { ProxmoxClient } from './client.ts';
import { PveError } from './errors.ts';
import { parseUpid } from './ids.ts';
import { compact, iso } from './shape.ts';

export const DEFAULT_WAIT_SECONDS = 20;
export const MAX_WAIT_SECONDS = 45;

export const waitArg = z
  .number()
  .int()
  .min(0)
  .max(MAX_WAIT_SECONDS)
  .optional()
  .describe(
    `Seconds to wait for the Proxmox task to finish before returning (default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}, 0 = return the task id immediately).`,
  );

interface PveTaskStatus {
  status: 'running' | 'stopped';
  exitstatus?: string;
  type?: string;
  id?: string;
  node?: string;
  user?: string;
  starttime?: number;
  upid?: string;
}

export interface TaskFinished {
  status: 'stopped';
  /** `exitstatus` is `OK` or `WARNINGS: n`. */
  ok: boolean;
  exitstatus: string;
  upid: string;
  node: string;
  task_type: string;
  task_id?: string;
  started_at?: string;
  duration_seconds?: number;
  /** Last log lines, only when the task failed. */
  log_tail?: string[];
}

export interface TaskRunning {
  status: 'running';
  upid: string;
  node: string;
  task_type: string;
  task_id?: string;
  started_at?: string;
  elapsed_seconds: number;
  next: string;
}

export type TaskOutcome = TaskFinished | TaskRunning;

export function taskSucceeded(exitstatus: string | undefined): boolean {
  return exitstatus === 'OK' || /^WARNINGS: \d+$/.test(exitstatus ?? '');
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new PveError('cancelled', 'The request was cancelled.'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new PveError('cancelled', 'The request was cancelled.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Reads the last `lines` lines of a task log. */
export async function readTaskLogTail(
  client: ProxmoxClient,
  node: string,
  upid: string,
  lines: number,
  signal: AbortSignal,
): Promise<{ lines: string[]; total: number; first: number }> {
  type Line = { n: number; t: string };
  const head = await client.callEnvelope<Line[]>('taskLog', {
    path: { node, upid },
    params: { start: 0, limit: 1 },
    signal,
  });
  const total = typeof head.total === 'number' ? head.total : undefined;
  if (total === undefined) {
    const all = await client.call<Line[]>('taskLog', {
      path: { node, upid },
      params: { start: 0, limit: 5000 },
      signal,
    });
    const tail = all.slice(-lines);
    return { lines: tail.map((l) => l.t), total: all.length, first: tail[0]?.n ?? 0 };
  }
  const start = Math.max(0, total - lines);
  const page = await client.call<Line[]>('taskLog', {
    path: { node, upid },
    params: { start, limit: lines },
    signal,
  });
  return { lines: page.map((l) => l.t), total, first: start + 1 };
}

export interface WaitOptions {
  waitSeconds: number;
  signal: AbortSignal;
  progress?: (p: ToolProgress) => void;
  log?: Logger;
  /** The task was started by this call, so its age is its duration. */
  fresh?: boolean;
}

/**
 * Polls a task with backoff for up to `waitSeconds`. Returns the finished task (with the last 20
 * log lines when it failed) or a `running` result telling the caller to use `pve_task_status`.
 */
export async function waitForTask(
  client: ProxmoxClient,
  upid: string,
  options: WaitOptions,
): Promise<TaskOutcome> {
  const parsed = parseUpid(upid);
  if (!parsed) throw new PveError('invalid_argument', 'Not a valid Proxmox task UPID');
  const node = parsed.node;
  const started = Date.now();
  const deadline = started + options.waitSeconds * 1000;
  const intervals = client.taskPollIntervalsMs;
  let observedRunning = false;

  for (let attempt = 0; ; attempt++) {
    const st = await client.call<PveTaskStatus>('taskStatus', {
      path: { node, upid },
      signal: options.signal,
      log: options.log,
    });
    const base = {
      upid,
      node,
      task_type: st.type ?? parsed.type,
      task_id: (st.id ?? parsed.id) || undefined,
      started_at: iso(st.starttime ?? parsed.starttime),
    };
    if (st.status === 'stopped') {
      const exitstatus = st.exitstatus ?? 'unknown';
      const ok = taskSucceeded(exitstatus);
      const startEpoch = st.starttime ?? parsed.starttime;
      const finished: TaskFinished = compact({
        status: 'stopped' as const,
        ok,
        exitstatus,
        ...base,
        duration_seconds:
          options.fresh || observedRunning
            ? Math.max(0, Math.round(Date.now() / 1000 - startEpoch))
            : undefined,
      });
      if (!ok) {
        finished.log_tail = (
          await readTaskLogTail(client, node, upid, 20, options.signal).catch(() => ({
            lines: [] as string[],
          }))
        ).lines;
      }
      return finished;
    }
    observedRunning = true;
    const now = Date.now();
    const elapsed = Math.round((now - started) / 1000);
    if (now >= deadline) {
      return compact({
        status: 'running' as const,
        ...base,
        elapsed_seconds: Math.max(0, Math.round(now / 1000 - (st.starttime ?? parsed.starttime))),
        next: `The task is still running. Call pve_task_status with {"upid": "${upid}", "wait_seconds": 30} to keep waiting, or pve_task_log to see its output.`,
      });
    }
    options.progress?.({
      progress: Math.min(elapsed, options.waitSeconds),
      total: options.waitSeconds,
      message: `Waiting for ${base.task_type} task on ${node} (${elapsed}s)`,
    });
    const delay = intervals[Math.min(attempt, intervals.length - 1)] ?? 2000;
    await sleep(Math.min(delay, Math.max(0, deadline - now)), options.signal);
  }
}
