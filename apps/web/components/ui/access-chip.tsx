import type { Risk } from '@zorma/shared';
import { Ban, Eye, Flame, Pencil } from 'lucide-react';
import { FULL_ACCESS_TEXT } from '@/lib/ui/passthrough';
import { accessText, highestAccess, type AccessSummary } from '@/lib/ui/server-view';
import { cn } from './cn';

const ACCESS = {
  none: { icon: Ban, className: 'bg-default text-default-foreground' },
  read: { icon: Eye, className: 'bg-accent-soft text-accent-soft-foreground' },
  write: { icon: Pencil, className: 'bg-warning-soft text-warning-soft-foreground' },
  destructive: { icon: Flame, className: 'bg-danger-soft text-danger-soft-foreground' },
} as const satisfies Record<'none' | Risk, unknown>;

export interface AccessChipProps {
  /** Tools per risk level the signed-in user may use on this server. */
  access: AccessSummary;
  /**
   * Set for a passthrough server: it has no tools to count, so the chip says "full access,
   * passed through" or "none".
   */
  full?: { allowed: boolean } | null;
  className?: string;
}

/**
 * "Your MCP access: 19 read · 0 write · 1 destructive" (or "none"). The colour follows the
 * highest level with at least one tool; the text says how many tools of each level that is.
 */
export function AccessChip({ access, full = null, className }: AccessChipProps) {
  const level = full ? (full.allowed ? 'destructive' : 'none') : (highestAccess(access) ?? 'none');
  const { icon: Icon, className: tone } = ACCESS[level];
  const text = full ? (full.allowed ? FULL_ACCESS_TEXT : 'none') : accessText(access);
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium',
        tone,
        className,
      )}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span>
        Your MCP access: <strong className="font-semibold">{text}</strong>
      </span>
    </span>
  );
}
