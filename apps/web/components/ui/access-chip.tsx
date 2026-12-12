import type { Risk } from '@zorma/shared';
import { Ban, Eye, Flame, Pencil } from 'lucide-react';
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
  className?: string;
}

/**
 * "Your MCP access: 19 read · 0 write · 1 destructive" (or "none"). The colour follows the
 * highest level with at least one tool; the text says how many tools of each level that is.
 */
export function AccessChip({ access, className }: AccessChipProps) {
  const { icon: Icon, className: tone } = ACCESS[highestAccess(access) ?? 'none'];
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
        Your MCP access: <strong className="font-semibold">{accessText(access)}</strong>
      </span>
    </span>
  );
}
