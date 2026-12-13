import { PaperlessError } from './errors.ts';
import type { Ctx, Page } from './kit.ts';
import { compact } from './shape.ts';

export const WAIT_MAX_SECONDS = 60;

/** A consumption task as returned by `/api/tasks/` (API version 9). */
export interface TaskRecord {
  id?: number;
  task_id: string;
  task_file_name?: string | null;
  task_name?: string | null;
  date_created?: string | null;
  date_done?: string | null;
  type?: string | null;
  status?: string | null;
  result?: string | null;
  acknowledged?: boolean;
  related_document?: string | number | null;
}

/** Lists tasks. Version 9 answers with a plain array; newer servers may paginate. */
export function tasksOf(body: TaskRecord[] | Page<TaskRecord>): TaskRecord[] {
  return Array.isArray(body) ? body : (body.results ?? []);
}

export async function fetchTasks(
  ctx: Ctx,
  query: Record<string, string | undefined>,
): Promise<TaskRecord[]> {
  return tasksOf(
    await ctx.client.get<TaskRecord[] | Page<TaskRecord>>(
      { resource: 'tasks' },
      { query, signal: ctx.signal },
    ),
  );
}

const DONE = new Set(['SUCCESS', 'FAILURE', 'REVOKED']);

/** Document id from a finished task (`related_document`, else "New document id 42 created"). */
export function documentIdOf(task: TaskRecord): number | undefined {
  const direct = Number(task.related_document);
  if (Number.isInteger(direct) && direct > 0) return direct;
  const m = /document id (\d+)/i.exec(task.result ?? '');
  return m ? Number(m[1]) : undefined;
}

export function projectTask(t: TaskRecord): Record<string, unknown> {
  return compact({
    task_id: t.task_id,
    file_name: t.task_file_name ?? undefined,
    status: t.status ?? undefined,
    created: t.date_created ?? undefined,
    finished: t.date_done ?? undefined,
    document_id: documentIdOf(t),
    result: t.result ? t.result.slice(0, 500) : undefined,
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted)
      return reject(new PaperlessError('cancelled', 'The request was cancelled.'));
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new PaperlessError('cancelled', 'The request was cancelled.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Waits up to `waitSeconds` for the consumption task of an upload. A failed task is an error
 * (`conflict` for a duplicate, else `task_failed`); a task that is still running is a normal
 * result with its status.
 */
export async function waitForConsumption(
  ctx: Ctx,
  taskId: string,
  waitSeconds: number,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + Math.min(waitSeconds, WAIT_MAX_SECONDS) * 1000;
  const intervals = ctx.client.taskPollIntervalsMs;
  let task: TaskRecord | undefined;
  for (let i = 0; ; i++) {
    if (waitSeconds > 0 || i === 0) {
      task = (await fetchTasks(ctx, { task_id: taskId }))[0] ?? task;
    }
    if (task?.status && DONE.has(task.status)) break;
    const delay = intervals[Math.min(i, intervals.length - 1)] ?? 1000;
    if (waitSeconds === 0 || Date.now() + delay > deadline) break;
    await sleep(delay, ctx.signal);
  }
  if (task?.status === 'FAILURE' || task?.status === 'REVOKED') {
    const result = task.result ?? 'The task failed.';
    throw new PaperlessError(
      /duplicate/i.test(result) ? 'conflict' : 'task_failed',
      `Paperless-ngx could not consume the file: ${result.slice(0, 400)}`,
      { details: { task_id: taskId, status: task.status } },
    );
  }
  if (task?.status === 'SUCCESS') {
    return { ...projectTask(task), task_id: taskId, status: 'SUCCESS' };
  }
  return {
    task_id: taskId,
    status: task?.status ?? 'PENDING',
    message:
      'The file was accepted and is still being processed. Check paperless_task_list with this task_id later.',
  };
}
