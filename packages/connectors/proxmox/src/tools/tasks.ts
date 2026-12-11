import { z } from 'zod';
import { nodeSchema, parseUpid, upidSchema, vmidSchema } from '../ids.ts';
import { pveTool } from '../kit.ts';
import {
  compact,
  decodeCursor,
  encodeCursor,
  iso,
  scopeOf,
  pageArgs,
  paginate,
  DEFAULT_LIMIT,
  verboseArg,
} from '../shape.ts';
import { MAX_WAIT_SECONDS, readTaskLogTail, waitForTask } from '../tasks.ts';
import { PveError } from '../errors.ts';

interface TaskEntry {
  upid: string;
  node?: string;
  type?: string;
  id?: string;
  user?: string;
  status?: string;
  starttime?: number;
  endtime?: number;
  pid?: number;
  [key: string]: unknown;
}

function projectTask(t: TaskEntry) {
  const parsed = parseUpid(t.upid);
  return compact({
    upid: t.upid,
    node: t.node ?? parsed?.node,
    task_type: t.type ?? parsed?.type,
    task_id: (t.id ?? parsed?.id) || undefined,
    user: t.user ?? parsed?.user,
    state: t.endtime ? 'stopped' : 'running',
    exitstatus: t.endtime ? t.status : undefined,
    started_at: iso(t.starttime),
    ended_at: iso(t.endtime),
  });
}

export const taskList = pveTool({
  name: 'pve_task_list',
  title: 'List tasks',
  description:
    "Lists recent Proxmox tasks (start, shutdown, backup, migrate …), newest first, with UPID, node, task type, target id, user, state, exit status and times. With `node`, reads that node's task archive and supports vmid/type/error filters; without, returns the recent cluster-wide task list. Use it to find what happened to a guest or why a job failed, then pve_task_log for details. Tasks of other users need Sys.Audit.",
  risk: 'read',
  input: z.object({
    node: nodeSchema.optional().describe("Read this node's task archive (enables all filters)."),
    vmid: vmidSchema.optional().describe('Only tasks for this guest.'),
    task_type: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,40}$/)
      .optional()
      .describe('Only tasks of this type, e.g. vzdump, qmstart, qmigrate.'),
    errors_only: z.boolean().optional().describe('Only failed tasks.'),
    source: z
      .enum(['archive', 'active', 'all'])
      .optional()
      .describe('With node: finished (archive, default), running (active) or all tasks.'),
    since: z
      .string()
      .datetime({ offset: true })
      .optional()
      .describe('With node: only tasks started at or after this ISO 8601 time.'),
    verbose: verboseArg,
    ...pageArgs,
  }),
  async run(args, ctx) {
    if (args.node) {
      // Paged server-side: the cursor carries the archive offset.
      const scope = scopeOf(args);
      const start = decodeCursor(args.cursor, scope);
      const limit = args.limit ?? DEFAULT_LIMIT;
      const env = await ctx.client.callEnvelope<TaskEntry[]>('nodeTasks', {
        path: { node: args.node },
        params: {
          start,
          limit,
          vmid: args.vmid,
          typefilter: args.task_type,
          errors: args.errors_only,
          source: args.source,
          since: args.since ? Math.floor(Date.parse(args.since) / 1000) : undefined,
        },
        signal: ctx.signal,
      });
      const tasks = env.data;
      const total = typeof env.total === 'number' ? env.total : undefined;
      const more = total !== undefined ? start + tasks.length < total : tasks.length === limit;
      return compact({
        node: args.node,
        items: args.verbose ? tasks : tasks.map(projectTask),
        count: tasks.length,
        total,
        next_cursor: more ? encodeCursor(start + tasks.length, scope) : undefined,
      });
    }
    if (args.source || args.since) {
      throw new PveError('invalid_argument', 'source and since require node', {
        details: { fields: { node: 'required with source/since' } },
      });
    }
    const all = await ctx.client.call<TaskEntry[]>('clusterTasks', { signal: ctx.signal });
    const filtered = all
      .filter(
        (t) =>
          args.vmid === undefined || String(t.id ?? parseUpid(t.upid)?.id) === String(args.vmid),
      )
      .filter((t) => !args.task_type || (t.type ?? parseUpid(t.upid)?.type) === args.task_type)
      .filter(
        (t) =>
          !args.errors_only ||
          (t.endtime && t.status !== 'OK' && !/^WARNINGS/.test(t.status ?? '')),
      )
      .sort((a, b) => (b.starttime ?? 0) - (a.starttime ?? 0));
    return paginate(args.verbose ? filtered : filtered.map(projectTask), args);
  },
});

export const taskStatus = pveTool({
  name: 'pve_task_status',
  title: 'Task status (wait)',
  description:
    'Returns the state of a Proxmox task by UPID and can wait for it to finish (long-poll up to wait_seconds, max 45). Finished: {status:"stopped", ok, exitstatus, upid, node, duration_seconds} plus the last 20 log lines if it failed. Still running: {status:"running", upid, node, next}. Use it after any tool returned status "running".',
  risk: 'read',
  input: z.object({
    upid: upidSchema.describe('Task id (UPID:…) as returned by another tool.'),
    wait_seconds: z
      .number()
      .int()
      .min(0)
      .max(MAX_WAIT_SECONDS)
      .optional()
      .describe(
        `Wait up to this many seconds for the task to finish (default 0 = just look, max ${MAX_WAIT_SECONDS}).`,
      ),
  }),
  async run(args, ctx) {
    return waitForTask(ctx.client, args.upid, {
      waitSeconds: args.wait_seconds ?? 0,
      signal: ctx.signal,
      progress: (p) => ctx.progress(p),
      log: ctx.log,
    });
  },
});

export const taskLog = pveTool({
  name: 'pve_task_log',
  title: 'Task log',
  description:
    'Returns the output log of a Proxmox task: by default the last 50 lines (tail), or a window via start/limit. Use it to find out why a task failed or what a backup/migration is doing. Returns {upid, node, lines:[…], first_line, total_lines}.',
  risk: 'read',
  input: z.object({
    upid: upidSchema.describe('Task id (UPID:…).'),
    tail: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe('Return the last N lines (default 50, max 500). Ignored when start is set.'),
    start: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('First line to return (0-based); use with limit to page from the beginning.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe('With start: number of lines (default 50, max 500).'),
  }),
  async run(args, ctx) {
    const node = parseUpid(args.upid)!.node;
    if (args.start !== undefined) {
      const limit = args.limit ?? 50;
      const env = await ctx.client.callEnvelope<{ n: number; t: string }[]>('taskLog', {
        path: { node, upid: args.upid },
        params: { start: args.start, limit },
        signal: ctx.signal,
      });
      return compact({
        upid: args.upid,
        node,
        first_line: args.start + 1,
        total_lines: env.total,
        lines: env.data.map((l) => l.t),
      });
    }
    const tail = await readTaskLogTail(ctx.client, node, args.upid, args.tail ?? 50, ctx.signal);
    return {
      upid: args.upid,
      node,
      first_line: tail.first,
      total_lines: tail.total,
      lines: tail.lines,
    };
  },
});
