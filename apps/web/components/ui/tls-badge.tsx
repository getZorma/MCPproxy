import type { TlsMode } from '@zorma/shared';
import { ShieldAlert } from 'lucide-react';
import { cn } from './cn';

export interface TlsBadgeProps {
  /** The instance's `tls_mode`. Only `insecure` renders a badge. */
  mode: TlsMode;
  className?: string;
}

/** Warning chip for servers whose certificate is not verified. Renders nothing otherwise. */
export function TlsBadge({ mode, className }: TlsBadgeProps) {
  if (mode !== 'insecure') return null;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-xs font-medium text-warning-soft-foreground',
        className,
      )}
      title="The gateway does not verify this server's TLS certificate."
    >
      <ShieldAlert className="size-3.5 shrink-0" aria-hidden />
      TLS unverified
    </span>
  );
}
