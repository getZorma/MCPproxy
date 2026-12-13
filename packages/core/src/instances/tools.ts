import { bumpPolicyEpoch, connectorTools, instanceToolOverrides, type Database } from '@zorma/db';
import {
  ErrorCode,
  Result,
  riskSchema,
  type InstanceId,
  type Risk,
  type UserId,
} from '@zorma/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Actor } from '../actor.ts';
import { abort, fail, invalid, reauthRequired } from './errors.ts';
import {
  inTransaction,
  locate,
  lockLive,
  recordInstanceEvent,
  type AccessMode,
  type InstanceServiceDeps,
} from './internal.ts';
import type { InstanceError } from './types.ts';

export type ToolSwitchResult = { changed: string[] };

type LiveTool = { name: string; risk: Risk };

export function createToolMutations(deps: InstanceServiceDeps, mode: AccessMode = 'admin') {
  const { db } = deps;

  async function disabledNames(tx: Database, id: InstanceId): Promise<Set<string>> {
    const rows = await tx
      .select({ name: instanceToolOverrides.toolName })
      .from(instanceToolOverrides)
      .where(
        and(eq(instanceToolOverrides.instanceId, id), eq(instanceToolOverrides.enabled, false)),
      );
    return new Set(rows.map((r) => r.name));
  }

  /**
   * Applies one switch to `tools` (already known to be live catalogue tools). Switching a write or
   * destructive tool back on can re-activate existing grants at once, so it needs a recent
   * re-authentication; switching tools off (the emergency path) and switching read tools on do
   * not.
   */
  async function apply(
    tx: Database,
    actor: Actor,
    row: { id: InstanceId; slug: string; ownerUserId: UserId | null },
    tools: LiveTool[],
    enabled: boolean,
    scope: Record<string, unknown>,
    reauthenticated: boolean,
  ): Promise<ToolSwitchResult> {
    const disabled = await disabledNames(tx, row.id);
    const changedTools = tools.filter((t) => disabled.has(t.name) === enabled);
    const changed = changedTools.map((t) => t.name);
    if (changed.length === 0) return { changed };
    if (enabled && !reauthenticated && changedTools.some((t) => t.risk !== 'read')) {
      abort(reauthRequired('switch write or destructive tools back on'));
    }

    if (enabled) {
      // Absent row = enabled.
      await tx
        .delete(instanceToolOverrides)
        .where(
          and(
            eq(instanceToolOverrides.instanceId, row.id),
            inArray(instanceToolOverrides.toolName, changed),
          ),
        );
    } else {
      await tx
        .insert(instanceToolOverrides)
        .values(changed.map((toolName) => ({ instanceId: row.id, toolName, enabled: false })))
        .onDuplicateKeyUpdate({ set: { enabled: false } });
    }
    await bumpPolicyEpoch(tx);
    await recordInstanceEvent(deps, tx, actor, enabled ? 'tools_enable' : 'tools_disable', row, {
      tools: changed,
      ...scope,
    });
    return { changed };
  }

  async function liveTools(
    tx: Database,
    connectorType: string,
    filter?: { risks: Risk[] } | { names: string[] },
  ): Promise<LiveTool[]> {
    const where = [
      eq(connectorTools.connectorTypeId, connectorType),
      isNull(connectorTools.removedAt),
    ];
    if (filter && 'risks' in filter) where.push(inArray(connectorTools.risk, filter.risks));
    if (filter && 'names' in filter) where.push(inArray(connectorTools.name, filter.names));
    return tx
      .select({ name: connectorTools.name, risk: connectorTools.risk })
      .from(connectorTools)
      .where(and(...where));
  }

  /**
   * Switches the named tools on or off for one instance. Switching a write or destructive tool on
   * needs `reauthenticated` (`reauth_required` otherwise).
   */
  async function setToolsEnabled(
    actor: Actor,
    instanceId: string,
    toolNames: readonly string[],
    enabled: boolean,
    reauthenticated = false,
  ): Promise<Result<ToolSwitchResult, InstanceError>> {
    const guarded = await locate(db, mode, actor, instanceId);
    if (!guarded.ok) return guarded;
    const names = [...new Set(toolNames)];
    if (names.length === 0) return Result.ok({ changed: [] });
    return inTransaction(db, async (tx) => {
      const row = await lockLive(tx, guarded.value.id, guarded.value.access);
      const tools = await liveTools(tx, row.connectorTypeId, { names });
      const known = new Set(tools.map((t) => t.name));
      const unknown = names.filter((n) => !known.has(n));
      if (unknown.length > 0) {
        abort(
          fail(ErrorCode.NotFound, `Unknown tool: ${unknown.join(', ')}`, {
            fieldErrors: { toolName: unknown.map((n) => `Unknown tool: ${n}`) },
          }),
        );
      }
      return apply(tx, actor, row, tools, enabled, {}, reauthenticated);
    });
  }

  function setToolEnabled(
    actor: Actor,
    instanceId: string,
    toolName: string,
    enabled: boolean,
    reauthenticated = false,
  ): Promise<Result<ToolSwitchResult, InstanceError>> {
    return setToolsEnabled(actor, instanceId, [toolName], enabled, reauthenticated);
  }

  /**
   * Bulk switch by risk level, e.g. "disable all destructive tools". Switching write or
   * destructive tools on needs `reauthenticated`.
   */
  async function setToolsEnabledByRisk(
    actor: Actor,
    instanceId: string,
    risks: readonly Risk[],
    enabled: boolean,
    reauthenticated = false,
  ): Promise<Result<ToolSwitchResult, InstanceError>> {
    const guarded = await locate(db, mode, actor, instanceId);
    if (!guarded.ok) return guarded;
    const parsed = riskSchema.array().min(1).safeParse(risks);
    if (!parsed.success) return invalid('risks', 'Choose at least one valid risk level');
    return inTransaction(db, async (tx) => {
      const row = await lockLive(tx, guarded.value.id, guarded.value.access);
      const tools = await liveTools(tx, row.connectorTypeId, { risks: parsed.data });
      return apply(tx, actor, row, tools, enabled, { risks: parsed.data }, reauthenticated);
    });
  }

  return { setToolEnabled, setToolsEnabled, setToolsEnabledByRisk };
}
