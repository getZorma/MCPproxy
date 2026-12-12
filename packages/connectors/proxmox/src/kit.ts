import {
  defineTool,
  issueConfirmationToken,
  ok,
  toolFailure,
  verifyConfirmationToken,
} from '@zorma/connector-sdk';
import type { Risk, ToolContext, ToolDefinition, ToolResult } from '@zorma/connector-sdk';
import { z } from 'zod';
import type { GuestType } from './api.ts';
import type { ProxmoxClient } from './client.ts';
import { errorResult, PveError } from './errors.ts';
import { nodeSchema, vmidSchema } from './ids.ts';
import { bool, fitToBudget, tags } from './shape.ts';
import { DEFAULT_WAIT_SECONDS, waitForTask } from './tasks.ts';
import type { TaskOutcome } from './tasks.ts';

export type Ctx = ToolContext<ProxmoxClient>;

/** Marker for results that are already complete `ToolResult`s. */
const RAW = Symbol('raw-tool-result');
export function raw(result: ToolResult): { [RAW]: ToolResult } {
  return { [RAW]: result };
}

/**
 * Declares a Proxmox tool. The handler returns plain data (shaped to the result budget and
 * returned as JSON + structured content) or `raw(result)`; anything thrown becomes a structured
 * error result.
 */
export function pveTool<I extends z.ZodType>(def: {
  name: string;
  title: string;
  description: string;
  risk: Risk;
  input: I;
  run(args: z.infer<I>, ctx: Ctx): Promise<unknown>;
}): ToolDefinition<ProxmoxClient, I> {
  return defineTool<ProxmoxClient, I>({
    name: def.name,
    title: def.title,
    description: def.description,
    risk: def.risk,
    input: def.input,
    async handler(args, ctx) {
      try {
        const data = await def.run(args, ctx);
        if (data && typeof data === 'object' && RAW in data) {
          return (data as { [RAW]: ToolResult })[RAW];
        }
        return ok(fitToBudget(data));
      } catch (err) {
        if (!(err instanceof PveError)) {
          ctx.log.error('proxmox tool failed', {
            tool: def.name,
            error: err instanceof Error ? err.name : typeof err,
          });
        }
        return errorResult(err);
      }
    },
  });
}

export const guestTypeSchema = z.enum(['qemu', 'lxc']);

/** Arguments that identify one guest. */
export const guestArgs = {
  vmid: vmidSchema.describe('Numeric VM/container id (e.g. 100).'),
  node: nodeSchema
    .optional()
    .describe(
      'Node the guest is on. Normally omitted: it is looked up from the vmid. Set it only to override the lookup.',
    ),
  type: guestTypeSchema
    .optional()
    .describe('qemu (VM) or lxc (container). Normally omitted: it is looked up from the vmid.'),
};

export interface GuestRef {
  vmid: number;
  node: string;
  type: GuestType;
  name?: string;
  status?: string;
  template?: boolean;
  lock?: string;
  tags?: string[];
}

export interface ClusterResource {
  id: string;
  type: string;
  vmid?: number;
  node?: string;
  name?: string;
  status?: string;
  template?: number | boolean;
  lock?: string;
  tags?: string;
  [key: string]: unknown;
}

/**
 * Finds the node and type of a guest via `/cluster/resources`. `node`/`type` override the lookup;
 * with both set no lookup happens.
 */
export async function resolveGuest(
  client: ProxmoxClient,
  args: { vmid: number; node?: string | undefined; type?: GuestType | undefined },
  signal: AbortSignal,
): Promise<GuestRef> {
  if (args.node && args.type) return { vmid: args.vmid, node: args.node, type: args.type };
  const resources = await client.call<ClusterResource[]>('clusterResources', {
    params: { type: 'vm' },
    signal,
  });
  const hit = resources.find(
    (r) => r.vmid === args.vmid && (r.type === 'qemu' || r.type === 'lxc'),
  );
  if (!hit) {
    throw new PveError(
      'not_found',
      `Guest ${args.vmid} was not found (or the API token lacks VM.Audit on /vms/${args.vmid}).`,
    );
  }
  const type = hit.type as GuestType;
  if (args.type && args.type !== type) {
    throw new PveError(
      'invalid_argument',
      `Guest ${args.vmid} is a ${type === 'qemu' ? 'QEMU VM' : 'LXC container'}, not ${args.type}.`,
    );
  }
  return {
    vmid: args.vmid,
    node: args.node ?? hit.node ?? '',
    type,
    name: hit.name,
    status: hit.status,
    template: bool(hit.template),
    lock: hit.lock || undefined,
    tags: tags(hit.tags),
  };
}

/**
 * The vmid for a new guest: the given one after checking that it is free, else the next free id
 * of the cluster. `field` names the argument in the error. The id is only checked, not reserved.
 */
export async function freeVmid(
  ctx: Ctx,
  wanted: number | undefined,
  field: string,
): Promise<number> {
  try {
    return Number(
      await ctx.client.call<number | string>('clusterNextId', {
        params: { vmid: wanted },
        signal: ctx.signal,
      }),
    );
  } catch (err) {
    if (wanted !== undefined && err instanceof PveError && err.code === 'invalid_argument') {
      throw new PveError(
        'conflict',
        `vmid ${wanted} is already in use. Omit ${field} to use the next free id.`,
        { details: { fields: { [field]: 'already in use' } } },
      );
    }
    throw err;
  }
}

export function guestLabel(g: { type: GuestType }): string {
  return g.type === 'qemu' ? 'VM' : 'container';
}

export interface GuestConfig {
  digest?: string;
  name?: string;
  hostname?: string;
  protection?: number | string | boolean;
  lock?: string;
  [key: string]: unknown;
}

export async function readConfig(
  client: ProxmoxClient,
  g: GuestRef,
  signal: AbortSignal,
): Promise<GuestConfig> {
  return client.call<GuestConfig>('guestConfig', {
    type: g.type,
    path: { node: g.node, vmid: g.vmid },
    signal,
  });
}

/** Display name of a guest from its config (`name` for VMs, `hostname` for containers). */
export function configName(g: GuestRef, config: GuestConfig): string | undefined {
  const value = g.type === 'qemu' ? config.name : config.hostname;
  return typeof value === 'string' ? value : g.name;
}

export function refuseProtected(g: GuestRef, config: GuestConfig): void {
  if (bool(config.protection)) {
    throw new PveError(
      'failed_precondition',
      `Guest ${g.vmid} has protection enabled in Proxmox VE; destructive operations through this gateway are refused. Remove the protection flag in Proxmox VE first if this is intended.`,
      { details: { vmid: g.vmid, node: g.node, type: g.type } },
    );
  }
}

/** Arguments every destructive tool accepts. */
export const confirmationArg = z
  .string()
  .max(200)
  .optional()
  .describe(
    'Leave empty on the first call: you get a preview and a confirmation_token. Show the preview to the user and, once they agree, repeat the call with the same arguments plus this token (valid 120 s, single use).',
  );

const NOT_BOUND = new Set(['confirmation_token', 'wait_seconds']);

/**
 * Two-step confirmation. Without a token, returns `{ proceed: false, result }` holding the preview
 * and a fresh token bound to principal, instance, tool, arguments and `stateDigest`. With a token,
 * verifies it against the same binding and returns `{ proceed: true }` or throws.
 */
export function confirmStep(
  ctx: Ctx,
  tool: string,
  args: Record<string, unknown>,
  stateDigest: string | undefined,
  preview: Record<string, unknown>,
): { proceed: true } | { proceed: false; result: ToolResult } {
  const boundArgs = Object.fromEntries(Object.entries(args).filter(([k]) => !NOT_BOUND.has(k)));
  const binding = {
    principalId: ctx.principal.id,
    instanceId: ctx.instance.id,
    tool,
    args: boundArgs,
    stateDigest,
  };
  const token = args.confirmation_token;
  if (typeof token !== 'string' || token === '') {
    const issued = issueConfirmationToken(binding);
    return {
      proceed: false,
      result: ok(
        fitToBudget({
          confirmation_required: true,
          tool,
          preview,
          confirmation_token: issued.token,
          expires_at: issued.expiresAt,
          next: `Nothing has been changed yet. Show this preview to the user. If they confirm, call ${tool} again with exactly the same arguments plus "confirmation_token" within 120 seconds.`,
        }),
      ),
    };
  }
  const check = verifyConfirmationToken(token, binding);
  if (check.ok) return { proceed: true };
  const why = {
    malformed: 'The confirmation token is malformed.',
    mismatch:
      'The confirmation token does not match this call: the arguments differ from the preview, or the guest changed since. Call again without confirmation_token for a new preview.',
    expired:
      'The confirmation token expired. Call again without confirmation_token for a new preview.',
    used: 'The confirmation token was already used. Call again without confirmation_token for a new preview.',
  }[check.reason];
  throw new PveError('confirmation_invalid', why, {
    retryable: true,
    details: { reason: check.reason },
  });
}

/**
 * Waits for a task started by this call and turns the outcome into a result. A failed task is an
 * error result (`task_failed`, or `conflict` when the guest was locked) with the log tail.
 */
export async function finishTask(
  ctx: Ctx,
  upid: string,
  waitSeconds: number | undefined,
  context: Record<string, unknown>,
): Promise<unknown> {
  const outcome: TaskOutcome = await waitForTask(ctx.client, upid, {
    waitSeconds: waitSeconds ?? DEFAULT_WAIT_SECONDS,
    signal: ctx.signal,
    progress: (p) => ctx.progress(p),
    log: ctx.log,
    fresh: true,
  });
  if (outcome.status === 'stopped' && !outcome.ok) {
    const locked = /locked|can't lock/i.test(outcome.exitstatus);
    return raw(
      toolFailure({
        code: locked ? 'conflict' : 'task_failed',
        message: `The Proxmox task failed: ${outcome.exitstatus}`,
        retryable: locked,
        details: { ...context, ...outcome },
      }),
    );
  }
  return { ...context, ...outcome };
}
