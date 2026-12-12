import { Waypoints } from 'lucide-react';
import type { ReactNode } from 'react';
import { ThemeToggle } from '../theme-toggle';
import { cn } from '../ui/cn';

export interface AuthShellProps {
  title: string;
  description?: ReactNode;
  children: ReactNode;
  /** Wider card for steps with a QR code. */
  wide?: boolean;
}

/** Centered card for the pages that work without a full session (sign-in, setup, invite). */
export function AuthShell({ title, description, children, wide = false }: AuthShellProps) {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 px-4 py-10">
      <div className={cn('w-full space-y-6', wide ? 'max-w-lg' : 'max-w-sm')}>
        <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <span className="flex size-7 items-center justify-center rounded-lg bg-accent text-accent-foreground">
            <Waypoints className="size-4" aria-hidden />
          </span>
          MCP Gateway
        </div>
        <div className="rounded-xl border border-border bg-surface p-5 text-surface-foreground shadow-surface sm:p-6">
          <header className="mb-5 space-y-1">
            <h1 className="text-xl font-semibold tracking-tight text-foreground">{title}</h1>
            {description ? <p className="text-sm text-muted">{description}</p> : null}
          </header>
          {children}
        </div>
        <div className="flex justify-center">
          <ThemeToggle />
        </div>
      </div>
    </main>
  );
}
