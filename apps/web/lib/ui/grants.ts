import { RISKS, riskRank, riskWithin, type Risk } from '@zorma/shared';

export interface GrantTool {
  name: string;
  title: string;
  risk: Risk;
  description?: string;
  /** Switched off on this server: shown greyed out and never selectable. */
  disabled?: boolean;
}

export interface GrantSubject {
  kind: 'user' | 'group';
  id: string;
  label: string;
  /** Secondary text, e.g. "5 members" or the user's role. */
  detail?: string;
}

/** Exactly one of the three grant shapes from docs/architecture.md. */
export type GrantScope =
  { kind: 'full' } | { kind: 'risk'; risk: Risk } | { kind: 'tools'; tools: string[] };

export interface GrantPreview {
  toolCount: number;
  byRisk: Record<Risk, number>;
  affectedUsers: number;
}

export interface GrantPreviewInput {
  subject: Pick<GrantSubject, 'kind' | 'id'> | null;
  scope: GrantScope;
}

export type GrantPreviewFn = (input: GrantPreviewInput) => Promise<GrantPreview>;

export interface GrantDraft {
  subject: GrantSubject | null;
  scope: GrantScope;
  /** Last day of the grant, `YYYY-MM-DD` (UTC). */
  expiresOn?: string | null;
  /**
   * The scope shown is not the stored one: saving writes a new grant (a grant below the whole
   * server, edited on a passthrough server), so it is confirmed like a fresh one.
   */
  converted?: boolean;
}

export const RISK_LABEL: Record<Risk, string> = {
  read: 'Read',
  write: 'Write',
  destructive: 'Destructive',
};

export const RISK_LETTER: Record<Risk, string> = { read: 'R', write: 'W', destructive: 'D' };

/** Tools a scope covers; disabled tools are never covered. */
export function toolsInScope(tools: readonly GrantTool[], scope: GrantScope): GrantTool[] {
  const enabled = tools.filter((t) => !t.disabled);
  switch (scope.kind) {
    case 'full':
      return enabled;
    case 'risk':
      return enabled.filter((t) => riskWithin(t.risk, scope.risk));
    case 'tools': {
      const chosen = new Set(scope.tools);
      return enabled.filter((t) => chosen.has(t.name));
    }
  }
}

export function countByRisk(tools: readonly Pick<GrantTool, 'risk'>[]): Record<Risk, number> {
  const counts: Record<Risk, number> = { read: 0, write: 0, destructive: 0 };
  for (const tool of tools) counts[tool.risk] += 1;
  return counts;
}

/** Tools grouped by risk in read → write → destructive order, sorted by name inside a group. */
export function groupToolsByRisk(
  tools: readonly GrantTool[],
): { risk: Risk; tools: GrantTool[] }[] {
  return RISKS.map((risk) => ({
    risk,
    tools: tools.filter((t) => t.risk === risk).sort((a, b) => a.name.localeCompare(b.name)),
  })).filter((group) => group.tools.length > 0);
}

/** Case-insensitive match on name and title. An empty query matches everything. */
export function filterTools(tools: readonly GrantTool[], query: string): GrantTool[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...tools];
  return tools.filter((t) => t.name.toLowerCase().includes(q) || t.title.toLowerCase().includes(q));
}

export type ToolShortcut = 'all-read' | 'all-write' | 'all-destructive' | 'clear';

/** Applies a "+all read / +all write / +all destructive / clear" shortcut to a tool selection. */
export function applyShortcut(
  tools: readonly GrantTool[],
  selected: readonly string[],
  shortcut: ToolShortcut,
): string[] {
  if (shortcut === 'clear') return [];
  const risk: Risk =
    shortcut === 'all-read' ? 'read' : shortcut === 'all-write' ? 'write' : 'destructive';
  const next = new Set(selected);
  for (const tool of tools) if (!tool.disabled && tool.risk === risk) next.add(tool.name);
  return [...next];
}

/** "23 tools (23 R · 0 W · 0 D) → affects 5 users" */
export function formatPreview(preview: GrantPreview): string {
  const { byRisk } = preview;
  const tools = `${preview.toolCount} ${preview.toolCount === 1 ? 'tool' : 'tools'}`;
  const split = `${byRisk.read} R · ${byRisk.write} W · ${byRisk.destructive} D`;
  const users = `${preview.affectedUsers} ${preview.affectedUsers === 1 ? 'user' : 'users'}`;
  return `${tools} (${split}) → affects ${users}`;
}

/** Names of destructive tools a scope grants. */
export function destructiveTools(tools: readonly GrantTool[], scope: GrantScope): string[] {
  return toolsInScope(tools, scope)
    .filter((t) => riskRank(t.risk) === riskRank('destructive'))
    .map((t) => t.name);
}

/**
 * True when `next` grants destructive tools that `initial` did not, which requires typing the
 * server slug to confirm. For a new grant pass `initial = null`.
 */
export function addsDestructive(
  tools: readonly GrantTool[],
  initial: GrantScope | null,
  next: GrantScope,
): boolean {
  const before = new Set(initial ? destructiveTools(tools, initial) : []);
  return destructiveTools(tools, next).some((name) => !before.has(name));
}

export function isScopeEmpty(scope: GrantScope): boolean {
  return scope.kind === 'tools' && scope.tools.length === 0;
}

/**
 * Whether saving `next` needs the typed slug: new destructive reach. A passthrough server has no
 * tools to count, but a whole-server grant on it reaches every tool as destructive.
 */
export function needsDestructiveConfirmation(
  tools: readonly GrantTool[],
  initial: GrantScope | null,
  next: GrantScope,
  passthrough = false,
): boolean {
  if (passthrough) return next.kind === 'full' && initial?.kind !== 'full';
  return addsDestructive(tools, initial, next);
}

/** The preview line of a grant on a passthrough server, which has no tool counts. */
export function formatPassthroughPreview(preview: Pick<GrantPreview, 'affectedUsers'>): string {
  const users = `${preview.affectedUsers} ${preview.affectedUsers === 1 ? 'user' : 'users'}`;
  return `Full access to every tool of the remote server → affects ${users}`;
}
