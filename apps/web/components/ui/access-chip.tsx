import type { Risk } from '@zorma/shared';
import { Ban, Eye, Flame, Pencil } from 'lucide-react';
import { cn } from './cn';

export type AccessLevel = 'none' | Risk;

const ACCESS = {
  none: { icon: Ban, className: 'bg-default text-default-foreground' },
  read: { icon: Eye, className: 'bg-accent-soft text-accent-soft-foreground' },
  write: { icon: Pencil, className: 'bg-warning-soft text-warning-soft-foreground' },
  destructive: { icon: Flame, className: 'bg-danger-soft text-danger-soft-foreground' },
} as const;

export interface AccessChipProps {
  /** Highest risk level the signed-in user may use on this server; `none` without any grant. */
  level: AccessLevel;
  className?: string;
}

/** "Your MCP access: none / read / write / destructive". */
export function AccessChip({ level, className }: AccessChipProps) {
  const { icon: Icon, className: tone } = ACCESS[level];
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
        Your MCP access: <strong className="font-semibold">{level}</strong>
      </span>
    </span>
  );
}
