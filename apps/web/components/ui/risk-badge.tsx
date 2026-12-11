import type { Risk } from '@zorma/shared';
import { Eye, Flame, Pencil } from 'lucide-react';
import { cn } from './cn';

const RISK: Record<Risk, { label: string; icon: typeof Eye; className: string }> = {
  read: { label: 'Read', icon: Eye, className: 'bg-accent-soft text-accent-soft-foreground' },
  write: {
    label: 'Write',
    icon: Pencil,
    className: 'bg-warning-soft text-warning-soft-foreground',
  },
  destructive: {
    label: 'Destructive',
    icon: Flame,
    className: 'bg-danger-soft text-danger-soft-foreground',
  },
};

export interface RiskBadgeProps {
  risk: Risk;
  /** `compact` shows only the icon and the first letter; the full word stays for assistive tech. */
  compact?: boolean;
  className?: string;
}

/** Risk level of a tool. Colour is always paired with an icon and text. */
export function RiskBadge({ risk, compact = false, className }: RiskBadgeProps) {
  const { label, icon: Icon, className: tone } = RISK[risk];
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
        tone,
        className,
      )}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden />
      {compact ? (
        <>
          <span aria-hidden>{label.charAt(0)}</span>
          <span className="sr-only">{label}</span>
        </>
      ) : (
        label
      )}
    </span>
  );
}
