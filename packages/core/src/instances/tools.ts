import { bumpPolicyEpoch, connectorTools, instanceToolOverrides, type Database } from '@zorma/db';
import { ErrorCode, Result, riskSchema, type InstanceId, type Risk } from '@zorma/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Actor } from '../actor.ts';
import { abort, fail, invalid } from './errors.ts';
import {
  guardInstance,
  inTransaction,
  lockLive,
  recordInstanceEvent,
  type InstanceServiceDeps,
} from './internal.ts';
import type { InstanceError } from './types.ts';

export type ToolSwitchResult = { changed: string[] };

export function createToolMutations(deps: InstanceServiceDeps) {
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

  /** Applies one switch to `names` (already known to be live catalogue tools). */
  async function apply(
    tx: Database,
    actor: Actor,
    row: { id: InstanceId; slug: string },
    names: string[],
    enabled: boolean,
    scope: Record<string, unknown>,
  ): Promise<ToolSwitchResult> {
    const disabled = await disabledNames(tx, row.id);
    const changed = names.filter((n) => disabled.has(n) === enabled);
    if (changed.length === 0) return { changed };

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
    await recordInstanceEvent(
      deps,
      tx,
      actor,
      enabled ? 'instance.tools_enable' : 'instance.tools_disable',
      row,
      {
        tools: changed,
        ...scope,
      },
    );
    return { changed };
  }

  async function liveToolNames(
    tx: Database,
    connectorType: string,
    filter?: { risks: Risk[] } | { names: string[] },
  ): Promise<string[]> {
    const where = [
      eq(connectorTools.connectorTypeId, connectorType),
      isNull(connectorTools.removedAt),
    ];
    if (filter && 'risks' in filter) where.push(inArray(connectorTools.risk, filter.risks));
    if (filter && 'names' in filter) where.push(inArray(connectorTools.name, filter.names));
    const rows = await tx
      .select({ name: connectorTools.name })
      .from(connectorTools)
      .where(and(...where));
    return rows.map((r) => r.name);
  }

  /** Switches the named tools on or off for one instance. */
  async function setToolsEnabled(
    actor: Actor,
    instanceId: string,
    toolNames: readonly string[],
    enabled: boolean,
  ): Promise<Result<ToolSwitchResult, InstanceError>> {
    const guarded = guardInstance(actor, instanceId);
    if (!guarded.ok) return guarded;
    const names = [...new Set(toolNames)];
    if (names.length === 0) return Result.ok({ changed: [] });
    return inTransaction(db, async (tx) => {
      const row = await lockLive(tx, guarded.value);
      const known = new Set(await liveToolNames(tx, row.connectorTypeId, { names }));
      const unknown = names.filter((n) => !known.has(n));
      if (unknown.length > 0) {
        abort(
          fail(ErrorCode.NotFound, `Unknown tool: ${unknown.join(', ')}`, {
            fieldErrors: { toolName: unknown.map((n) => `Unknown tool: ${n}`) },
          }),
        );
      }
      return apply(tx, actor, row, names, enabled, {});
    });
  }

  function setToolEnabled(
    actor: Actor,
    instanceId: string,
    toolName: string,
    enabled: boolean,
  ): Promise<Result<ToolSwitchResult, InstanceError>> {
    return setToolsEnabled(actor, instanceId, [toolName], enabled);
  }

  /** Bulk switch by risk level, e.g. "disable all destructive tools". */
  async function setToolsEnabledByRisk(
    actor: Actor,
    instanceId: string,
    risks: readonly Risk[],
    enabled: boolean,
  ): Promise<Result<ToolSwitchResult, InstanceError>> {
    const guarded = guardInstance(actor, instanceId);
    if (!guarded.ok) return guarded;
    const parsed = riskSchema.array().min(1).safeParse(risks);
    if (!parsed.success) return invalid('risks', 'Choose at least one valid risk level');
    return inTransaction(db, async (tx) => {
      const row = await lockLive(tx, guarded.value);
      const names = await liveToolNames(tx, row.connectorTypeId, { risks: parsed.data });
      return apply(tx, actor, row, names, enabled, { risks: parsed.data });
    });
  }

  return { setToolEnabled, setToolsEnabled, setToolsEnabledByRisk };
}
