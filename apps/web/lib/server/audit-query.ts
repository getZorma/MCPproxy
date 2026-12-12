import type { Actor, ToolCallFilter } from '@zorma/core';
import { auditToolCalls } from '@zorma/db';
import type { InstanceId } from '@zorma/shared';
import { and, count, eq, gte } from 'drizzle-orm';
import { bucketCounts, type CallCounts } from '@/lib/ui/audit-counts';
import { toolCallFilter, type AuditQuery } from '@/lib/ui/audit-filters';
import { getServices } from './container';

/**
 * The tool-call filter of an audit query. The `server` parameter is a slug; it is resolved to the
 * instance id here. A slug that names no server yields `noMatch`: the caller shows no rows (and
 * exports none) instead of silently widening the filter.
 */
export async function resolveToolCallFilter(
  actor: Actor,
  query: AuditQuery,
): Promise<{ filter: ToolCallFilter; noMatch: boolean }> {
  const slug = query.values.server;
  if (!slug) return { filter: toolCallFilter(query), noMatch: false };
  const { instances } = await getServices();
  const found = await instances.getInstance(actor, slug);
  if (!found.ok) return { filter: toolCallFilter(query), noMatch: true };
  return { filter: toolCallFilter(query, found.value.id), noMatch: false };
}

/**
 * Allowed / denied / failed calls of one server in the last `windowMs`. The audit service only counts
 * all calls together, so this groups by decision and outcome itself (read-only, admin pages).
 */
export async function countServerCalls(
  instanceId: InstanceId,
  windowMs: number,
): Promise<CallCounts> {
  const since = new Date(Date.now() - windowMs);
  const { db } = await getServices();
  const t = auditToolCalls;
  const rows = await db
    .select({ decision: t.decision, outcome: t.outcome, n: count() })
    .from(t)
    .where(and(eq(t.instanceId, instanceId), gte(t.ts, since)))
    .groupBy(t.decision, t.outcome);
  return bucketCounts(rows.map((row) => ({ ...row, n: Number(row.n) })));
}
