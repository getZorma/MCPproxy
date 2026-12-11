import { cn } from './cn';

export type HealthStatus = 'healthy' | 'degraded' | 'down' | 'unknown' | 'disabled';

const STATUS: Record<HealthStatus, { label: string; dot: string }> = {
  healthy: { label: 'Healthy', dot: 'bg-success' },
  degraded: { label: 'Degraded', dot: 'bg-warning' },
  down: { label: 'Down', dot: 'bg-danger' },
  unknown: { label: 'Not checked', dot: 'bg-muted' },
  disabled: { label: 'Disabled', dot: 'border border-muted bg-transparent' },
};

export interface StatusDotProps {
  status: HealthStatus;
  /** Show the text next to the dot. Without it the text stays available to screen readers. */
  showLabel?: boolean;
  /** Override the default label, e.g. "Down since 12:04". */
  label?: string;
  className?: string;
}

/** Health indicator. The meaning is always in text; the dot is decoration. */
export function StatusDot({ status, showLabel = true, label, className }: StatusDotProps) {
  const meta = STATUS[status];
  const text = label ?? meta.label;
  return (
    <span className={cn('inline-flex items-center gap-2 text-sm', className)}>
      <span aria-hidden className={cn('size-2.5 shrink-0 rounded-full', meta.dot)} />
      <span className={showLabel ? 'text-foreground' : 'sr-only'}>{text}</span>
    </span>
  );
}
