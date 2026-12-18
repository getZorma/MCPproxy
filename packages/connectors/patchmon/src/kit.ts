import {
  defineTool,
  issueConfirmationToken,
  ok,
  verifyConfirmationToken,
} from '@zorma/connector-sdk';
import type { Risk, ToolContext, ToolDefinition, ToolResult } from '@zorma/connector-sdk';
import { z } from 'zod';
import type { PatchMonClient } from './client.ts';
import { errorResult, PatchMonError } from './errors.ts';
import { hostGroupSchema, isUuid } from './ids.ts';
import { compact, fitToBudget } from './shape.ts';

export type Ctx = ToolContext<PatchMonClient>;

/** Marker for results that are already complete `ToolResult`s. */
const RAW = Symbol('raw-tool-result');
export function raw(result: ToolResult): { [RAW]: ToolResult } {
  return { [RAW]: result };
}

/**
 * Declares a PatchMon tool. The handler returns plain data (shaped to the result budget and
 * returned as JSON + structured content) or `raw(result)`; anything thrown becomes a structured
 * error result.
 */
export function patchmonTool<I extends z.ZodType>(def: {
  name: string;
  title: string;
  description: string;
  risk: Risk;
  input: I;
  run(args: z.infer<I>, ctx: Ctx): Promise<unknown>;
}): ToolDefinition<PatchMonClient, I> {
  return defineTool<PatchMonClient, I>({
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
        if (!(err instanceof PatchMonError)) {
          ctx.log.error('patchmon tool failed', {
            tool: def.name,
            error: err instanceof Error ? err.name : typeof err,
          });
        }
        return errorResult(err);
      }
    },
  });
}

/** Arguments every destructive tool accepts. */
export const confirmationArg = z
  .string()
  .max(200)
  .optional()
  .describe(
    'Leave empty on the first call: you get a preview and a confirmation_token. Show the preview to the user and, once they agree, repeat the call with the same arguments plus this token (valid 120 s, single use).',
  );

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
  const boundArgs = Object.fromEntries(
    Object.entries(args).filter(([k]) => k !== 'confirmation_token'),
  );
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
      'The confirmation token does not match this call: the arguments differ from the preview, or the host changed since. Call again without confirmation_token for a new preview.',
    expired:
      'The confirmation token expired. Call again without confirmation_token for a new preview.',
    used: 'The confirmation token was already used. Call again without confirmation_token for a new preview.',
  }[check.reason];
  throw new PatchMonError('confirmation_invalid', why, {
    retryable: true,
    details: { reason: check.reason },
  });
}

// --- hosts -----------------------------------------------------------------------------------

export interface HostGroupRef {
  id: string;
  name: string;
}

/** A host of `GET /hosts?include=stats`. Fields after `host_groups` need `include=stats`. */
export interface HostRecord {
  id: string;
  friendly_name?: string;
  hostname?: string;
  ip?: string;
  host_groups?: HostGroupRef[];
  os_type?: string;
  os_version?: string;
  last_update?: string;
  status?: string;
  /** PatchMon 2.0.3 and later. */
  effective_status?: string;
  reporting_state?: string;
  update_state?: string;
  needs_reboot?: boolean;
  updates_count?: number;
  security_updates_count?: number;
  total_packages?: number;
}

export interface HostList {
  hosts: HostRecord[];
  total?: number;
  filtered_by_groups?: string[];
}

/** Lists hosts, optionally limited to host groups (names or ids, OR-combined). */
export async function listHosts(
  ctx: Ctx,
  options: { groups?: readonly string[] | undefined; stats?: boolean } = {},
): Promise<HostRecord[]> {
  const list = await ctx.client.get<HostList>(
    {},
    {
      query: {
        hostgroup: options.groups?.length ? options.groups.join(',') : undefined,
        include: options.stats === false ? undefined : 'stats',
      },
      signal: ctx.signal,
      log: ctx.log,
    },
  );
  if (!Array.isArray(list.hosts)) {
    throw new PatchMonError('upstream_error', 'PatchMon returned an unexpected host list.');
  }
  return list.hosts.filter((h) => h && typeof h === 'object' && isUuid(h.id));
}

/** `update_state` as PatchMon computes it, for servers older than 2.0.3. */
export function updateStateOf(h: HostRecord): string | undefined {
  if (h.update_state) return h.update_state;
  if (h.updates_count === undefined) return undefined;
  if ((h.security_updates_count ?? 0) > 0) return 'security_required';
  return h.updates_count > 0 ? 'updates_pending' : 'up_to_date';
}

export function statusOf(h: HostRecord): string | undefined {
  return h.effective_status ?? h.status;
}

export function nameOf(h: { friendly_name?: string; hostname?: string; id: string }): string {
  return h.friendly_name || h.hostname || h.id;
}

/** "Ubuntu 24.04 LTS"; PatchMon says "unknown" until the agent of a new host reports. */
export function osOf(h: { os_type?: string; os_version?: string }): string | undefined {
  return (
    [h.os_type, h.os_version].filter((v) => v && v.toLowerCase() !== 'unknown').join(' ') ||
    undefined
  );
}

/** Compact projection of a host of the list. */
export function projectHost(h: HostRecord): Record<string, unknown> {
  return compact({
    id: h.id,
    name: nameOf(h),
    hostname: h.hostname && h.hostname !== h.friendly_name ? h.hostname : undefined,
    ip: h.ip || undefined,
    groups: (h.host_groups ?? []).map((g) => g.name),
    os: osOf(h),
    status: statusOf(h),
    reporting_state: h.reporting_state,
    update_state: updateStateOf(h),
    updates: h.updates_count,
    security_updates: h.security_updates_count,
    packages_total: h.total_packages,
    needs_reboot: h.needs_reboot,
    last_report: h.last_update,
  });
}

/**
 * Resolves a host reference: a UUID is used as is; anything else must equal exactly one host's
 * friendly name, hostname or IP address (case-insensitive).
 */
export async function resolveHost(ctx: Ctx, ref: string): Promise<string> {
  if (isUuid(ref)) return ref.toLowerCase();
  const wanted = ref.toLowerCase();
  const hosts = await listHosts(ctx, { stats: false });
  const matches = hosts.filter((h) =>
    [h.friendly_name, h.hostname, h.ip].some(
      (v) => typeof v === 'string' && v.toLowerCase() === wanted,
    ),
  );
  if (matches.length === 1) return matches[0]!.id.toLowerCase();
  if (matches.length === 0) {
    throw new PatchMonError(
      'not_found',
      `No host is named "${ref}". Use patchmon_host_list with "search" to find it, then pass its id.`,
    );
  }
  throw new PatchMonError(
    'invalid_argument',
    `${matches.length} hosts match "${ref}". Pass the id of the one you mean.`,
    {
      details: {
        candidates: matches
          .slice(0, 20)
          .map((h) => compact({ id: h.id, name: nameOf(h), ip: h.ip || undefined })),
      },
    },
  );
}

export const hostGroupsArg = (what: string) =>
  z
    .array(hostGroupSchema)
    .min(1)
    .max(20)
    .optional()
    .describe(
      `Only ${what} in any of these host groups (names or ids, exactly as PatchMon shows them). An unknown group name gives an empty result.`,
    );
