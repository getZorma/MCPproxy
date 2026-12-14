import type { InstanceHealth, InstanceToolDto } from '@zorma/core';
import type { Risk } from '@zorma/shared';
import type { HealthStatus } from '@/components/ui/status-dot';

export const RISK_ORDER: readonly Risk[] = ['read', 'write', 'destructive'];

const RISK_RANK: Record<Risk, number> = { read: 1, write: 2, destructive: 3 };

/** How many tools of each risk level someone may use on a server. */
export type AccessSummary = Record<Risk, number>;

export const NO_ACCESS: AccessSummary = { read: 0, write: 0, destructive: 0 };

/** Counts per risk of the tools `explainAccess` marked as allowed. */
export function accessSummaryOf(tools: readonly { risk: Risk; allowed: boolean }[]): AccessSummary {
  const summary = { ...NO_ACCESS };
  for (const tool of tools) if (tool.allowed) summary[tool.risk] += 1;
  return summary;
}

/**
 * The signed-in user's own access to one server. `full` is set for a passthrough server, which
 * has no tools to count: the user has full access to it or none.
 */
export interface ServerAccess {
  summary: AccessSummary;
  full: { allowed: boolean } | null;
}

export const NO_SERVER_ACCESS: ServerAccess = { summary: NO_ACCESS, full: null };

/** Access of an `explainAccess` entry, judged the way the gateway would for its connector. */
export function serverAccessOf(
  explained: {
    connectorType?: string;
    fullAccess?: { allowed: boolean };
    tools: readonly { risk: Risk; allowed: boolean }[];
  },
  passthroughTypes: ReadonlySet<string>,
): ServerAccess {
  if (explained.connectorType !== undefined && passthroughTypes.has(explained.connectorType)) {
    return { summary: NO_ACCESS, full: { allowed: explained.fullAccess?.allowed === true } };
  }
  return { summary: accessSummaryOf(explained.tools), full: null };
}

/** Highest risk with at least one tool, or `null` for no access. */
export function highestAccess(summary: AccessSummary): Risk | null {
  return [...RISK_ORDER].reverse().find((risk) => summary[risk] > 0) ?? null;
}

/** "19 read · 0 write · 1 destructive", or "none". */
export function accessText(summary: AccessSummary): string {
  if (highestAccess(summary) === null) return 'none';
  return RISK_ORDER.map((risk) => `${summary[risk]} ${risk}`).join(' · ');
}

export function healthStatus(instance: { enabled: boolean; health: InstanceHealth }): HealthStatus {
  if (!instance.enabled) return 'disabled';
  if (instance.health === 'ok') return 'healthy';
  if (instance.health === 'failing') return 'down';
  return 'unknown';
}

export interface ToolGroup {
  risk: Risk;
  tools: InstanceToolDto[];
}

/** Tools grouped by risk, most dangerous group first; empty groups are left out. */
export function groupToolsByRisk(tools: readonly InstanceToolDto[]): ToolGroup[] {
  return [...RISK_ORDER]
    .reverse()
    .map((risk) => ({ risk, tools: tools.filter((t) => t.risk === risk) }))
    .filter((group) => group.tools.length > 0);
}

/** `2026-12-11 20:04 UTC`, stable between server and browser rendering. */
export function formatUtc(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** Whether a risk cap blocks tools of this risk (the cap is the highest allowed level). */
export function blockedByCap(risk: Risk, cap: Risk): boolean {
  return RISK_RANK[risk] > RISK_RANK[cap];
}

export const RISK_CAP_TEXT: Record<Risk, { label: string; hint: string }> = {
  read: {
    label: 'Read only',
    hint: 'Only tools that read state can run, whatever the grants say.',
  },
  write: {
    label: 'Up to write',
    hint: 'Read and write tools can run. Destructive tools are blocked.',
  },
  destructive: {
    label: 'No cap (up to destructive)',
    hint: 'Grants decide. Every tool can run if a grant allows it.',
  },
};
