import { RISKS, riskWithin, type Risk } from '@zorma/shared';
import { toolsInScope, type GrantScope, type GrantTool } from './grants.ts';

/** A stored grant's scope as the grant service reports it (structurally, no runtime import). */
export type StoredScope =
  { kind: 'instance' } | { kind: 'risk'; maxRisk: Risk } | { kind: 'tool'; toolName: string };

/** Human text for a stored scope: "Full server", "Up to write", "Tool pve_guest_start". */
export function scopeText(scope: StoredScope): string {
  switch (scope.kind) {
    case 'instance':
      return 'Full server';
    case 'risk':
      return `Up to ${scope.maxRisk}`;
    case 'tool':
      return `Tool ${scope.toolName}`;
  }
}

/** The drawer's scope for a stored scope. A single-tool grant edits as a one-tool list. */
export function toDraftScope(scope: StoredScope): GrantScope {
  switch (scope.kind) {
    case 'instance':
      return { kind: 'full' };
    case 'risk':
      return { kind: 'risk', risk: scope.maxRisk };
    case 'tool':
      return { kind: 'tools', tools: [scope.toolName] };
  }
}

/** The grants a drawer scope is stored as. "Custom tools" is one grant per tool. */
export function toStoredScopes(scope: GrantScope): StoredScope[] {
  switch (scope.kind) {
    case 'full':
      return [{ kind: 'instance' }];
    case 'risk':
      return [{ kind: 'risk', maxRisk: scope.risk }];
    case 'tools':
      return [...new Set(scope.tools)].sort().map((toolName) => ({ kind: 'tool', toolName }));
  }
}

export function sameStoredScope(a: StoredScope, b: StoredScope): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'risk' && b.kind === 'risk') return a.maxRisk === b.maxRisk;
  if (a.kind === 'tool' && b.kind === 'tool') return a.toolName === b.toolName;
  return true;
}

export interface Coverage {
  /** Tools the grant lets its holder use now: switched on and within the server's risk cap. */
  count: number;
  /** Tools in the server's catalogue. */
  total: number;
  byRisk: Record<Risk, number>;
  /** Highest risk among the covered tools; `null` when nothing is covered. */
  highest: Risk | null;
}

/** What a stored scope covers on a server with the given tools and instance risk cap. */
export function coverage(
  tools: readonly GrantTool[],
  instanceMaxRisk: Risk,
  scope: StoredScope,
): Coverage {
  const capped = tools.map((t) =>
    riskWithin(t.risk, instanceMaxRisk) ? t : { ...t, disabled: true },
  );
  const covered = toolsInScope(capped, toDraftScope(scope));
  const byRisk: Record<Risk, number> = { read: 0, write: 0, destructive: 0 };
  for (const tool of covered) byRisk[tool.risk] += 1;
  const highest = [...RISKS].reverse().find((risk) => byRisk[risk] > 0) ?? null;
  return { count: covered.length, total: tools.length, byRisk, highest };
}

export interface ScopeChange {
  /** Grants to create or refresh (an identical grant only gets the new expiry). */
  create: StoredScope[];
  /** Whether the grant being edited has to be removed afterwards. */
  removeOld: boolean;
}

/**
 * Editing a grant means writing the new scope and then removing the old grant unless the new
 * scope still contains it. Writing first means a failure (for example a missing re-authentication)
 * never takes access away.
 */
export function planScopeChange(old: StoredScope | null, next: GrantScope): ScopeChange {
  const create = toStoredScopes(next);
  return { create, removeOld: old !== null && !create.some((s) => sameStoredScope(s, old)) };
}

/** `YYYY-MM-DD` of a date in UTC, the value of `<input type="date">`. */
export function toDateInput(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** End of the given UTC day, or `null` for an empty or invalid value. */
export function endOfDayUtc(value: string | null | undefined): Date | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T23:59:59.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** `2026-12-11 14:03 UTC`: stable between server and browser. */
export function formatUtc(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}
