import { Ban, Check } from 'lucide-react';
import { cn } from '../ui/cn';

/** Allowed / denied, with icon and text so colour is never the only signal. */
export function DecisionBadge({
  decision,
  className,
}: {
  decision: 'allow' | 'deny';
  className?: string;
}) {
  const allowed = decision === 'allow';
  const Icon = allowed ? Check : Ban;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
        allowed
          ? 'bg-success-soft text-success-soft-foreground'
          : 'bg-danger-soft text-danger-soft-foreground',
        className,
      )}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden />
      {allowed ? 'Allowed' : 'Denied'}
    </span>
  );
}
