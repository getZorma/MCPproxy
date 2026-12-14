import { describe, expect, it } from 'vitest';
import {
  addsDestructive,
  applyShortcut,
  countByRisk,
  filterTools,
  formatPassthroughPreview,
  formatPreview,
  needsDestructiveConfirmation,
  groupToolsByRisk,
  toolsInScope,
  type GrantTool,
} from './grants.ts';

const tools: GrantTool[] = [
  { name: 'pve_node_list', title: 'List nodes', risk: 'read' },
  { name: 'pve_guest_status', title: 'Guest status', risk: 'read' },
  { name: 'pve_guest_start', title: 'Start guest', risk: 'write' },
  { name: 'pve_guest_delete', title: 'Delete guest', risk: 'destructive' },
  { name: 'pve_guest_reset', title: 'Reset guest', risk: 'destructive', disabled: true },
];

describe('grant scopes', () => {
  it('covers enabled tools only', () => {
    expect(toolsInScope(tools, { kind: 'full' })).toHaveLength(4);
    expect(toolsInScope(tools, { kind: 'risk', risk: 'write' }).map((t) => t.name)).toEqual([
      'pve_node_list',
      'pve_guest_status',
      'pve_guest_start',
    ]);
    expect(
      toolsInScope(tools, { kind: 'tools', tools: ['pve_guest_reset', 'pve_node_list'] }).map(
        (t) => t.name,
      ),
    ).toEqual(['pve_node_list']);
  });

  it('counts and formats the summary line', () => {
    const covered = toolsInScope(tools, { kind: 'risk', risk: 'read' });
    expect(countByRisk(covered)).toEqual({ read: 2, write: 0, destructive: 0 });
    expect(
      formatPreview({
        toolCount: 23,
        byRisk: { read: 23, write: 0, destructive: 0 },
        affectedUsers: 5,
      }),
    ).toBe('23 tools (23 R · 0 W · 0 D) → affects 5 users');
    expect(
      formatPreview({
        toolCount: 1,
        byRisk: { read: 1, write: 0, destructive: 0 },
        affectedUsers: 1,
      }),
    ).toBe('1 tool (1 R · 0 W · 0 D) → affects 1 user');
  });

  it('groups by risk and filters', () => {
    expect(groupToolsByRisk(tools).map((g) => g.risk)).toEqual(['read', 'write', 'destructive']);
    expect(filterTools(tools, 'GUEST').length).toBe(4);
    expect(filterTools(tools, '  ')).toHaveLength(5);
  });

  it('applies shortcuts without selecting disabled tools', () => {
    expect(applyShortcut(tools, [], 'all-destructive')).toEqual(['pve_guest_delete']);
    expect(applyShortcut(tools, ['pve_guest_start'], 'all-read').sort()).toEqual([
      'pve_guest_start',
      'pve_guest_status',
      'pve_node_list',
    ]);
    expect(applyShortcut(tools, ['pve_guest_start'], 'clear')).toEqual([]);
  });

  it('requires confirmation only when destructive tools are newly added', () => {
    expect(addsDestructive(tools, null, { kind: 'risk', risk: 'write' })).toBe(false);
    expect(addsDestructive(tools, null, { kind: 'risk', risk: 'destructive' })).toBe(true);
    expect(addsDestructive(tools, null, { kind: 'full' })).toBe(true);
    expect(
      addsDestructive(tools, { kind: 'tools', tools: ['pve_guest_delete'] }, { kind: 'full' }),
    ).toBe(false);
    expect(
      addsDestructive(
        tools,
        { kind: 'tools', tools: ['pve_guest_reset'] },
        { kind: 'tools', tools: ['pve_guest_reset'] },
      ),
    ).toBe(false);
  });
});

describe('grants on a passed-through server', () => {
  it('asks for the slug when a whole-server grant is new, never for one that exists', () => {
    expect(needsDestructiveConfirmation([], null, { kind: 'full' }, true)).toBe(true);
    expect(needsDestructiveConfirmation([], { kind: 'full' }, { kind: 'full' }, true)).toBe(false);
    expect(needsDestructiveConfirmation([], null, { kind: 'tools', tools: [] }, true)).toBe(false);
  });

  it('keeps the tool-based rule for an ordinary server', () => {
    expect(needsDestructiveConfirmation(tools, null, { kind: 'full' })).toBe(
      addsDestructive(tools, null, { kind: 'full' }),
    );
    expect(needsDestructiveConfirmation(tools, null, { kind: 'risk', risk: 'write' })).toBe(false);
  });

  it('previews full access instead of tool counts', () => {
    expect(formatPassthroughPreview({ affectedUsers: 1 })).toBe(
      'Full access to every tool of the remote server → affects 1 user',
    );
    expect(formatPassthroughPreview({ affectedUsers: 5 })).toContain('affects 5 users');
  });
});
